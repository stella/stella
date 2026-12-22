import { Result } from "better-result";

import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/errors/action-admission-error";
import {
  noPatientCorpusReads,
  type PatientCorpusReads,
  runWithPatientCorpusReads,
} from "@/api/lib/legal-search/corpus-index-admission";
import { estimatedCorpusSearchWaitMs } from "@/api/lib/legal-search/corpus-index-client";
import { publicReadTimeoutError } from "@/api/lib/legal-search/public-read-timeout";
import {
  remainingRequestBudgetMs,
  runWithAnswerDeadline,
} from "@/api/lib/load/request-latency-budget";
import { concurrencyBusyError } from "@/api/lib/rate-limit/concurrency-lease";
import type { PublicReadSlotWait } from "@/api/lib/rate-limit/mcp-public-read-admission";
import type { McpRequestContext } from "@/api/mcp/context";
import { MCP_TOOL_LATENCY_DEFAULT_BUDGET_MS } from "@/api/mcp/tool-latency-budgets";
import type { InternalToolResult } from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  isCaseLawSearchTimeout,
  publicSearchTimedOutResult,
  type PublicSearchToolName,
  structuredErrorResult,
} from "@/api/mcp/tool-utils";

/**
 * A public read answers inside its call, in one of three ways: its page,
 * `busy` with `retryAfterMs` when it found no capacity, or
 * `public_read_timeout` with a narrowing hint when it ran and did not finish.
 * A page that stopped on a budget of the moment (time, partial matches,
 * exclusions, or windows that held nothing to show yet) is answered as it
 * is, with its own stop reason and cursor, never as complete. Nothing outlives
 * the call: no token, no stored answer, no run that goes on after the
 * response.
 */

/**
 * The share of a search's call its scan may spend reading on for something to
 * show; the rest shapes the page it has.
 */
const READ_ON_SHARE_OF_CALL = 0.9;

/**
 * What a read that waited keeps of its call for the work. The budget table
 * holds every healthy ordinary read under half the default budget.
 */
const WAITED_READ_WORK_RESERVE_MS = MCP_TOOL_LATENCY_DEFAULT_BUDGET_MS / 2;

/**
 * How long a read waits for one of its caller's slots, from the time its call
 * has left: at most half of it, so a read that waited keeps at least as long
 * to run, and never into the reserve its work needs. A call with no time to
 * wait asks once, and no longer than the time it has left.
 */
export const requestSlotWait = (): PublicReadSlotWait => {
  const leftMs =
    remainingRequestBudgetMs() ?? MCP_TOOL_LATENCY_DEFAULT_BUDGET_MS;
  const maxMs = Math.min(leftMs / 2, leftMs - WAITED_READ_WORK_RESERVE_MS);
  return maxMs > 0
    ? { type: "bounded", maxMs }
    : { type: "once", withinMs: leftMs };
};

/** What a `busy` answer asks a caller to wait, from the engine's queue. */
const MIN_RETRY_AFTER_MS = 1000;
const MAX_RETRY_AFTER_MS = 15_000;

const engineBusyResult = () =>
  structuredErrorResult(
    actionAdmissionRefusal(
      concurrencyBusyError(
        Math.round(
          Math.min(
            MAX_RETRY_AFTER_MS,
            Math.max(MIN_RETRY_AFTER_MS, estimatedCorpusSearchWaitMs()),
          ),
        ),
      ),
    ),
  );

/**
 * The share of a search its engine reads must have spent waiting (at least
 * one of them at any moment) before its timeout counts as capacity: below
 * it, the search spent its time in work of its own, and that is a timeout.
 */
const QUEUED_SHARE_OF_SEARCH_FOR_CAPACITY = 0.8;

/**
 * Whether a search that ran out of time spent it waiting for engine slots:
 * no engine read was admitted, one left the queue unadmitted, and they were
 * waiting for most of the search.
 */
const waitedOnEngine = (reads: PatientCorpusReads, searchMs: number) =>
  reads.admitted === 0 &&
  reads.leftQueued > 0 &&
  reads.queuedMs >= searchMs * QUEUED_SHARE_OF_SEARCH_FOR_CAPACITY;

const isTimeout = <TData>(
  read: Result<InternalToolResult<TData>, unknown>,
): boolean =>
  Result.isError(read)
    ? isCaseLawSearchTimeout(read.error) ||
      publicReadTimeoutError(read.error) !== null
    : read.value.status === "error" &&
      read.value.error.type === "structured" &&
      read.value.error.code === "public_read_timeout";

type RunPublicSearchOptions<TData> = {
  toolName: PublicSearchToolName;
  context: Pick<McpRequestContext, "testDependencies">;
  execute: () => Promise<InternalToolResult<TData>>;
};

/**
 * Run a public search inside its call. Its engine reads wait for a slot up to
 * the call's deadline, so a search that spent its time queued answers `busy`,
 * and one that ran out of time in its own work answers the narrowing timeout.
 */
export const runPublicSearch = async <TData>({
  toolName,
  context,
  execute,
}: RunPublicSearchOptions<TData>): Promise<InternalToolResult<TData>> => {
  const now =
    context.testDependencies?.publicSearchClock ?? (() => performance.now());
  const engineReads = noPatientCorpusReads();
  const startedAtMs = now();
  const read = await Result.tryPromise({
    try: async () =>
      await runWithAnswerDeadline(
        READ_ON_SHARE_OF_CALL,
        async () => await runWithPatientCorpusReads(execute, engineReads),
      ),
    catch: (error: unknown) => error,
  });
  if (isTimeout(read)) {
    return waitedOnEngine(engineReads, now() - startedAtMs)
      ? engineBusyResult()
      : publicSearchTimedOutResult(toolName);
  }
  if (Result.isOk(read)) {
    return read.value;
  }
  return ActionAdmissionError.is(read.error)
    ? structuredErrorResult(actionAdmissionRefusal(read.error))
    : internalFailureResult(read.error, `mcp.${toolName}`);
};
