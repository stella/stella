import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { isMomentarySearchStop } from "@stll/api-contract/search";
import { sleep } from "@stll/concurrency/sleep";
import { sha256Hex } from "@stll/sha256/bun";

import { PUBLIC_READ_STATEMENT_TIMEOUT_MS } from "@/api/db/shared-pool-timeouts";
import { env } from "@/api/env";
import { runWithSearchCallerSlotWait } from "@/api/handlers/case-law/decisions/search-telemetry";
import { deriveSigningKey } from "@/api/lib/auth/signing-keys";
import { runOutsideQueryCounter } from "@/api/lib/db-query-counter";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/errors/action-admission-error";
import { canonicalCorpusJson } from "@/api/lib/legal-search/corpus-aggregate-cache";
import {
  noPatientCorpusReads,
  type PatientCorpusReads,
  runAsCorpusSearchCaller,
  runWithPatientCorpusReads,
} from "@/api/lib/legal-search/corpus-index-admission";
import { estimatedCorpusSearchWaitMs } from "@/api/lib/legal-search/corpus-index-client";
import {
  type ContinuationCodec,
  type ContinuationFailure,
  type ContinuationOutcome,
  type ContinuationPhase,
  type ContinuationRunVerdict,
  type ContinuationStep,
  type ContinuationStore,
  type ContinuationStoreError,
  type ContinuationWork,
  createPublicReadContinuation,
  type PublicReadContinuationLimits,
} from "@/api/lib/legal-search/public-read-continuation";
import { createContinuationStore } from "@/api/lib/legal-search/public-read-continuation-store";
import {
  PUBLIC_READ_TIMEOUT_HINT,
  publicReadTimeoutError,
} from "@/api/lib/legal-search/public-read-timeout";
import {
  runOutsidePublicReadScope,
  runWithPublicReadScope,
} from "@/api/lib/legal-search/public-read-timeout-context";
import { SEARCH_INDEX_UNAVAILABLE_CODE } from "@/api/lib/legal-search/search-index-unavailable";
import {
  remainingRequestBudgetMs,
  requestStartedAtMs,
  runBeforeRequestDeadline,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";
import { requestOriginAttributes } from "@/api/lib/observability/exception-scope";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { getRequestId } from "@/api/lib/observability/request-context";
import {
  mcpPublicReadCallerKey,
  type PublicReadSlotWait,
  withMcpPublicReadAdmission,
} from "@/api/lib/rate-limit/mcp-public-read-admission";
import { isRecord } from "@/api/lib/type-guards";
import type { McpRequestContext } from "@/api/mcp/context";
import {
  markMcpToolCallStillRunning,
  MCP_INTERNAL_TOOL_FAILURE,
} from "@/api/mcp/tool-call-outcome";
import { MCP_TOOL_LATENCY_DEFAULT_BUDGET_MS } from "@/api/mcp/tool-latency-budgets";
import type {
  InternalToolResult,
  TypedMcpToolResponse,
} from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  isCaseLawSearchTimeout,
  structuredErrorResult,
  toolDataResult,
} from "@/api/mcp/tool-utils";

/**
 * The agent-facing half of the overload continuation
 * (`lib/legal-search/public-read-continuation.ts`).
 *
 * The answer is judged and stored before anything caller-specific is applied:
 * the handler's response here is pre-egress, so anonymization and windowing
 * still run per call, and a stored answer carries nothing of the caller who
 * ran it. The work is scoped to the organization, because a handler's output
 * can depend on the organization's page limit.
 */

/** How long a call holds its caller before answering that the work continues. */
export const PUBLIC_READ_RESPONSE_DEADLINE_MS = 6000;
/** What a call keeps of its latency budget to shape and write the response. */
const RESPONSE_RESERVE_MS = 1500;
/**
 * The share of a call's wait its run may spend reading further for more to
 * show; the rest finishes the page before the call answers "running".
 */
const READ_ON_SHARE_OF_RESPONSE_WAIT = 0.9;
/**
 * How long a read waits for one of its caller's slots, and never into the last
 * of the time until the response deadline, so a waited read still answers no
 * later than a continued one would say it is running.
 */
