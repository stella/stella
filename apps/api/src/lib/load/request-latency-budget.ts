import { panic, Result } from "better-result";

import type { WithTimeoutScheduler } from "@stll/concurrency/with-timeout";
import { classifyFailure } from "@stll/errors";

import { contextStore } from "@/api/lib/async-context/context-stores";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import { withTimeout } from "@/api/lib/with-timeout";

/**
 * The latency budget of the request being served, carried through its work.
 *
 * A caller waits for the whole answer, so nothing a request waits on may
 * outwait the request itself: a dependency with a longer timeout turns one
 * slow dependency into a slow request that still answers, which no error
 * alarm sees. An MCP `tools/call` opens a scope with its tool's budget
 * (`mcp/tool-latency-budgets.ts`). Inside it:
 *
 * - shared clients clamp their own timeouts with `requestBoundedTimeout`
 *   (the corpus index client, the public-law transaction deadline), so the
 *   request fails fast at its budget instead of waiting theirs out, and
 *   report that failure as the budget's (`requestBudgetExpiry`), which every
 *   surface answers as a timeout rather than as the dependency failing;
 * - an optional step runs through `runBoundedRequestStep` with a named
 *   sub-budget, and answers a typed degraded outcome the caller reports
 *   instead of blocking.
 *
 * Outside a scope (background work, routes without a declared budget) both
 * leave the caller's own timeout as it is.
 */
type RequestLatencyScope = {
  readonly label: string;
  readonly budgetMs: number;
  /** `performance.now()` at which the budget runs out. */
  readonly deadlineAtMs: number;
  /**
   * `performance.now()` by which the work wants its answer in hand, before the
   * budget ends, so the rest of the budget shapes and sends it. Nothing is
   * cancelled at it by itself: optional work asks for it
   * (`runBeforeAnswerDeadline`).
   */
  readonly answerAtMs?: number | undefined;
};

/**
 * Read at each use: a request's scope is fixed, while one several requests
 * share grows as they join it (`sharedLatencyBudget`). Undefined when the
 * work is bounded by no deadline, as outside a scope.
 */
type LatencyScopeReader = () => RequestLatencyScope | undefined;

const requestLatencyScope = contextStore<LatencyScopeReader>(
  "load.request-latency",
);

const currentScope = (): RequestLatencyScope | undefined =>
  requestLatencyScope.getStore()?.();

/**
 * Run `fn` in a scope derived from the current one, re-derived at each read
 * so it follows a shared scope as it grows. Outside a scope, `fn` runs as it
 * is.
 */
const runInDerivedScope = <T>(
  derive: (scope: RequestLatencyScope) => RequestLatencyScope,
  fn: () => T,
): T => {
  const parent = requestLatencyScope.getStore();
  if (parent === undefined) {
    return fn();
  }
  return requestLatencyScope.run(() => {
    const scope = parent();
    return scope === undefined ? undefined : latencyScope(derive(scope));
  }, fn);
};

/**
 * The one way a scope is made. An answer due before the work began is due at
 * the start, so the answer deadline is never before the start, and a scope
 * cut at it (`runBeforeAnswerDeadline`) never has a negative budget.
 */
const latencyScope = ({
  label,
  budgetMs,
  deadlineAtMs,
  answerAtMs,
}: RequestLatencyScope): RequestLatencyScope => ({
  label,
  budgetMs,
  deadlineAtMs,
  answerAtMs:
    answerAtMs === undefined
      ? undefined
      : Math.max(answerAtMs, deadlineAtMs - budgetMs),
});

/**
 * Open a request latency scope. `startedAtMs` is the `performance.now()` at
 * which the request began, so time spent before the scope opens (auth,
 * context, server build) is charged to the budget the request is judged by;
 * omitted, the budget starts now.
 */
export const runWithinRequestLatencyBudget = <T>(
  {
    label,
    budgetMs,
    startedAtMs = performance.now(),
    answerAtMs,
  }: {
    label: string;
    budgetMs: number;
    startedAtMs?: number | undefined;
    answerAtMs?: number | undefined;
  },
  fn: () => T,
): T => {
  const scope = latencyScope({
    label,
    budgetMs,
    deadlineAtMs: startedAtMs + budgetMs,
    answerAtMs,
  });
  return requestLatencyScope.run(() => scope, fn);
};

/** When a scope's work began: its budget is counted from there. */
const startedAtOf = (scope: RequestLatencyScope): number =>
  scope.deadlineAtMs - scope.budgetMs;

/**
 * Run `fn` under a deadline `reserveMs` before the request's, so everything
 * it waits on gives up with time left to answer from what did finish. Its
 * reads keep the request's place in shared queues. Outside a scope, `fn` runs
 * as it is.
 */
