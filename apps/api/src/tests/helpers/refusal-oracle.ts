import { panic } from "better-result";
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

type Tally = Record<RefusalVerdict["status"] | "requests" | "watchMs", number>;

const tallies = new Map<string, Tally>();

const tallyOf = (file: string) => {
  const tally = tallies.get(file) ?? {
    clean: 0,
    left: 0,
    requests: 0,
    shared: 0,
    unread: 0,
    watchMs: 0,
  };
  tallies.set(file, tally);
  return tally;
};

const report = (kind: string, entry: object) => {
  process.stderr.write(`refusal-watch ${kind} ${JSON.stringify(entry)}\n`);
};

const currentFile = () => repoRelativePath(SOURCE_ROOT, Bun.main);

type Refusal = {
  operation: string | undefined;
  status: number | "refused";
  test: string | undefined;
};

const recordVerdict = (refusal: Refusal, verdict: RefusalVerdict) => {
  const file = currentFile();
  const tally = tallyOf(file);
  switch (verdict.status) {
    case "clean":
      tally.clean += 1;
      return;
    case "unread":
      tally.unread += 1;
      report("unread", { file, ...refusal, reason: verdict.reason });
      return;
    case "left":
    case "shared": {
      const writes = unrecorded(verdict.writes);
      if (writes.length === 0) {
        tally.clean += 1;
        return;
      }
      tally[verdict.status] += 1;
      report(verdict.status, {
        file,
        ...refusal,
        engine: verdict.engine,
        writes: writes.map(({ replaced, table, written }) => ({
          replaced,
          table,
          written,
        })),
      });
      return;
    }
    default:
      verdict satisfies never;
      panic("Unhandled refusal verdict");
  }
};

type WatchedOperation<Answer> = {
  kind: "handler" | "tool";
  operation: string | undefined;
  refusedWith: (answer: Answer) => Refusal["status"] | null;
  run: () => Promise<Answer>;
};

const watchOperation = async <Answer>({
  kind,
  operation,
  refusedWith,
  run,
}: WatchedOperation<Answer>): Promise<Answer> => {
  const test = sourceFrame(new Error("called").stack, (line) =>
    line.includes(".test.ts"),
  );
  tallyOf(currentFile()).requests += 1;
  let status: Refusal["status"] | null = null;
  return await watchRequest({
    isRefused: (answer) => {
      status = refusedWith(answer);
      return status !== null;
    },
    judged: (verdict) => {
      recordVerdict(
        {
          operation,
          status: status ?? panic("An answered request was judged"),
          test,
        },
        verdict,
      );
    },
    kind,
    run,
    watchedFor: (milliseconds) => {
      tallyOf(currentFile()).watchMs += Math.round(milliseconds);
    },
  });
};

/** Watches every request a safe handler or a tool of this process answers. */
export const installRefusalOracle = (): void => {
  installSafeHandlerProbe({
    defined: (handler) => {
      if (typeof handler !== "function") {
        return handler;
      }
      const operation = sourceFrame(new Error("defined").stack, () => true);
      return new Proxy(handler, {
        apply: async (target, self, args: unknown[]): Promise<unknown> =>
          await watchOperation({
            kind: "handler",
            operation,
            refusedWith: (answer) => refusedStatus(answer, args[0]),
            run: async () => await Reflect.apply(target, self, args),
          }),
      });
    },
    detached: noteDetachedWork,
    toolCall: async (toolName, run) =>
      await watchOperation({
        kind: "tool",
        operation: `tool:${toolName}`,
        refusedWith: (answer) =>
          isRecord(answer) && answer["isError"] === true ? "refused" : null,
        run,
      }),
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