const REQUEST_SLOT_WAIT_MS = 2500;
/**
 * What a waiting read keeps of its tool's budget for the work. The budget table
 * holds every healthy ordinary read under half the default budget.
 */
const WAITED_READ_WORK_RESERVE_MS = MCP_TOOL_LATENCY_DEFAULT_BUDGET_MS / 2;
/** How long a detached run may take; its reads are clamped to this. */
const PUBLIC_READ_RUN_BUDGET_MS = 60_000;

export const PUBLIC_READ_CONTINUATION_LIMITS: PublicReadContinuationLimits = {
  leaseMs: 15_000,
  runBudgetMs: PUBLIC_READ_RUN_BUDGET_MS,
  retentionMs: 10 * 60 * 1000,
  incompleteRetentionMs: 60 * 1000,
  maxResultBytes: 1024 * 1024,
  maxAttempts: 5,
  perCallerConcurrency: env.MCP_PUBLIC_READ_CALLER_CONCURRENCY,
  perCallerQueue: 32,
  processConcurrency: 48,
  processQueue: 256,
  followPollMs: 400,
  minRetryAfterMs: 1000,
  maxRetryAfterMs: 15_000,
};

/** What the running answer tells a model to do next. */
const runningMessage = (
  toolName: ContinuableToolName,
  phase: ContinuationPhase,
): string =>
  phase === "not_started"
    ? `Nothing has failed, but the server is at capacity and this ${toolName} call is not running now. Call ${toolName} again after retryAfterMs with the same arguments plus continuation_token.`
    : `Nothing has failed. This ${toolName} call is still ${phase === "queued" ? "queued" : "running"} and the results are not complete. Call ${toolName} again after retryAfterMs with the same arguments plus continuation_token. Do not report the search as empty or finished.`;

type ContinuableToolName = "search" | "search_case_law" | "search_legislation";

/** The tools whose calls answer through the continuation. */
export const CONTINUABLE_PUBLIC_READ_TOOLS: ReadonlySet<string> = new Set([
  "search_case_law",
  "search_legislation",
] satisfies ContinuableToolName[]);

/** What a read that ran out of its time budget answers. */
const TIMEOUT_ERROR_CODE = "public_read_timeout";

/**
 * Refusals of the moment: an index that cannot be reached, or an engine that
 * answered with a refusal (429, 5xx, an unreadable body). Narrowing the
 * query cannot help, so they are not timeouts: the token sees the typed
 * error and its own hint, and a new call asks again.
 */
const MOMENTARY_ERROR_CODES: ReadonlySet<string> = new Set([
  SEARCH_INDEX_UNAVAILABLE_CODE,
  "upstream_unavailable",
  "internal_error",
]);

/**
 * A run whose budget ended while its engine reads were still queued for a
 * slot, none of them ever admitted: it waited for capacity, it did not run.
 */
class EngineQueueStarvedError extends TaggedError("EngineQueueStarvedError")<{
  message: string;
}> {}

/**
 * A full fleet-wide caller pool, or a full engine read queue, waited out for
 * the whole run is capacity: nothing ran, so a later call runs it. Running
 * out of time is not capacity: the read ran and did not finish, and running
 * it again on its own would add load to whatever could not finish it. An
 * index that cannot be reached is neither, and stays the typed error it
 * always was.
 */
const readRunFailure = (error: unknown): ContinuationFailure => {
  if (
    (ActionAdmissionError.is(error) && error.reason === "busy") ||
    EngineQueueStarvedError.is(error)
  ) {
    return "capacity";
  }
  return isCaseLawSearchTimeout(error) || publicReadTimeoutError(error) !== null
    ? "timed_out"
    : "defect";
};

/**
 * Only a response the work finished may be served to a new call. A page cut by
 * the time budget is honest (it says so), so its own token gets it, but the
 * next identical call deserves another try.
 */