export const runBeforeRequestDeadline = <T>(
  { label, reserveMs }: { label: string; reserveMs: number },
  fn: () => T,
): T =>
  runInDerivedScope(
    (scope) => ({
      label,
      budgetMs: scope.budgetMs - reserveMs,
      deadlineAtMs: scope.deadlineAtMs - reserveMs,
      answerAtMs:
        scope.answerAtMs === undefined
          ? undefined
          : scope.answerAtMs - reserveMs,
    }),
    fn,
  );

/** When the caller must have its answer: never later than the budget's end. */
const answerDeadlineAtMs = (scope: RequestLatencyScope): number =>
  Math.min(scope.deadlineAtMs, scope.answerAtMs ?? scope.deadlineAtMs);

/**
 * What is left until the caller wants its answer; undefined outside a scope.
 * Work the answer can do without asks this before it starts, not
 * `remainingRequestBudgetMs`, which also counts the time kept to shape the
 * answer.
 */
export const remainingAnswerTimeMs = (): number | undefined => {
  const scope = currentScope();
  return scope === undefined
    ? undefined
    : Math.max(0, answerDeadlineAtMs(scope) - performance.now());
};

/**
 * Run work the answer can do without, under the caller's answer deadline: its
 * reads give up there, as an expired budget, instead of holding the answer
 * already in hand past it. They keep the request's place in shared queues.
 * Outside a scope, `fn` runs as it is.
 */
export const runBeforeAnswerDeadline = <T>(fn: () => T): T =>
  runInDerivedScope((scope) => {
    const deadlineAtMs = answerDeadlineAtMs(scope);
    return {
      ...scope,
      budgetMs: scope.budgetMs - (scope.deadlineAtMs - deadlineAtMs),
      deadlineAtMs,
    };
  }, fn);

/**
 * Run `fn` wanting its answer in hand once `share` of the whole budget has
 * passed: optional work stops there (`runBeforeAnswerDeadline`), and the rest
 * of the budget shapes the answer. Shaping an answer takes as long however
 * late the work was admitted, so the time kept for it is a share of the
 * call, not of what was left when the work began. Outside a scope, `fn` runs
 * as it is.
 */
export const runWithAnswerDeadline = <T>(share: number, fn: () => T): T =>
  runInDerivedScope(
    (scope) => ({
      ...scope,
      answerAtMs: scope.deadlineAtMs - scope.budgetMs * (1 - share),
    }),
    fn,
  );

/** What is left of the current request's budget; undefined outside a scope. */
export const remainingRequestBudgetMs = (): number | undefined => {
  const scope = currentScope();
  return scope === undefined
    ? undefined
    : Math.max(0, scope.deadlineAtMs - performance.now());
};

/**
 * The `performance.now()` at which the current request began, the start its
 * budget is counted from; undefined outside a scope. Shared work queues
 * order by it, so the request that has waited longest goes first.
 */
export const requestStartedAtMs = (): number | undefined => {
  const scope = currentScope();
  return scope === undefined ? undefined : startedAtOf(scope);
};

/**
 * The latency budget of work several requests share. It runs as long as the
 * latest of theirs, counted from the earliest start, and wants its answer
 * when the latest of them does: no caller's budget cuts the work short for
 * another, and none shrinks it by leaving. A caller bounded by no deadline
 * leaves the work unbounded. Timeouts already set when a caller joins keep
 * the deadline they were set with.
 */
export const sharedLatencyBudget = () => {
  let shared:
    | { type: "open" }
    | { type: "bounded"; scope: RequestLatencyScope }
    | { type: "unbounded" } = { type: "open" };
  const read = () => (shared.type === "bounded" ? shared.scope : undefined);
  return {
    /**
     * Grow the budget to the current request's. `extended` when the work
     * would otherwise have had to end before this request's deadline.
     */
    addCaller: (): "extended" | "within" => {
      const own = currentScope();
      switch (shared.type) {
        case "unbounded":
          return "within";
        case "open":
          shared =
            own === undefined
              ? { type: "unbounded" }
              : { type: "bounded", scope: own };
          return "extended";
        case "bounded": {
          if (own === undefined) {
            shared = { type: "unbounded" };
            return "extended";
          }
          const { scope } = shared;
          const startedAtMs = Math.min(startedAtOf(scope), startedAtOf(own));
          const deadlineAtMs = Math.max(scope.deadlineAtMs, own.deadlineAtMs);
          shared = {
            type: "bounded",
            scope: latencyScope({
              label: scope.label,
              budgetMs: deadlineAtMs - startedAtMs,
              deadlineAtMs,
              answerAtMs: Math.max(
                answerDeadlineAtMs(scope),
                answerDeadlineAtMs(own),
              ),
            }),
          };
          return own.deadlineAtMs > scope.deadlineAtMs ? "extended" : "within";
        }
        default:
          shared satisfies never;
          return panic("Unknown shared latency budget");
      }
    },
    run: <T>(fn: () => T): T => requestLatencyScope.run(read, fn),
  };
};

