import { panic, Result } from "better-result";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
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

/** How a handler's answer refuses, or null for one that does not. */
const handlerRefusal = (answer: unknown, input: unknown): Refusal | null => {
  const { headers, status } = responseSetOf(input);
  // A send that names its turn was accepted, whatever became of the turn.
  if (isRecord(headers) && headers[CHAT_RESPONSE_HEADER.turnId] !== undefined) {
    return null;
  }
  const code =
    answer instanceof Response
      ? answer.status
      : (unwrapStatus(answer).code ?? status);
  return typeof code === "number" && code >= 400
    ? { answer: code >= 500 ? "failed" : "refused", code }
    : null;
};

const TOOL_FAILURES: ReadonlySet<string> = new Set([
  "internal_error",
  "public_read_timeout",
  "upstream_unavailable",
]);

const errorCodeIn = (value: unknown): string | undefined => {
  const error = isRecord(value) ? value["error"] : undefined;
  const code = isRecord(error) ? error["code"] : undefined;
  return typeof code === "string" ? code : undefined;
};

/** The code of a tool error on the wire: the first text block holds it. */
const wireErrorCode = (content: unknown): string | undefined => {
  const [block]: unknown[] = Array.isArray(content) ? content : [];
  const text = isRecord(block) ? block["text"] : undefined;
  if (typeof text !== "string") {
    return undefined;
  }
  const parsed = Result.try((): unknown => JSON.parse(text));
  return parsed.isOk() ? errorCodeIn(parsed.value) : undefined;
};

/** How a tool's answer refuses, as a tool's own result or on the wire. */
const toolRefusal = (answer: unknown): Refusal | null => {
  if (
    !isRecord(answer) ||
    (answer["isError"] !== true && answer["status"] !== "error")
  ) {
    return null;
  }
  const code =
    errorCodeIn(answer) ?? wireErrorCode(answer["content"]) ?? "unnamed";
  return { answer: TOOL_FAILURES.has(code) ? "failed" : "refused", code };
};

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../..");

const OWN_FRAMES =
  /\/tests\/helpers\/refusal-(?:oracle|watch)\.ts|\/http\/safe-handler-probe\.ts|\/lib\/api-handlers\.ts/u;

/** The nearest source line of a stack that `holds`, relative to `src`. */
const sourceFrame = (
  stack: string | undefined,
  holds: (line: string) => boolean,
) =>
  stack
    ?.split("\n")
    .find(
      (line) =>
        line.includes(SOURCE_ROOT) && !OWN_FRAMES.test(line) && holds(line),
    )
    ?.replace(/^.*\/apps\/api\/src\//u, "")
    .replace(/\)?$/u, "");

const isTestLine = (line: string) =>
  line.includes(".test.ts") || line.includes("/tests/");

type VerdictCounts = Record<RefusalVerdict["status"], number>;

/**
 * A 4xx is a refusal: the request was not carried out. A 5xx answers a failure,
 * which may follow a step that was meant to stay; it is counted apart.
 */
type AnswerClass = "refused" | "failed";

type Tally = Record<AnswerClass, VerdictCounts> & {
  /** Every operation called, whatever it answered. */
  operations: Set<string>;
  requests: number;
  watchMs: number;
};

const noVerdicts = (): VerdictCounts => ({
  clean: 0,
  left: 0,
  shared: 0,
  unread: 0,
});

const tallies = new Map<string, Tally>();

const tallyOf = (file: string) => {
  const tally = tallies.get(file) ?? {
    failed: noVerdicts(),
    operations: new Set(),
    refused: noVerdicts(),
    requests: 0,
    watchMs: 0,
  };
  tallies.set(file, tally);
  return tally;
};

const REPORT_DIRECTORY = path.resolve(SOURCE_ROOT, "../.cache/refusal-watch");

/** This process's report; one a former process of the same ID left goes. */
export const refusalReportFile = path.join(
  REPORT_DIRECTORY,
  `${process.pid}.jsonl`,
);

let isStarted = false;

const report = (kind: string, entry: object) => {
  if (!isStarted) {
    isStarted = true;
    mkdirSync(REPORT_DIRECTORY, { recursive: true });
    writeFileSync(refusalReportFile, "");
  }
  appendFileSync(refusalReportFile, `${JSON.stringify({ kind, ...entry })}\n`);
};

const currentFile = () => repoRelativePath(SOURCE_ROOT, Bun.main);

type Refusal = { answer: AnswerClass; code: number | string };

type WatchedAnswer = Refusal & {
  operation: string | undefined;
  test: string | undefined;
};

const recordVerdict = (watched: WatchedAnswer, verdict: RefusalVerdict) => {
  const file = currentFile();
  const counts = tallyOf(file)[watched.answer];
  switch (verdict.status) {
    case "clean":
      counts.clean += 1;
      return;
    case "unread":
      counts.unread += 1;
      report("unread", { file, ...watched, reason: verdict.reason });
      return;
    case "left":
    case "shared": {
      const writes = unrecorded(verdict.writes);
      if (writes.length === 0) {
        counts.clean += 1;
        return;
      }
      counts[verdict.status] += 1;
      report(verdict.status, {
        file,
        ...watched,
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
  refusalOf: (answer: Answer) => Refusal | null;
  run: () => Promise<Answer>;
};

const watchOperation = async <Answer>({
  kind,
  operation,
  refusalOf,
  run,
}: WatchedOperation<Answer>): Promise<Answer> => {
  const test = sourceFrame(new Error("called").stack, (line) =>
    line.includes(".test.ts"),
  );
  const tally = tallyOf(currentFile());
  tally.requests += 1;
  tally.operations.add(operation ?? "unnamed");
  let refusal: Refusal | null = null;
  return await watchRequest({
    isRefused: (answer) => {
      refusal = refusalOf(answer);
      return refusal !== null;
    },
    judged: (verdict) => {
      recordVerdict(
        {
          ...(refusal ?? panic("An answered request was judged")),
          operation,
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
      const { stack } = new Error("defined");
      const operation =
        sourceFrame(stack, (line) => !isTestLine(line)) ??
        sourceFrame(stack, () => true);
      return new Proxy(handler, {
        apply: async (target, self, args: unknown[]): Promise<unknown> =>
          await watchOperation({
            kind: "handler",
            operation,
            refusalOf: (answer) => handlerRefusal(answer, args[0]),
            run: async () => await Reflect.apply(target, self, args),
          }),
      });
    },
    detached: noteDetachedWork,
    toolCall: async (toolName, run) =>
      await watchOperation({
        kind: "tool",
        operation: `tool:${toolName}`,
        refusalOf: toolRefusal,
        run,
      }),
  });
};

/** One line per test file that called a watched operation. */
export const reportRefusalTallies = (): void => {
  for (const [file, tally] of tallies) {
    if (tally.requests > 0) {
      report("file", { file, ...tally, operations: [...tally.operations] });
    }
  }
  tallies.clear();
};