const judgeToolResponse = <TData>(
  response: InternalToolResult<TData>,
): ContinuationRunVerdict => {
  if (response.status === "error") {
    if (response.error.type !== "structured") {
      return { type: "complete" };
    }
    if (response.error.code === TIMEOUT_ERROR_CODE) {
      return { type: "timed_out" };
    }
    // The answer of this moment: its token sees it, a new call asks again.
    return MOMENTARY_ERROR_CODES.has(response.error.code)
      ? { type: "incomplete" }
      : { type: "complete" };
  }
  return isShapedByLoad(response.data)
    ? { type: "incomplete" }
    : { type: "complete" };
};

/** A page that stopped on a budget of the moment, not on its results. */
const isShapedByLoad = (data: unknown): boolean =>
  isRecord(data) &&
  isRecord(data["paginationOutcome"]) &&
  isMomentarySearchStop(data["paginationOutcome"]["reason"]);

/** Every continuable tool answers an object; anything else is a stale store. */
const isToolResponse = <TData>(
  value: unknown,
): value is InternalToolResult<TData> =>
  isRecord(value) &&
  ((value["status"] === "success" && isRecord(value["data"])) ||
    (value["status"] === "error" && isRecord(value["error"])));

/**
 * JSON storage drops the marker, and logs and analytics read a refusal without
 * it. Only this module writes the store, so the code can be trusted here.
 */
const restoreInternalFailure = <TData>(
  response: InternalToolResult<TData>,
): InternalToolResult<TData> =>
  response.status === "error" &&
  response.error.type === "structured" &&
  response.error.code === "internal_error"
    ? {
        ...response,
        error: { ...response.error, [MCP_INTERNAL_TOOL_FAILURE]: true },
      }
    : response;

/** A receipt names the request that hands it over, not the one that ran. */
const withCollectingRequestId = <TData>(
  response: InternalToolResult<TData>,
): InternalToolResult<TData> => {
  const requestId = getRequestId();
  return response.status === "error" &&
    response.error.type === "structured" &&
    requestId !== undefined
    ? { ...response, error: { ...response.error, requestId } }
    : response;
};

type ContinuationClock = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

const SYSTEM_CLOCK: ContinuationClock = {
  now: () => performance.now(),
  sleep,
};

const CONTINUATION_STORE_FAILURE = failureSink({
  event: "public_read.continuation_store_failed",
  expected: [],
});

/**
 * A store failure never reaches a caller (the work runs on this task
 * instead), so it is observed here. The breaker's refusals are not: the
 * failure that opened it was, and they would only repeat it per command.
 */
const observeStoreError = (
  operation: string,
  error: ContinuationStoreError,
): void => {
  switch (error.type) {
    case "breaker_open":
      return;
    case "unavailable":
      observeFailure(error.cause, {
        sink: CONTINUATION_STORE_FAILURE,
        ctx: { source: "public_read_continuation", operation },
      });
      return;
    default:
      error satisfies never;
      panic("Unhandled continuation store error");
  }
};

/** Hex digits of the work id's hash that correlate its steps in logs. */
const WORK_CORRELATION_LENGTH = 12;

/**
 * Keyed with a deployment key: the work id is a plain function of the
 * organization and the query, so an unkeyed hash would let anyone reading
 * the logs confirm a guessed query. Stable across tasks and days.
 */
export const workCorrelation = (workId: string): string =>
  new Bun.CryptoHasher("sha256", deriveSigningKey("continuationCorrelation"))
    .update(`public-read-continuation:${workId}`)
    .digest("hex")
    .slice(0, WORK_CORRELATION_LENGTH);

/**
 * Each answer and each run, correlated by a keyed hash of the work id: the id
 * is the token a caller holds, so it is never logged itself.
 */