/**
 * How far below the request's deadline a timeout may end and still be the
 * request's: the clamp floors to whole milliseconds, so a clamped timer fires
 * up to a millisecond early.
 */
const REQUEST_DEADLINE_FLOOR_MS = 1;

/**
 * A timeout bounded by the request's budget, and whether the deadline it keeps
 * is the request's own. Only then is its expiry the budget's
 * (`requestBudgetExpiry`); a shorter timeout of the dependency's own that
 * fires while the request still has time is the dependency's failure.
 */
export type RequestBoundedTimeout = {
  readonly timeoutMs: number;
  readonly endsAtRequestDeadline: boolean;
};

/**
 * `timeoutMs`, or what is left of the request's budget when that is shorter.
 *
 * Never below one millisecond: the timers this feeds read zero as "no
 * deadline", which is the opposite of a spent budget. A non-positive
 * `timeoutMs` (no deadline of its own) is bounded by the request alone.
 */
export const requestBoundedTimeout = (
  timeoutMs: number,
): RequestBoundedTimeout => {
  const remaining = remainingRequestBudgetMs();
  if (remaining === undefined) {
    return { timeoutMs, endsAtRequestDeadline: false };
  }
  const bounded = Math.max(1, Math.floor(remaining));
  return timeoutMs > 0 && timeoutMs < remaining - REQUEST_DEADLINE_FLOOR_MS
    ? { timeoutMs, endsAtRequestDeadline: false }
    : {
        timeoutMs: timeoutMs > 0 ? Math.min(timeoutMs, bounded) : bounded,
        endsAtRequestDeadline: true,
      };
};

/** `requestBoundedTimeout` for a caller that never attributes the expiry. */
export const requestBoundedTimeoutMs = (timeoutMs: number): number =>
  requestBoundedTimeout(timeoutMs).timeoutMs;

/** Every failure `requestBudgetExpiry` attributed to a request's budget. */
const budgetExpiries = new WeakSet<TimeoutError>();

/** How deep `findRequestBudgetExpiry` follows a chain of causes. */
const MAX_BUDGET_EXPIRY_CAUSE_DEPTH = 8;

/**
 * The request budget expiry a failure carries, through the wrappers and causes
 * it reached the caller in, or undefined when the budget did not end it.
 */
export const findRequestBudgetExpiry = (
  error: unknown,
): TimeoutError | undefined => {
  const visited = new Set<unknown>();
  let current = error;
  for (
    let depth = 0;
    depth <= MAX_BUDGET_EXPIRY_CAUSE_DEPTH &&
    current instanceof Error &&
    !visited.has(current);
    depth++
  ) {
    if (current instanceof TimeoutError && budgetExpiries.has(current)) {
      return current;
    }
    visited.add(current);
    const wrapper = current;
    // A cause getter that throws ends the walk: no budget expiry is readable.
    const cause = Result.try(() => wrapper.cause);
    if (Result.isError(cause)) {
      return undefined;
    }
    current = cause.value;
  }
  return undefined;
};

/**
 * A failure the request's budget caused, as the budget's own `TimeoutError`
 * (classified `timeout_budgeted`, the original failure as its cause), or
 * undefined outside a scope and for any other failure.
 *
 * A dependency the request clamped to its deadline fails in its own terms (a
 * cancelled statement, a session the server ended). Only the caller knows
 * whether the timeout that fired was the one the request's budget shortened
 * (`clampedTimeout`, recorded when it installed the timeout), so only then is
 * the failure the budget's, even a hair before the deadline (the clamp floors
 * to whole milliseconds). Any other failure, a timeout of its own or an
 * explicit cancel among them, keeps its own grade.
 */
export const requestBudgetExpiry = (
  cause: unknown,
  { clampedTimeout }: { clampedTimeout: boolean },
): TimeoutError | undefined => {
  const scope = currentScope();
  if (scope === undefined || !clampedTimeout) {
    return undefined;
  }
  const expiry = classifyFailure(
    new TimeoutError({
      message: `${scope.label} exceeded its ${String(scope.budgetMs)}ms latency budget`,
      label: scope.label,
      timeoutMs: scope.budgetMs,
      cause,
    }),
    "timeout_budgeted",
  );
  budgetExpiries.add(expiry);
  return expiry;
};

/**
 * How an optional request step ended.
 *
 * `degraded` means the step's sub-budget, or the request's own, ran out: the
 * caller answers without the step and says so. Its error is classified
 * `timeout_budgeted`, so observing it never grades as an unbounded timeout.
 */
