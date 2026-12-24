import path from "node:path";

import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import { repoRelativePath } from "@stll/portable-path";

import { installSafeHandlerProbe } from "@/api/http/safe-handler-probe";
import { unwrapStatus } from "@/api/http/status";
import { isRecord } from "@/api/lib/type-guards";

import type { TableWrites } from "./committed-writes";
import { noteDetachedWork, watchRequest } from "./refusal-watch";
import type { RefusalVerdict } from "./refusal-watch";

/**
 * Tables a refused request may write to, each with its reason. Whatever else a
 * refused request commits is reported.
 */
export const REFUSAL_RECORDS = {} as const satisfies Record<string, string>;

const unrecorded = (writes: readonly TableWrites[]) =>
  writes.filter(({ table }) => !Object.hasOwn(REFUSAL_RECORDS, table));

const responseSetOf = (input: unknown) => {
  const set = isRecord(input) ? input["set"] : undefined;
  return isRecord(set) ? set : {};
};

/** The status an answer refuses with, or null for one that does not. */
export const refusedStatus = (
  answer: unknown,
  input: unknown,
): number | null => {
  const { headers, status } = responseSetOf(input);
  // A send that names its turn was accepted, whatever became of the turn.
  if (isRecord(headers) && headers[CHAT_RESPONSE_HEADER.turnId] !== undefined) {
    return null;
  }
  const code =
    answer instanceof Response
      ? answer.status
      : (unwrapStatus(answer).code ?? status);
  return typeof code === "number" && code >= 400 ? code : null;
};

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../..");
const FACTORY = "/lib/api-handlers.ts";

const sourceFrame = (
  stack: string | undefined,
  holds: (line: string) => boolean,
) =>
  stack
    ?.split("\n")
    .find(
      (line) =>
        line.includes(SOURCE_ROOT) &&
        !line.includes("/tests/helpers/refusal-") &&
        !line.includes("/http/safe-handler-probe.ts") &&
        !line.includes(FACTORY) &&
        holds(line),
    )
    ?.replace(/^.*\/apps\/api\/src\//u, "")
    .replace(/\)?$/u, "");

type Tally = Record<RefusalVerdict["status"] | "requests", number>;

const tallies = new Map<string, Tally>();

const tallyOf = (file: string) => {
  const tally = tallies.get(file) ?? {
    clean: 0,
    left: 0,
    requests: 0,
    shared: 0,
    unread: 0,
  };
  tallies.set(file, tally);
  return tally;
};

const report = (kind: string, entry: object) => {
  process.stderr.write(`refusal-watch ${kind} ${JSON.stringify(entry)}\n`);
};

const currentFile = () => repoRelativePath(SOURCE_ROOT, Bun.main);

type Refusal = {
  handler: string | undefined;
  status: number;
  test: string | undefined;
};

const recordVerdict = (refusal: Refusal, verdict: RefusalVerdict) => {
  const file = currentFile();
  const left =
    verdict.status === "left" ? unrecorded(verdict.writes) : undefined;
  const status = left?.length === 0 ? "clean" : verdict.status;
  tallyOf(file)[status] += 1;
  if (left !== undefined && left.length > 0) {
    report("left", {
      file,
      ...refusal,
      writes: left.map(({ replaced, table, written }) => ({
        replaced,
        table,
        written,
      })),
    });
  }
  if (verdict.status === "unread") {
    report("unread", { file, ...refusal, reason: verdict.reason });
  }
};

/** Watches every request a safe handler of this process answers. */
export const installRefusalOracle = (): void => {
  installSafeHandlerProbe({
    defined: (handler) => {
      if (typeof handler !== "function") {
        return handler;
      }
      const definedAt = sourceFrame(new Error("defined").stack, () => true);
      return new Proxy(handler, {
        apply: async (target, self, args: unknown[]): Promise<unknown> => {
          const calledAt = sourceFrame(new Error("called").stack, (line) =>
            line.includes(".test.ts"),
          );
          const [input] = args;
          tallyOf(currentFile()).requests += 1;
          let status: number | null = null;
          return await watchRequest({
            isRefused: (answer) => {
              status = refusedStatus(answer, input);
              return status !== null;
            },
            judged: (verdict) => {
              recordVerdict(
                { handler: definedAt, status: status ?? 0, test: calledAt },
                verdict,
              );
            },
            run: async () => await Reflect.apply(target, self, args),
          });
        },
      });
    },
    detached: noteDetachedWork,
  });
};

/** One line per test file whose requests were refused. */
export const reportRefusalTallies = (): void => {
  for (const [file, tally] of tallies) {
    if (tally.requests > 0) {
      report("file", { file, ...tally });
    }
  }
  tallies.clear();
};