const logStep = (step: ContinuationStep): void => {
  const correlation = {
    "continuation.work": workCorrelation(step.workId),
    ...requestOriginAttributes(),
  };
  switch (step.type) {
    case "answered":
      logger.info("public_read.continuation_answered", {
        ...correlation,
        "continuation.via": step.via,
        "continuation.status": step.status,
        ...(step.phase === null ? {} : { "continuation.phase": step.phase }),
        ...(step.retryAfterMs === null
          ? {}
          : { "continuation.retry_after_ms": step.retryAfterMs }),
        "continuation.waited_ms": Math.round(step.waitedMs),
      });
      return;
    case "run_settled":
      logger.info("public_read.continuation_run_settled", {
        ...correlation,
        "continuation.attempt": step.attempt,
        "continuation.outcome": step.outcome,
        "continuation.run_ms": Math.round(step.runMs),
      });
      return;
    default:
      step satisfies never;
      panic("Unhandled continuation step");
  }
};

type CreateToolContinuationOptions<P> = {
  store?: ContinuationStore;
  ownerId?: string;
  limits?: PublicReadContinuationLimits;
  /** The clock the response deadline and follow polls run on. */
  clock?: ContinuationClock;
  progress: (value: unknown) => P | null;
};

export const createToolContinuation = <
  TSchema extends v.GenericSchema,
  TData,
  P,
>(
  argsSchema: TSchema,
  {
    store = createContinuationStore(),
    ownerId = Bun.randomUUIDv7(),
    limits = PUBLIC_READ_CONTINUATION_LIMITS,
    clock = SYSTEM_CLOCK,
    progress,
  }: CreateToolContinuationOptions<P>,
) => {
  const codec: ContinuationCodec<
    v.InferOutput<TSchema>,
    InternalToolResult<TData>,
    P
  > = {
    args: (value) => {
      const parsed = v.safeParse(argsSchema, value);
      return parsed.success ? parsed.output : null;
    },
    result: (value) =>
      isToolResponse<TData>(value) ? restoreInternalFailure(value) : null,
    progress,
  };
  return createPublicReadContinuation({
    codec,
    store,
    ownerId,
    limits,
    now: clock.now,
    sleep: clock.sleep,
    estimateQueueWaitMs: estimatedCorpusSearchWaitMs,
    onStoreError: observeStoreError,
    onStep: logStep,
  });
};

type ToolContinuation<TArgs, TData, P> = ReturnType<
  typeof createPublicReadContinuation<TArgs, InternalToolResult<TData>, P>
>;

export type PublicReadRunning<P> = {
  status: "running";
  continuationToken: string;
  retryAfterMs: number;
  phase: ContinuationPhase;
  message: string;
  partial: P | null;
};

const continuationExpiredResult = (toolName: ContinuableToolName) =>
  structuredErrorResult({
    code: "continuation_expired",
    message: "This continuation_token is unknown or has expired",
    hint: `Call ${toolName} again with the original arguments and without continuation_token; the search runs again.`,
  });

/** How each tool's caller narrows a read that keeps running out of time. */
const NARROWING_BY_TOOL = {
  search: "narrow the query",
  search_case_law:
    "use fewer queries or a narrower court, date range or provision filter",
  search_legislation: "narrow the query or its filters",
} as const satisfies Record<ContinuableToolName, string>;

type TimedOutOutcome = Extract<
  ContinuationOutcome<unknown, unknown>,
  { status: "timed_out" }
>;

/**
 * A run that ran out of time. The server runs it once more for the next
 * call, with its token or without, and after that second timeout for none:
 * the hint names that one repeat, then the narrowing.
 */
const publicReadTimedOutResult = (
  toolName: ContinuableToolName,
  outcome: TimedOutOutcome,
) => {
  const nothingReturned =
    "Nothing was returned, so do not treat it as an empty result.";
  switch (outcome.repeat) {
    case "open":
      return structuredErrorResult({
        code: TIMEOUT_ERROR_CODE,
        message: `This ${toolName} call ran out of time before it finished. ${nothingReturned}`,
        hint:
          toolName === "search"
            ? PUBLIC_READ_TIMEOUT_HINT
            : `Call ${toolName} once more with the same arguments and without continuation_token: the server runs it one more time. If that also runs out of time, ${NARROWING_BY_TOOL[toolName]}.`,
        retryable: true,
      });
    case "closed":
      return structuredErrorResult({
        code: TIMEOUT_ERROR_CODE,
        message: `This ${toolName} call ran out of time twice. ${nothingReturned}`,
        hint: `Do not repeat it unchanged: the identical call runs again only after retryAfterMs. Instead, ${NARROWING_BY_TOOL[toolName]}.`,
        retryable: false,
        retryAfterMs: outcome.retryAfterMs,
      });
    default:
      outcome satisfies never;
      return panic("Unhandled timeout repeat");
  }
};