export type BoundedRequestStep<T> =
  | { readonly status: "complete"; readonly value: T }
  | {
      readonly status: "degraded";
      readonly reason: "budget_exhausted";
      readonly budgetMs: number;
      readonly error: TimeoutError;
    }
  | { readonly status: "failed"; readonly error: unknown };

/** The optional request steps a sub-budget names, each its own telemetry
 *  label. */
const REQUEST_STEP_TIMEOUT_LABEL = {
  "case-law-admitted-courts": "case-law-admitted-courts",
  "case-law-court-filter-vocabulary": "case-law-court-filter-vocabulary",
  "case-law-relaxed-top-up": "case-law-relaxed-top-up",
  "case-law-term-decision-counts": "case-law-term-decision-counts",
} as const;
export type RequestStepLabel = keyof typeof REQUEST_STEP_TIMEOUT_LABEL;

type BoundedRequestStepOptions = {
  label: RequestStepLabel;
  budgetMs: number;
  /** The deadline's timer; tests pass one they drive. */
  scheduleTimeout?: WithTimeoutScheduler | undefined;
};

/** How a step that ran under `withTimeout` ended, as a bounded step. */
const boundedStepOutcome = <T>(
  outcome: Result<T, unknown>,
  label: RequestStepLabel,
  timeoutMs: number,
): BoundedRequestStep<T> => {
  if (Result.isOk(outcome)) {
    return { status: "complete", value: outcome.value };
  }
  const { error } = outcome;
  if (error instanceof TimeoutError && error.label === label) {
    return {
      status: "degraded",
      reason: "budget_exhausted",
      budgetMs: timeoutMs,
      error: classifyFailure(error, "timeout_budgeted"),
    };
  }
  return { status: "failed", error };
};

/**
 * Run an optional step under a named sub-budget of the request's budget.
 *
 * The step gets `budgetMs` or what is left of the request, whichever is
 * shorter; the census (`request-path-timeout-census.test.ts`) holds every
 * sub-budget under the budget of each tool that reaches it.
 */
export const runBoundedRequestStep = async <T>(
  operation: (signal: AbortSignal) => Promise<T>,
  { label, budgetMs, scheduleTimeout }: BoundedRequestStepOptions,
): Promise<BoundedRequestStep<T>> => {
  const timeoutMs = requestBoundedTimeoutMs(budgetMs);
  const outcome = await Result.tryPromise({
    try: async () =>
      await withTimeout(operation, {
        label: REQUEST_STEP_TIMEOUT_LABEL[label],
        timeoutMs,
        scheduleTimeout,
      }),
    catch: (cause) => cause,
  });
  return boundedStepOutcome(outcome, label, timeoutMs);
};

/**
 * An optional step started before its answer is needed, and bounded only
 * from `settle`: its sub-budget is the one `runBoundedRequestStep` would give
 * it if started there, so starting it earlier can only give it more time,
 * never abandon it sooner. When the sub-budget runs out, the step is aborted
 * and answers `degraded`, as there. Disposing it (`using`) aborts a step
 * whose answer is no longer wanted, on every way out of its scope; a settled
 * step ignores it.
 */
export const startBoundedRequestStep = <T>(
  /**
   * The step, given its abort signal and `due`, which resolves when its
   * answer is first wanted (`settle`): a step can hold work back until then.
   */
  operation: (signal: AbortSignal, due: Promise<undefined>) => Promise<T>,
  { label }: { label: RequestStepLabel },
) => {
  const controller = new AbortController();
  const due = Promise.withResolvers<undefined>();
  const startedAt = performance.now();
  // Its outcome is held as a value, so a failure before `settle` is still
  // settle's to report.
  const running = Result.tryPromise({
    try: async () => await operation(controller.signal, due.promise),
    catch: (cause) => cause,
  });
  return {
    /** When the step started, for the time it reports. */
    startedAt,
    settle: async ({
      budgetMs,
      scheduleTimeout,
    }: Omit<BoundedRequestStepOptions, "label">): Promise<
      BoundedRequestStep<T>
    > => {
      due.resolve(undefined);
      const timeoutMs = requestBoundedTimeoutMs(budgetMs);
      const outcome = await Result.tryPromise({
        try: async () =>
          await withTimeout(
            async (signal) => {
              signal.addEventListener(
                "abort",
                () => {
                  controller.abort(signal.reason);
                },
                { once: true },
              );
              return await running;
            },
            {
              label: REQUEST_STEP_TIMEOUT_LABEL[label],
              timeoutMs,
              scheduleTimeout,
            },
          ),
        catch: (cause) => cause,
      });
      // The deadline's failure, else the step's own outcome.
      return boundedStepOutcome(
        Result.isOk(outcome) ? outcome.value : outcome,
        label,
        timeoutMs,
      );
    },
    [Symbol.dispose]: () => {
      controller.abort();
    },
  };
};