const publicReadUnfinishedResult = (toolName: ContinuableToolName) =>
  structuredErrorResult({
    code: "public_read_unfinished",
    message: "This search did not finish after repeated attempts",
    hint: `Nothing was returned, so do not treat it as an empty result. Call ${toolName} later, or narrow it with fewer queries or a filter.`,
  });

/** A run that failed for a reason load does not explain, as its typed error. */
const failedReadResult = (error: unknown) =>
  ActionAdmissionError.is(error)
    ? structuredErrorResult(actionAdmissionRefusal(error))
    : internalFailureResult(error, "mcp.publicReadContinuation");

const continuationWorkId = (
  toolName: ContinuableToolName,
  scope: string,
  args: unknown,
): string =>
  sha256Hex(canonicalCorpusJson({ toolName, scope, args })).slice(0, 32);

type RunContinuablePublicReadOptions<TArgs, TData, P> = {
  toolName: ContinuableToolName;
  continuation: ToolContinuation<TArgs, TData, P>;
  args: TArgs;
  continuationToken: string | undefined;
  /** Reattach only to work matching the caller's current arguments and scope. */
  resumeMatchingArgs?: boolean;
  responseWaitMs?: number;
  /** Authority version embedded in the work ID and checked by token resolution. */
  visibilityRevision?: string;
  context: Pick<
    McpRequestContext,
    "organizationId" | "userId" | "clientId" | "testDependencies"
  >;
  /** The read itself. Runs detached: nothing from the request may reach it. */
  execute: (
    args: TArgs,
    run: { signal: AbortSignal; reportProgress: (progress: P) => void },
  ) => Promise<InternalToolResult<TData>>;
  /** Per-caller shaping of a finished answer, which is never stored. */
  finish: (
    response: InternalToolResult<TData>,
  ) => Promise<InternalToolResult<TData>>;
};

/** What is left until a call that waited has to answer, from its start. */
const responseTimeLeftMs = (): number => {
  const now = performance.now();
  return (requestStartedAtMs() ?? now) + PUBLIC_READ_RESPONSE_DEADLINE_MS - now;
};

/** Inside the request's budget, less what the work after the wait needs. */
const slotWaitUpTo = (maxMs: number): PublicReadSlotWait => ({
  type: "bounded",
  maxMs: Math.max(
    0,
    Math.min(
      maxMs,
      (remainingRequestBudgetMs() ?? Number.POSITIVE_INFINITY) -
        WAITED_READ_WORK_RESERVE_MS,
    ),
  ),
});

/** The slot wait of an ordinary read whose request is held open. */
export const requestSlotWait = (): PublicReadSlotWait =>
  slotWaitUpTo(
    Math.min(
      REQUEST_SLOT_WAIT_MS,
      responseTimeLeftMs() - WAITED_READ_WORK_RESERVE_MS,
    ),
  );

/**
 * The slot wait of the combined search's matter read: until the response
 * deadline, since that search has a longer budget than one corpus read.
 */
export const combinedSearchSlotWait = (): PublicReadSlotWait =>
  slotWaitUpTo(responseTimeLeftMs());

/**
 * Run a read that waited for its slot under the deadline a continued read
 * answers by, when its tool's own budget is longer. A read that did not wait
 * keeps its tool's budget.
 */
export const runAfterSlotWait = <T>(
  { label, waitedMs }: { label: string; waitedMs: number },
  run: () => T,
): T => {
  const remainingMs = remainingRequestBudgetMs();
  if (waitedMs === 0 || remainingMs === undefined) {
    return run();
  }
  return runBeforeRequestDeadline(
    { label, reserveMs: Math.max(0, remainingMs - responseTimeLeftMs()) },
    run,
  );
};

type UnderFleetCallerSlotOptions<T> = {
  context: Parameters<typeof withMcpPublicReadAdmission>[0]["caller"] &
    Pick<McpRequestContext, "testDependencies">;
  signal: AbortSignal;
  wait: PublicReadSlotWait;
  onWaited?: (waitedMs: number) => void;
  run: (signal: AbortSignal) => Promise<Result<T, unknown>>;
};

/** Hold one of the caller's fleet-wide slots for the whole run. */
export const underFleetCallerSlot = async <T>({
  context,
  ...options
}: UnderFleetCallerSlotOptions<T>): Promise<Result<T, unknown>> => {
  const admit =
    context.testDependencies?.admitPublicRead ?? withMcpPublicReadAdmission;
  const admitted = await admit({ caller: context, ...options });
  return Result.isOk(admitted) ? admitted.value.value : admitted;
};

type ContinuedWorkOptions<TArgs, TData, P> = {
  toolName: ContinuableToolName;
  workId: string;
  caller: string;
  scope: string;
  args: TArgs;
  context: UnderFleetCallerSlotOptions<unknown>["context"];
  /** `performance.now()` by which the call that starts the run answers. */
  answerAtMs: number;
  execute: RunContinuablePublicReadOptions<TArgs, TData, P>["execute"];
};

const continuedWork = <TArgs, TData, P>({
  toolName,
  workId,
  caller,
  scope,
  args,
  context,
  answerAtMs,
  execute,
}: ContinuedWorkOptions<TArgs, TData, P>): ContinuationWork<
  TArgs,
  InternalToolResult<TData>,
  P
> => {
  const statementBudgetMs = PUBLIC_READ_STATEMENT_TIMEOUT_MS.search;
  return {
    workId,
    caller,
    scope,
    args,
    readFailure: readRunFailure,
    judge: judgeToolResponse,
    // Out of the request's scopes: its public-read scope settles only after
    // every read inside it, and its budget would end the run with the call.
    run: async (runArgs, run) => {
      const engineReads = noPatientCorpusReads();
      const runClock =
        context.testDependencies?.publicReadRunClock ??
        (() => performance.now());
      const startedAtMs = runClock();
      // Told before the admitted run starts; a search call inside reports it.
      let callerSlotWaitMs = 0;
      const read = await runOutsideQueryCounter(
        async () =>
          await runOutsidePublicReadScope(
            async () =>
              await runWithinRequestLatencyBudget(
                {
                  label: `${toolName}.continuation`,
                  budgetMs: PUBLIC_READ_RUN_BUDGET_MS,
                  answerAtMs,
                },
                async () =>
                  await runAsCorpusSearchCaller(
                    caller,
                    async () =>
                      await runWithPatientCorpusReads(
                        async () =>
                          await underFleetCallerSlot({
                            context,
                            signal: run.signal,
                            // No request waits on it: the run budget ends
                            // the wait, as capacity.
                            wait: { type: "until_aborted" },
                            onWaited: (waitedMs) => {
                              callerSlotWaitMs = waitedMs;
                            },
                            run: async (signal) =>
                              await runWithSearchCallerSlotWait(
                                callerSlotWaitMs,
                                async () =>
                                  await runWithPublicReadScope(
                                    { budgetMs: statementBudgetMs, signal },
                                    async () => await execute(runArgs, run),
                                  ),
                              ),
                          }),
                        engineReads,
                      ),
                  ),
              ),
          ),
      );
      return endedQueuedForEngine({
        read,
        signal: run.signal,
        engineReads,
        runMs: runClock() - startedAtMs,
      })
        ? Result.err(
            new EngineQueueStarvedError({
              message: `${toolName} spent its run queued for engine slots`,
            }),
          )
        : read;
    },
  };
};

/**
 * The share of a run its engine reads must have spent waiting (at least one
 * of them at any moment) before the run counts as capacity: below it, the
 * run spent its time in work of its own (database statements before or
 * beside the engine reads), and that is a timeout like any other.
 */
const QUEUED_SHARE_OF_RUN_FOR_CAPACITY = 0.8;

/**
 * Whether a run that ended as a timeout spent it waiting for engine slots:
 * no read was ever admitted, one left the queue unadmitted, and its reads
 * were waiting for most of the run.
 */
const endedQueuedForEngine = <TData>({
  read,
  signal,
  engineReads,
  runMs,
}: {
  read: Result<InternalToolResult<TData>, unknown>;
  signal: AbortSignal;
  engineReads: PatientCorpusReads;
  runMs: number;
}): boolean => {
  if (
    engineReads.admitted > 0 ||
    engineReads.leftQueued === 0 ||
    engineReads.queuedMs < runMs * QUEUED_SHARE_OF_RUN_FOR_CAPACITY
  ) {
    return false;
  }
  if (signal.aborted) {
    return true;
  }
  return Result.isError(read)
    ? readRunFailure(read.error) === "timed_out"
    : judgeToolResponse(read.value).type === "timed_out";
};

export const runContinuablePublicRead = async <TArgs, TData, P>({
  toolName,
  continuation,
  args,
  continuationToken,
  resumeMatchingArgs = false,
  responseWaitMs = PUBLIC_READ_RESPONSE_DEADLINE_MS,
  visibilityRevision,
  context,
  execute,
  finish,
}: RunContinuablePublicReadOptions<TArgs, TData, P>): Promise<
  TypedMcpToolResponse<TData | PublicReadRunning<P>>
> => {
  const scope =
    visibilityRevision === undefined
      ? context.organizationId
      : canonicalCorpusJson([context.organizationId, visibilityRevision]);
  const callerWorkId = continuationWorkId(toolName, scope, args);
  let workArgs = args;
  let via: "call" | "token" = resumeMatchingArgs ? "token" : "call";
  if (continuationToken !== undefined) {
    const resolved = await continuation.resolveToken(continuationToken, scope);
    if (resolved.status === "resolved") {
      workArgs = resolved.args;
      via = "token";
    } else if (continuationToken === callerWorkId) {
      // The token is these arguments' own work: no spec is needed to honour it.
      via = "token";
    } else {
      return continuationExpiredResult(toolName);
    }
  }
  const caller = mcpPublicReadCallerKey(context);
  const responseDeadlineMs = Math.min(
    context.testDependencies?.publicReadResponseDeadlineMs ?? responseWaitMs,
    Math.max(
      0,
      (remainingRequestBudgetMs() ?? Number.POSITIVE_INFINITY) -
        RESPONSE_RESERVE_MS,
    ),
  );
  const outcome = await continuation.attach({
    via,
    responseDeadlineMs,
    work: continuedWork({
      toolName,
      workId: continuationToken ?? callerWorkId,
      caller,
      scope,
      args: workArgs,
      context,
      answerAtMs:
        performance.now() + responseDeadlineMs * READ_ON_SHARE_OF_RESPONSE_WAIT,
      execute,
    }),
  });
  switch (outcome.status) {
    case "finished":
      return await finish(withCollectingRequestId(outcome.result));
    case "running":
      // Not the result yet: the call's outcome says so, so a minute of these
      // reads as slow rather than healthy.
      return markMcpToolCallStillRunning(
        toolDataResult<PublicReadRunning<P>, PublicReadRunning<P>>({
          status: "running",
          continuationToken: outcome.token,
          retryAfterMs: outcome.retryAfterMs,
          phase: outcome.phase,
          message: runningMessage(toolName, outcome.phase),
          partial: outcome.progress,
        }),
      );
    case "timed_out":
      return publicReadTimedOutResult(toolName, outcome);
    case "exhausted":
      return publicReadUnfinishedResult(toolName);
    case "failed":
      return failedReadResult(outcome.error);
    default:
      outcome satisfies never;
      return panic("Unhandled continuation outcome");
  }
};
