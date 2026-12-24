import { panic, Result } from "better-result";
import type {
  QuickJSAsyncContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
} from "quickjs-emscripten-core";
import { Scope } from "quickjs-emscripten-core";

import { sleep as ownerSleep } from "@stll/concurrency/sleep";
import { Temporal } from "@stll/time";

import { DEFAULT_SANDBOX_LIMITS } from "@/api/handlers/chat/tools/execute/sandbox/limits";
import type { SandboxLimits } from "@/api/handlers/chat/tools/execute/sandbox/limits";
import {
  buildHostBridgePrelude,
  buildNameGuidePrelude,
  SANDBOX_CONSOLE_BRIDGE_GLOBAL,
  SANDBOX_HOST_BRIDGE_GLOBAL,
  SANDBOX_NAME_GUIDE_BRIDGE_GLOBAL,
  SANDBOX_NAME_GUIDE_ERROR_NAME,
} from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox-prelude";
import { transpileSandboxSource } from "@/api/handlers/chat/tools/execute/sandbox/transpile";
import { headOf } from "@/api/lib/chat/text-head";
import { SandboxError } from "@/api/lib/errors/tagged-errors";
import { newQuickJsAsyncContext } from "@/api/lib/quickjs-runtime";

type SandboxFunction = {
  execute: (props: SandboxFunctionExecuteProps) => Promise<unknown>;
};

export type SandboxFunctionRegistry = Record<string, SandboxFunction>;

type SandboxFunctionExecuteProps = {
  input: unknown;
  signal: AbortSignal;
};

type DumpedError = { name?: string; message?: string };
type VmBridgeError = { name: string; message: string };
type HostBridgeState = {
  abortController: AbortController;
  closed: boolean;
  hostCalls: number;
  hostCallLimitTripped: boolean;
  pendingHostWork: Set<Promise<void>>;
};

const UTF_8_ENCODER = new TextEncoder();

// A VM that drains no jobs with no host work outstanding can never settle its
// result promise. Require several consecutive idle passes, separated by a
// macrotask yield, before concluding that, so host work registered from a
// queued task still gets a chance to land.
const VM_IDLE_PASSES_BEFORE_STALL = 3;

const isDumpedError = (value: unknown): value is DumpedError =>
  typeof value === "object" && value !== null;

const dumpVmError = (
  ctx: QuickJSAsyncContext,
  handle: QuickJSHandle,
): DumpedError | undefined =>
  Result.try((): unknown => ctx.dump(handle)).match({
    ok: (dumped) => {
      if (typeof dumped === "string") {
        return { message: dumped };
      }
      if (isDumpedError(dumped)) {
        return dumped;
      }
      if (dumped === undefined) {
        return undefined;
      }

      const message = Result.try(() => JSON.stringify(dumped)).unwrapOr(
        "Unknown sandbox error",
      );
      return { message };
    },
    err: () => undefined,
  });

/** What a guided name stands for, decided by the host when it is called. */
export type SandboxNameVerdict =
  /** Run the registry function `target` in its place, and log `note`. */
  | { kind: "run"; target: string; note: string }
  /** Fail the call with `message`, which names the call to make instead. */
  | { kind: "explain"; message: string }
  /** Not a guided name: the script gets the ReferenceError it would have. */
  | { kind: "none" };

/**
 * Names a script may call that are not script functions (a tool it must call
 * directly, a function spelled without its prefix, a tool this run does not
 * offer), and what each stands for. `names` are predefined as globals the
 * script can still shadow; `resolve` answers when one is called, so a script
 * that catches the failure still reads the explanation. `explainMissing`
 * rewrites an uncaught ReferenceError for a name the guide did not predefine
 * (a typo), or keeps it when it returns undefined.
 */
export type SandboxNameGuide = {
  names: readonly string[];
  resolve: (name: string) => SandboxNameVerdict;
  explainMissing: (name: string) => string | undefined;
};

export type RunSandboxInput = {
  concurrencyKey: string;
  source: string;
  registry: SandboxFunctionRegistry;
  limits?: Partial<SandboxLimits>;
  nameGuide?: SandboxNameGuide | undefined;
};

type RunSandboxSuccess = {
  value: unknown;
  hostCalls: number;
  durationMs: number;
  logs: readonly string[];
};

export type RunSandboxResult = Result<RunSandboxSuccess, SandboxError>;

const MAX_CONCURRENT_SANDBOXES = 4;
const MAX_CONCURRENT_SANDBOXES_PER_KEY = 1;

type SandboxAdmissionRelease = () => void;
type SandboxAdmissionWaiter = {
  concurrencyKey: string;
  resolve: (release: SandboxAdmissionRelease) => void;
};

let activeSandboxCount = 0;
const activeSandboxCountByKey = new Map<string, number>();
const sandboxAdmissionQueue: SandboxAdmissionWaiter[] = [];
// Test-only observers of queue changes; see `whenSandboxAdmissionQueued`.
const sandboxAdmissionQueueListeners = new Set<() => void>();
const notifySandboxAdmissionQueueListeners = (): void => {
  for (const listener of sandboxAdmissionQueueListeners) {
    listener();
  }
};

// Every in-flight host-call promise (see `runHostCall`), tracked at module
// scope purely so tests can await the full unwind of a run. A timed-out run
// returns at its deadline while its orphaned host promise keeps settling in
// the background; without a way to await that tail, the leftover work bleeds
// across test and file boundaries (Bun runs a package's test files in one
// shared process) and perturbs the timing-sensitive admission-queue tests.
// Entries are added on registration and removed when the promise settles, so
// this never retains work and does not alter execution behaviour.
const sandboxHostWorkInFlight = new Set<Promise<void>>();

/**
 * Default budget for {@link awaitSandboxAdmissionIdle}. Generously above the
 * host-work tail a test legitimately leaves behind (every sandbox test settles
 * the host calls it starts) yet below the sandbox test suite's 15s per-test
 * ceiling, so a genuinely stranded host promise fails the drain fast with a
 * diagnostic instead of silently 15s-timing-out every subsequent test.
 */
const SANDBOX_ADMISSION_IDLE_TIMEOUT_MS = 10_000;

type SandboxAdmissionSnapshot = {
  activeSandboxCount: number;
  queuedWaiters: number;
  hostWorkInFlight: number;
};

const snapshotSandboxAdmission = (): SandboxAdmissionSnapshot => ({
  activeSandboxCount,
  queuedWaiters: sandboxAdmissionQueue.length,
  hostWorkInFlight: sandboxHostWorkInFlight.size,
});

/**
 * Thrown by {@link awaitSandboxAdmissionIdle} (a test-only hook) when the
 * process-global admission state cannot reach idle within its budget. It exists
 * to make a poisoned state loud and localized: a single host promise that never
 * settles (e.g. a test that abandons an unresolved gate before releasing it)
 * otherwise strands an entry in the module-global in-flight set forever, and the
 * drain — which every sandbox `afterEach` awaits — would then hang for the full
 * per-test timeout on that test AND every test after it in the shared Bun
 * process. Surfacing the live counters names the culprit instead of burying it
 * under a uniform wall of 15s hook timeouts.
 */
export class SandboxAdmissionNotIdleError extends Error {
  readonly snapshot: SandboxAdmissionSnapshot;

  constructor(snapshot: SandboxAdmissionSnapshot, timeoutMs: number) {
    super(
      `Sandbox admission did not reach idle within ${timeoutMs}ms: ` +
        `activeSandboxCount=${snapshot.activeSandboxCount}, ` +
        `queuedWaiters=${snapshot.queuedWaiters}, ` +
        `hostWorkInFlight=${snapshot.hostWorkInFlight}. ` +
        "A host promise was likely stranded (e.g. a test abandoned an unresolved gate); " +
        "resolve/settle every host call it starts.",
    );
    this.name = "SandboxAdmissionNotIdleError";
    this.snapshot = snapshot;
  }
}

type AwaitSandboxAdmissionIdleOptions = {
  /** Drain budget; see {@link SANDBOX_ADMISSION_IDLE_TIMEOUT_MS}. */
  timeoutMs?: number;
};

// Await the current in-flight host work, but give up at `deadline` so a
// never-settling promise cannot hang the drain. The budget timer is always
// cleared so it can never fire into the following test.
const raceHostWorkAgainstDeadline = async (
  hostWork: readonly Promise<void>[],
  deadline: number,
): Promise<void> => {
  const remainingMs = deadline - Temporal.Now.instant().epochMilliseconds;
  if (remainingMs <= 0) {
    return;
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    timeoutId = setTimeout(resolve, remainingMs);
  });
  try {
    await Promise.race([Promise.allSettled(hostWork), budget]);
  } finally {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }
  }
};

/**
 * Test-only: resolves once a run for `concurrencyKey` waits in the admission
 * queue. Concurrency tests use it to observe "this run is QUEUED behind the
 * cap" as the state transition itself, instead of sleeping or polling the
 * counters. The waiter push and admission flush both happen synchronously
 * inside `runSandbox`'s first await, and every queue change notifies listeners,
 * so the promise settles in the same task as the transition.
 */
export const whenSandboxAdmissionQueued = async (
  concurrencyKey: string,
): Promise<void> => {
  const isQueued = () =>
    sandboxAdmissionQueue.some(
      (waiter) => waiter.concurrencyKey === concurrencyKey,
    );
  if (isQueued()) {
    return;
  }
  const reached = Promise.withResolvers<undefined>();
  const listener = () => {
    if (isQueued()) {
      reached.resolve(undefined);
    }
  };
  sandboxAdmissionQueueListeners.add(listener);
  try {
    await reached.promise;
  } finally {
    sandboxAdmissionQueueListeners.delete(listener);
  }
};

/**
 * Test-only: leave a stranded entry (a host promise that never settles) in the
 * process-global in-flight set. Drain tests use it DIRECTLY instead of racing
 * a real run's wall-clock ceiling against QuickJS startup on a loaded runner:
 * with a small `maxTotalDurationMs`, the ceiling can pass before the script's
 * host call ever executes, so the end-to-end construction of a strand is
 * nondeterministic under CI load.
 */
export const strandSandboxHostWorkForTest = (): void => {
  sandboxHostWorkInFlight.add(
    new Promise<void>(() => {
      // never settles; models a stranded host call
    }),
  );
};

/**
 * Test-only drain hook: resolves once the process-global sandbox admission
 * state is fully idle — no admitted runs, an empty admission queue, and no
 * orphaned host work still settling in the background. It only READS the
 * admission counters (`activeSandboxCount`, the queue) and awaits
 * already-scheduled work; it never resets those counters, so it cannot mask a
 * real admission-accounting bug. Every sandbox test file registers it in
 * `afterEach` (see `registerSandboxTestHygiene`) so one test's background host
 * work cannot leak into the timing of the next.
 *
 * The wait is bounded: a host promise that never settles cannot hold an
 * admission slot (the slot is released in `runSandbox`'s `finally` at the run's
 * deadline), but it lingers forever in `sandboxHostWorkInFlight`. Without a
 * bound the drain would then hang for the whole per-test timeout on this test
 * and every later one. On timeout we therefore evict the stranded in-flight
 * host work (a test-support set, safe to clear once we have waited past every
 * legitimate tail) so the poison does not cascade, and throw a diagnostic naming
 * the live counters. Admission counts are never cleared: if they are the stuck
 * dimension, that is a genuine accounting bug and it should keep surfacing.
 */
export const awaitSandboxAdmissionIdle = async ({
  timeoutMs = SANDBOX_ADMISSION_IDLE_TIMEOUT_MS,
}: AwaitSandboxAdmissionIdleOptions = {}): Promise<void> => {
  const deadline = Temporal.Now.instant().epochMilliseconds + timeoutMs;

  while (
    // oxlint-disable-next-line no-unmodified-loop-condition -- released by admission callbacks that settle during the awaited work below, not in this loop body
    activeSandboxCount > 0 ||
    sandboxAdmissionQueue.length > 0 ||
    sandboxHostWorkInFlight.size > 0
  ) {
    if (Temporal.Now.instant().epochMilliseconds >= deadline) {
      const snapshot = snapshotSandboxAdmission();
      // Drop the stranded host-work tail so the next test starts clean; keep
      // the admission counters intact so a real accounting bug still surfaces.
      sandboxHostWorkInFlight.clear();
      throw new SandboxAdmissionNotIdleError(snapshot, timeoutMs);
    }

    if (sandboxHostWorkInFlight.size > 0) {
      await raceHostWorkAgainstDeadline(
        Array.from(sandboxHostWorkInFlight),
        deadline,
      );
      continue;
    }

    await ownerSleep(0);
  }
};

const buildSandboxScript = (
  transpiledBody: string,
  nameGuide: SandboxNameGuide | undefined,
): string =>
  `${buildHostBridgePrelude()}\n${nameGuide === undefined ? "" : buildNameGuidePrelude(nameGuide.names)}\n${transpiledBody}`;

/**
 * Whether the script is spending its own budget or parked in
 * {@link waitForHostProgress}, which owns the only suspension.
 */
type SandboxScriptBudget =
  { status: "spending" } | { status: "suspended"; suspendedAtMs: number };

/**
 * The two wall clocks a run answers to. `scriptDeadlineMs` is the script's own
 * budget (`maxDurationMs`) and moves: the interval the host loop spends blocked
 * on an in-flight host call is suspended and then added back, so tool time
 * never counts as script time. Guest code cannot run during that interval, so
 * everything charged to the script deadline really is the script's own work —
 * including a busy loop that starts a host call and never awaits it.
 * `totalDeadlineMs` (`maxTotalDurationMs`) never moves and bounds the run
 * outright.
 */
type SandboxClock = {
  scriptDeadlineMs: number;
  readonly totalDeadlineMs: number;
  budget: SandboxScriptBudget;
};

/** Which of the two clocks expired, for the message a reader gets. */
type SandboxLimitExceeded = "script" | "total";

type CreateSandboxClockProps = {
  startedAtMs: number;
  limits: SandboxLimits;
};

const createSandboxClock = ({
  startedAtMs,
  limits,
}: CreateSandboxClockProps): SandboxClock => ({
  scriptDeadlineMs: startedAtMs + limits.maxDurationMs,
  totalDeadlineMs: startedAtMs + limits.maxTotalDurationMs,
  budget: { status: "spending" },
});

const suspendScriptBudget = (clock: SandboxClock): void => {
  if (clock.budget.status === "suspended") {
    panic("Sandbox script budget was suspended twice");
  }

  clock.budget = {
    status: "suspended",
    suspendedAtMs: Temporal.Now.instant().epochMilliseconds,
  };
};

const resumeScriptBudget = (clock: SandboxClock): void => {
  const { budget } = clock;
  if (budget.status === "spending") {
    panic("Sandbox script budget was resumed without a suspension");
  }

  clock.scriptDeadlineMs +=
    Temporal.Now.instant().epochMilliseconds - budget.suspendedAtMs;
  clock.budget = { status: "spending" };
};

const sandboxLimitExceeded = (
  clock: SandboxClock,
): SandboxLimitExceeded | undefined => {
  const now = Temporal.Now.instant().epochMilliseconds;
  if (now >= clock.totalDeadlineMs) {
    return "total";
  }
  if (clock.budget.status === "suspended") {
    return undefined;
  }

  return now >= clock.scriptDeadlineMs ? "script" : undefined;
};

const errorMessageFromUnknown = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const getUtf8ByteLength = (value: string): number =>
  UTF_8_ENCODER.encode(value).byteLength;

const okUndefined = <TError = never>(): Result<undefined, TError> =>
  Result.ok<null, TError>(null).map(() => globalThis.undefined);

/**
 * Caps on captured console output. Logs ride along on success values AND on
 * SandboxErrors (so a failed run keeps the progress it already logged), which
 * means they land in tool results the model reads; the entry cap bounds a
 * logging loop and the per-entry cap bounds a single huge line.
 */
export const MAX_SANDBOX_LOG_ENTRIES = 100;
export const MAX_SANDBOX_LOG_ENTRY_LENGTH = 2000;
export const SANDBOX_LOG_OVERFLOW_MARKER =
  `[console output truncated after ${MAX_SANDBOX_LOG_ENTRIES} entries]` as const;
const SANDBOX_LOG_ENTRY_TRUNCATION_SUFFIX = "… [truncated]";

/**
 * Prefixes match what `@tanstack/ai-code-mode` parses back out of log lines
 * ("ERROR: ", "WARN: ", "INFO: ") when emitting `code_mode:console` events;
 * plain `log` lines stay unprefixed.
 */
const SANDBOX_LOG_LEVEL_PREFIXES = new Map<string, string>(
  Object.entries({
    warn: "WARN: ",
    error: "ERROR: ",
    info: "INFO: ",
    debug: "DEBUG: ",
  }),
);

type SandboxLogCapture = {
  entries: string[];
  overflowed: boolean;
};

const createSandboxLogCapture = (): SandboxLogCapture => ({
  entries: [],
  overflowed: false,
});

type AppendSandboxLogProps = {
  capture: SandboxLogCapture;
  method: string;
  text: string;
};

const appendSandboxLog = ({
  capture,
  method,
  text,
}: AppendSandboxLogProps): void => {
  if (capture.overflowed) {
    return;
  }
  if (capture.entries.length >= MAX_SANDBOX_LOG_ENTRIES) {
    capture.overflowed = true;
    capture.entries.push(SANDBOX_LOG_OVERFLOW_MARKER);
    return;
  }

  const entry = `${SANDBOX_LOG_LEVEL_PREFIXES.get(method) ?? ""}${text}`;
  capture.entries.push(
    entry.length > MAX_SANDBOX_LOG_ENTRY_LENGTH
      ? `${headOf(entry, MAX_SANDBOX_LOG_ENTRY_LENGTH)}${SANDBOX_LOG_ENTRY_TRUNCATION_SUFFIX}`
      : entry,
  );
};

const attachSandboxLogsToError = (
  error: SandboxError,
  logs: readonly string[],
): SandboxError =>
  logs.length === 0
    ? error
    : new SandboxError({
        reason: error.reason,
        message: error.message,
        logs,
        cause: error.cause,
      });

const createTimeoutError = (
  limits: SandboxLimits,
  exceeded: SandboxLimitExceeded,
): SandboxError =>
  new SandboxError({
    reason: "timeout",
    message:
      exceeded === "script"
        ? `Sandbox execution exceeded maxDurationMs (${limits.maxDurationMs}ms) of script time, which excludes time spent in tool calls.`
        : `Sandbox execution exceeded maxTotalDurationMs (${limits.maxTotalDurationMs}ms) of total time, including time spent in tool calls.`,
  });

const createStalledError = (): SandboxError =>
  new SandboxError({
    reason: "timeout",
    message:
      "Sandbox execution stalled: the script awaits a promise that can never settle.",
  });

const createHostCallLimitError = (limits: SandboxLimits): SandboxError =>
  new SandboxError({
    reason: "host-call-limit",
    message: `Host call limit (${limits.maxHostCalls}) exceeded.`,
  });

const createMemoryError = (message: string): SandboxError =>
  new SandboxError({
    reason: "memory",
    message: `Sandbox exceeded memory limit: ${message}`,
  });

const createNotAScriptFunctionError = (message: string): SandboxError =>
  new SandboxError({
    reason: "not-a-script-function",
    message,
  });

const createRuntimeError = (message: string, cause?: unknown): SandboxError =>
  new SandboxError({
    reason: "runtime",
    message,
    cause,
  });

const createVmBridgeError = (name: string, message: string): VmBridgeError => ({
  name,
  message,
});

const rejectVmPromise = (
  ctx: QuickJSAsyncContext,
  deferred: QuickJSDeferredPromise,
  error: VmBridgeError,
): void => {
  using err = ctx.newError(error);
  deferred.reject(err);
};

type ShouldIgnoreHostCompletionProps = {
  ctx: QuickJSAsyncContext;
  clock: SandboxClock;
  state: HostBridgeState;
};

const shouldIgnoreHostCompletion = ({
  ctx,
  clock,
  state,
}: ShouldIgnoreHostCompletionProps): boolean =>
  state.closed || sandboxLimitExceeded(clock) !== undefined || !ctx.alive;

type SettleDeferredWithBridgeErrorProps = {
  ctx: QuickJSAsyncContext;
  deferred: QuickJSDeferredPromise;
  clock: SandboxClock;
  error: VmBridgeError;
  state: HostBridgeState;
};

const settleDeferredWithBridgeError = ({
  ctx,
  deferred,
  clock,
  error,
  state,
}: SettleDeferredWithBridgeErrorProps): void => {
  if (shouldIgnoreHostCompletion({ ctx, clock, state })) {
    return;
  }

  rejectVmPromise(ctx, deferred, error);
};

type SerializeJsonValueResult = Result<string, SandboxError>;

const serializeJsonValue = (
  value: unknown,
  message: string,
): SerializeJsonValueResult =>
  Result.try({
    try: (): string | undefined => JSON.stringify(value),
    catch: (cause) =>
      new SandboxError({
        reason: "non-serialisable-return",
        message,
        cause,
      }),
  }).andThen((serialised) =>
    serialised === undefined
      ? Result.err(
          new SandboxError({
            reason: "non-serialisable-return",
            message,
          }),
        )
      : Result.ok(serialised),
  );

type SerializeHostFunctionValueResult = Result<
  string | undefined,
  SandboxError
>;

const serializeHostFunctionValue = (
  value: unknown,
): SerializeHostFunctionValueResult =>
  value === undefined
    ? okUndefined()
    : serializeJsonValue(
        value,
        "Host function return value is not JSON-serialisable.",
      );

const createHostBridgeState = (): HostBridgeState => ({
  abortController: new AbortController(),
  closed: false,
  hostCalls: 0,
  hostCallLimitTripped: false,
  pendingHostWork: new Set(),
});

const getActiveSandboxCountForKey = (concurrencyKey: string): number =>
  activeSandboxCountByKey.get(concurrencyKey) ?? 0;

const canAdmitSandbox = (concurrencyKey: string): boolean =>
  activeSandboxCount < MAX_CONCURRENT_SANDBOXES &&
  getActiveSandboxCountForKey(concurrencyKey) <
    MAX_CONCURRENT_SANDBOXES_PER_KEY;

const incrementSandboxAdmissionCounts = (concurrencyKey: string): void => {
  activeSandboxCount += 1;
  activeSandboxCountByKey.set(
    concurrencyKey,
    getActiveSandboxCountForKey(concurrencyKey) + 1,
  );
};

const decrementSandboxAdmissionCounts = (concurrencyKey: string): void => {
  activeSandboxCount -= 1;
  const nextCount = getActiveSandboxCountForKey(concurrencyKey) - 1;
  if (nextCount <= 0) {
    activeSandboxCountByKey.delete(concurrencyKey);
    return;
  }

  activeSandboxCountByKey.set(concurrencyKey, nextCount);
};

const createSandboxAdmissionRelease = (
  concurrencyKey: string,
): SandboxAdmissionRelease => {
  let released = false;

  return () => {
    if (released) {
      return;
    }

    released = true;
    decrementSandboxAdmissionCounts(concurrencyKey);
    flushSandboxAdmissionQueue();
    notifySandboxAdmissionQueueListeners();
  };
};

const flushSandboxAdmissionQueue = (): void => {
  if (sandboxAdmissionQueue.length === 0) {
    return;
  }

  let queueIndex = 0;
  while (queueIndex < sandboxAdmissionQueue.length) {
    if (activeSandboxCount >= MAX_CONCURRENT_SANDBOXES) {
      return;
    }

    const waiter = sandboxAdmissionQueue[queueIndex];
    if (!waiter || !canAdmitSandbox(waiter.concurrencyKey)) {
      queueIndex += 1;
      continue;
    }

    sandboxAdmissionQueue.splice(queueIndex, 1);
    incrementSandboxAdmissionCounts(waiter.concurrencyKey);
    waiter.resolve(createSandboxAdmissionRelease(waiter.concurrencyKey));
  }
};

type AcquireSandboxAdmissionResult = Promise<SandboxAdmissionRelease>;
const acquireSandboxAdmission = async (
  concurrencyKey: string,
): AcquireSandboxAdmissionResult =>
  await new Promise((resolve) => {
    sandboxAdmissionQueue.push({
      concurrencyKey,
      resolve,
    });
    flushSandboxAdmissionQueue();
    notifySandboxAdmissionQueueListeners();
  });

export const runSandbox = async ({
  concurrencyKey,
  source,
  registry,
  limits: partialLimits,
  nameGuide,
}: RunSandboxInput): Promise<RunSandboxResult> => {
  const releaseSandboxAdmission = await acquireSandboxAdmission(concurrencyKey);

  try {
    const startedAt = Temporal.Now.instant().epochMilliseconds;
    const limits: SandboxLimits = {
      ...DEFAULT_SANDBOX_LIMITS,
      ...partialLimits,
    };
    const clock = createSandboxClock({ startedAtMs: startedAt, limits });

    return await Result.gen(async function* () {
      const transpiled = yield* transpileSandboxSource(source);
      const execution = yield* Result.await(
        executeSandboxScript({
          script: buildSandboxScript(transpiled, nameGuide),
          registry,
          limits,
          clock,
          nameGuide,
        }),
      );

      return Result.ok({
        value: execution.value,
        hostCalls: execution.hostCalls,
        durationMs: Temporal.Now.instant().epochMilliseconds - startedAt,
        logs: execution.logs,
      });
    });
  } finally {
    releaseSandboxAdmission();
  }
};

type MarshalReturnValueResult = Result<unknown, SandboxError>;

const marshalReturnValue = (
  ctx: QuickJSAsyncContext,
  valueHandle: QuickJSHandle,
  limits: SandboxLimits,
): MarshalReturnValueResult =>
  Result.gen(function* () {
    const value = yield* Result.try({
      try: (): unknown => ctx.dump(valueHandle),
      catch: (cause) =>
        new SandboxError({
          reason: "non-serialisable-return",
          message: "Sandbox return value could not be marshalled.",
          cause,
        }),
    });

    if (value === undefined) {
      return okUndefined();
    }

    const serialised = yield* serializeJsonValue(
      value,
      "Sandbox return value is not JSON-serialisable.",
    );
    const byteLength = getUtf8ByteLength(serialised);

    if (byteLength > limits.maxReturnBytes) {
      return Result.err(
        new SandboxError({
          reason: "return-too-large",
          message: `Sandbox return value (${byteLength} bytes) exceeds limit of ${limits.maxReturnBytes} bytes.`,
        }),
      );
    }

    return Result.ok(value);
  });

type ExecuteSandboxSuccess = {
  value: unknown;
  hostCalls: number;
  logs: readonly string[];
};

type ExecuteSandboxScriptResult = Result<ExecuteSandboxSuccess, SandboxError>;
type ExecuteSandboxScriptProps = {
  script: string;
  registry: SandboxFunctionRegistry;
  limits: SandboxLimits;
  clock: SandboxClock;
  nameGuide: SandboxNameGuide | undefined;
};

type CreateSandboxContextResult = Result<QuickJSAsyncContext, SandboxError>;

const createSandboxContext = async (): Promise<CreateSandboxContextResult> =>
  await Result.tryPromise({
    try: async () => await newQuickJsAsyncContext(),
    catch: (cause) =>
      new SandboxError({
        reason: "runtime",
        message: "Failed to initialize sandbox runtime.",
        cause,
      }),
  });

const executeSandboxScript = async ({
  script,
  registry,
  limits,
  clock,
  nameGuide,
}: ExecuteSandboxScriptProps): Promise<ExecuteSandboxScriptResult> => {
  const state = createHostBridgeState();
  const logCapture = createSandboxLogCapture();

  return await Scope.withScopeAsync(async (scope) => {
    const sandboxContext = await createSandboxContext();
    if (Result.isError(sandboxContext)) {
      return Result.err(sandboxContext.error);
    }

    const ctx = scope.manage(sandboxContext.value);
    configureSandboxRuntime({ ctx, limits, clock, state });

    const readCall = ctx.newFunction(
      SANDBOX_HOST_BRIDGE_GLOBAL,
      (nameHandle, argsHandle) =>
        handleStellaCall({
          ctx,
          scope,
          state,
          registry,
          limits,
          clock,
          nameHandle,
          argsHandle,
        }),
    );
    scope.manage(readCall);
    ctx.setProp(ctx.global, SANDBOX_HOST_BRIDGE_GLOBAL, readCall);

    // Console output is captured host-side (a synchronous sink outside the
    // guest heap), so it survives every in-execution failure — timeout,
    // memory, runtime throw — and never counts against the host-call cap.
    const consoleCall = ctx.newFunction(
      SANDBOX_CONSOLE_BRIDGE_GLOBAL,
      (methodHandle, textHandle) => {
        appendSandboxLog({
          capture: logCapture,
          method: ctx.getString(methodHandle),
          text: ctx.getString(textHandle),
        });
      },
    );
    scope.manage(consoleCall);
    ctx.setProp(ctx.global, SANDBOX_CONSOLE_BRIDGE_GLOBAL, consoleCall);

    if (nameGuide !== undefined) {
      // Each redirected name is noted once per run, however often it is
      // called, so the log keeps room for the script's own output.
      const notedNames = new Set<string>();
      const nameGuideCall = ctx.newFunction(
        SANDBOX_NAME_GUIDE_BRIDGE_GLOBAL,
        (nameHandle) => {
          const answer = answerGuidedName({
            name: ctx.getString(nameHandle),
            nameGuide,
            registry,
            onNote: (name, note) => {
              if (notedNames.has(name)) {
                return;
              }
              notedNames.add(name);
              appendSandboxLog({
                capture: logCapture,
                method: "warn",
                text: note,
              });
            },
          });
          return ctx.newString(JSON.stringify(answer ?? {}));
        },
      );
      scope.manage(nameGuideCall);
      ctx.setProp(ctx.global, SANDBOX_NAME_GUIDE_BRIDGE_GLOBAL, nameGuideCall);
    }

    try {
      return (
        await runScriptInContext({
          ctx,
          scope,
          state,
          script,
          limits,
          clock,
          nameGuide,
        })
      )
        .map((value) => ({
          value,
          hostCalls: state.hostCalls,
          logs: logCapture.entries,
        }))
        .mapError((error) =>
          attachSandboxLogsToError(error, logCapture.entries),
        );
    } finally {
      state.abortController.abort();
      state.closed = true;
    }
  });
};

type GuidedNameAnswer = { run: string } | { explain: string } | undefined;

type AnswerGuidedNameProps = {
  name: string;
  nameGuide: SandboxNameGuide;
  registry: SandboxFunctionRegistry;
  onNote: (name: string, note: string) => void;
};

/**
 * The guest-side answer for a guided name. A `run` verdict only ever names a
 * function already in this run's registry, which the guest then calls through
 * the same host bridge (and host-call cap) as any script call, so a guide can
 * redirect a call but never widen what a script can reach.
 */
const answerGuidedName = ({
  name,
  nameGuide,
  registry,
  onNote,
}: AnswerGuidedNameProps): GuidedNameAnswer => {
  const verdict = nameGuide.resolve(name);
  switch (verdict.kind) {
    case "run": {
      if (!Object.hasOwn(registry, verdict.target)) {
        return undefined;
      }
      onNote(name, verdict.note);
      return { run: verdict.target };
    }
    case "explain": {
      return { explain: verdict.message };
    }
    case "none": {
      return undefined;
    }
    default: {
      verdict satisfies never;
      return panic("Unhandled sandbox name verdict");
    }
  }
};

/** The name an uncaught `ReferenceError` reports as undefined. */
const MISSING_NAME_PATTERN = /^'?([A-Za-z_$][\w$]*)'? is not defined$/u;

const explainVmError = (
  err: DumpedError | undefined,
  nameGuide: SandboxNameGuide | undefined,
): SandboxError | undefined => {
  if (nameGuide === undefined || err === undefined) {
    return undefined;
  }
  if (err.message === undefined) {
    return undefined;
  }
  if (err.name === SANDBOX_NAME_GUIDE_ERROR_NAME) {
    return createNotAScriptFunctionError(err.message);
  }
  if (err.name !== "ReferenceError") {
    return undefined;
  }
  const missing = MISSING_NAME_PATTERN.exec(err.message)?.[1];
  const explained =
    missing === undefined ? undefined : nameGuide.explainMissing(missing);
  return explained === undefined
    ? undefined
    : createNotAScriptFunctionError(explained);
};

type ConfigureSandboxRuntimeProps = {
  ctx: QuickJSAsyncContext;
  limits: SandboxLimits;
  clock: SandboxClock;
  state: HostBridgeState;
};

const configureSandboxRuntime = ({
  ctx,
  limits,
  clock,
  state,
}: ConfigureSandboxRuntimeProps): void => {
  ctx.runtime.setMemoryLimit(limits.maxMemoryBytes);
  ctx.runtime.setMaxStackSize(limits.maxStackBytes);
  ctx.runtime.setInterruptHandler(
    () =>
      state.hostCallLimitTripped || sandboxLimitExceeded(clock) !== undefined,
  );
};

type HandleStellaCallProps = {
  ctx: QuickJSAsyncContext;
  scope: Scope;
  state: HostBridgeState;
  registry: SandboxFunctionRegistry;
  limits: SandboxLimits;
  clock: SandboxClock;
  nameHandle: QuickJSHandle;
  argsHandle: QuickJSHandle;
};

const handleStellaCall = ({
  ctx,
  scope,
  state,
  registry,
  limits,
  clock,
  nameHandle,
  argsHandle,
}: HandleStellaCallProps): QuickJSHandle => {
  const deferred = scope.manage(ctx.newPromise());

  if (state.hostCalls >= limits.maxHostCalls) {
    state.hostCallLimitTripped = true;
    rejectVmPromise(
      ctx,
      deferred,
      createVmBridgeError(
        "SandboxHostCallLimit",
        createHostCallLimitError(limits).message,
      ),
    );
    return deferred.handle;
  }

  state.hostCalls += 1;

  const preparedCall = prepareStellaCall({
    ctx,
    registry,
    nameHandle,
    argsHandle,
  });
  if (Result.isError(preparedCall)) {
    rejectVmPromise(ctx, deferred, preparedCall.error);
    return deferred.handle;
  }

  const work = runHostCall({
    ctx,
    deferred,
    state,
    clock,
    fn: preparedCall.value.fn,
    parsedArgs: preparedCall.value.parsedArgs,
  });
  state.pendingHostWork.add(work);

  return deferred.handle;
};

type PrepareStellaCallSuccess = {
  fn: SandboxFunction;
  name: string;
  parsedArgs: unknown;
};

type PrepareStellaCallResult = Result<PrepareStellaCallSuccess, VmBridgeError>;
type PrepareStellaCallProps = {
  ctx: QuickJSAsyncContext;
  registry: SandboxFunctionRegistry;
  nameHandle: QuickJSHandle;
  argsHandle: QuickJSHandle;
};

const prepareStellaCall = ({
  ctx,
  registry,
  nameHandle,
  argsHandle,
}: PrepareStellaCallProps): PrepareStellaCallResult =>
  Result.gen(function* () {
    const name = ctx.getString(nameHandle);
    const fn = yield* getSandboxFunction({ registry, name });
    const parsedArgs = yield* parseSandboxArgs({
      name,
      argsJson: ctx.getString(argsHandle),
    });

    return Result.ok({
      fn,
      name,
      parsedArgs,
    });
  });

type GetSandboxFunctionProps = {
  registry: SandboxFunctionRegistry;
  name: string;
};

const getSandboxFunction = ({
  registry,
  name,
}: GetSandboxFunctionProps): Result<SandboxFunction, VmBridgeError> => {
  if (!Object.hasOwn(registry, name)) {
    return Result.err(
      createVmBridgeError(
        "SandboxUnknownFunction",
        `Unknown read function: ${name}`,
      ),
    );
  }

  const fn = registry[name];
  if (!fn) {
    return Result.err(
      createVmBridgeError(
        "SandboxUnknownFunction",
        `Unknown read function: ${name}`,
      ),
    );
  }

  return Result.ok(fn);
};

type ParseSandboxArgsResult = Result<unknown, VmBridgeError>;
type ParseSandboxArgsProps = {
  name: string;
  argsJson: string;
};

const parseSandboxArgs = ({
  name,
  argsJson,
}: ParseSandboxArgsProps): ParseSandboxArgsResult =>
  Result.try({
    try: (): unknown => JSON.parse(argsJson),
    catch: (cause) =>
      createVmBridgeError(
        "SandboxInvalidArgs",
        `Failed to parse args for ${name}: ${errorMessageFromUnknown(cause)}`,
      ),
  });

type RunHostCallProps = {
  ctx: QuickJSAsyncContext;
  deferred: QuickJSDeferredPromise;
  state: HostBridgeState;
  clock: SandboxClock;
  fn: SandboxFunction;
  parsedArgs: unknown;
};

// oxlint-disable-next-line typescript/promise-function-async -- must synchronously build and return the workPromise reference registered in pendingHostWork
const runHostCall = ({
  ctx,
  deferred,
  state,
  clock,
  fn,
  parsedArgs,
}: RunHostCallProps): Promise<void> => {
  const workPromise = (async () => {
    const outcome = await Result.tryPromise({
      try: async () => {
        const hostResult = await Result.tryPromise({
          try: async () =>
            await fn.execute({
              input: parsedArgs,
              signal: state.abortController.signal,
            }),
          catch: (cause) =>
            createVmBridgeError(
              "SandboxHostError",
              errorMessageFromUnknown(cause),
            ),
        });

        if (Result.isError(hostResult)) {
          settleDeferredWithBridgeError({
            ctx,
            deferred,
            clock,
            error: hostResult.error,
            state,
          });
          return;
        }

        const serialised = serializeHostFunctionValue(hostResult.value);
        if (Result.isError(serialised)) {
          settleDeferredWithBridgeError({
            ctx,
            deferred,
            clock,
            error: createVmBridgeError(
              "SandboxHostError",
              serialised.error.message,
            ),
            state,
          });
          return;
        }

        if (shouldIgnoreHostCompletion({ ctx, clock, state })) {
          return;
        }

        if (serialised.value === undefined) {
          deferred.resolve(ctx.undefined);
          return;
        }

        using result = ctx.newString(serialised.value);
        deferred.resolve(result);
      },
      catch: (error: unknown) =>
        createVmBridgeError("SandboxHostError", errorMessageFromUnknown(error)),
    });

    if (Result.isError(outcome)) {
      settleDeferredWithBridgeError({
        ctx,
        deferred,
        clock,
        error: outcome.error,
        state,
      });
    }
  })().finally(() => {
    state.pendingHostWork.delete(workPromise);
    sandboxHostWorkInFlight.delete(workPromise);
  });

  sandboxHostWorkInFlight.add(workPromise);
  return workPromise;
};

type RunScriptInContextResult = Result<unknown, SandboxError>;
type RunScriptInContextProps = {
  ctx: QuickJSAsyncContext;
  scope: Scope;
  state: HostBridgeState;
  script: string;
  limits: SandboxLimits;
  clock: SandboxClock;
  nameGuide: SandboxNameGuide | undefined;
};

const runScriptInContext = async ({
  ctx,
  scope,
  state,
  script,
  limits,
  clock,
  nameGuide,
}: RunScriptInContextProps): Promise<RunScriptInContextResult> => {
  const evalResult = ctx.evalCode(script, "sandbox.js");
  if (evalResult.error) {
    const errHandle = scope.manage(evalResult.error);
    const dumpedError = dumpVmError(ctx, errHandle);
    return Result.err(
      classifyVmError(dumpedError, {
        limits,
        clock,
        hostCallLimitTripped: state.hostCallLimitTripped,
        nameGuide,
      }),
    );
  }

  const promiseHandle = scope.manage(evalResult.value);
  const settled = await driveVmUntilSettled({
    ctx,
    scope,
    state,
    promiseHandle,
    limits,
    clock,
    nameGuide,
  });
  if (Result.isError(settled)) {
    return settled;
  }

  if (settled.value.kind === "error") {
    const errHandle = scope.manage(settled.value.handle);
    return Result.err(
      classifyVmError(dumpVmError(ctx, errHandle), {
        limits,
        clock,
        hostCallLimitTripped: state.hostCallLimitTripped,
        nameGuide,
      }),
    );
  }

  const valueHandle = scope.manage(settled.value.handle);
  return marshalReturnValue(ctx, valueHandle, limits);
};

type PromiseSettlement =
  | { kind: "value"; handle: QuickJSHandle }
  | { kind: "error"; handle: QuickJSHandle };

type DriveVmUntilSettledResult = Result<PromiseSettlement, SandboxError>;
type DriveVmUntilSettledProps = {
  ctx: QuickJSAsyncContext;
  scope: Scope;
  state: HostBridgeState;
  promiseHandle: QuickJSHandle;
  limits: SandboxLimits;
  clock: SandboxClock;
  nameGuide: SandboxNameGuide | undefined;
};

const driveVmUntilSettled = async ({
  ctx,
  scope,
  state,
  promiseHandle,
  limits,
  clock,
  nameGuide,
}: DriveVmUntilSettledProps): Promise<DriveVmUntilSettledResult> => {
  let idlePasses = 0;

  while (true) {
    const drained = ctx.runtime.executePendingJobs();
    if (drained.error) {
      const errHandle = scope.manage(drained.error);
      const dumpedError = dumpVmError(ctx, errHandle);
      return Result.err(
        classifyVmError(dumpedError, {
          limits,
          clock,
          hostCallLimitTripped: state.hostCallLimitTripped,
          nameGuide,
        }),
      );
    }

    const promiseState = ctx.getPromiseState(promiseHandle);
    if (promiseState.type === "fulfilled") {
      return Result.ok({
        kind: "value",
        handle: scope.manage(promiseState.value),
      });
    }
    if (promiseState.type === "rejected") {
      return Result.ok({
        kind: "error",
        handle: scope.manage(promiseState.error),
      });
    }

    if (sandboxLimitExceeded(clock) !== undefined) {
      return Result.err(
        classifyVmError(undefined, {
          limits,
          clock,
          hostCallLimitTripped: state.hostCallLimitTripped,
        }),
      );
    }

    if (state.pendingHostWork.size > 0) {
      idlePasses = 0;
      const waitResult = await waitForHostProgress({
        pendingHostWork: state.pendingHostWork,
        clock,
      });
      if (waitResult === "timeout") {
        return Result.err(createTimeoutError(limits, "total"));
      }
      continue;
    }

    if (drained.value > 0) {
      idlePasses = 0;
    } else {
      idlePasses += 1;
      if (idlePasses >= VM_IDLE_PASSES_BEFORE_STALL) {
        return Result.err(createStalledError());
      }
    }

    await (drained.value > 0 ? Promise.resolve() : Bun.sleep(0));
  }
};

type HostProgress = "progress" | "timeout";
type WaitForHostProgressProps = {
  pendingHostWork: Set<Promise<void>>;
  clock: SandboxClock;
};

/**
 * Park until an in-flight host call settles, or the total ceiling passes. This
 * interval is the whole of what the script deadline excludes, and suspending
 * it here is what makes that exclusion honest: guest code only runs while the
 * loop drives the VM, never while the loop is parked, so the tool's own time is
 * the only thing taken off the script's clock. The tool bounds its duration and
 * `maxHostCalls` bounds how many may run, so only the total ceiling bounds the
 * wait.
 */
const waitForHostProgress = async ({
  pendingHostWork,
  clock,
}: WaitForHostProgressProps): Promise<HostProgress> => {
  suspendScriptBudget(clock);
  try {
    const remainingMs =
      clock.totalDeadlineMs - Temporal.Now.instant().epochMilliseconds;
    if (remainingMs <= 0) {
      return "timeout";
    }

    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timeoutId = setTimeout(() => {
        resolve("timeout");
      }, remainingMs);
    });
    const progressPromise = Promise.race(Array.from(pendingHostWork)).then(
      () => "progress" as const,
    );

    const result = await Promise.race([progressPromise, timeoutPromise]);
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
    }

    return result;
  } finally {
    resumeScriptBudget(clock);
  }
};

type VmErrorContext = {
  limits: SandboxLimits;
  clock: SandboxClock;
  hostCallLimitTripped: boolean;
  nameGuide?: SandboxNameGuide | undefined;
};

const classifyVmError = (
  err: DumpedError | undefined,
  { limits, clock, hostCallLimitTripped, nameGuide }: VmErrorContext,
): SandboxError => {
  const message = err?.message ?? "Unknown sandbox error";
  if (hostCallLimitTripped) {
    return createHostCallLimitError(limits);
  }
  const exceeded = sandboxLimitExceeded(clock);
  if (exceeded !== undefined) {
    return createTimeoutError(limits, exceeded);
  }
  const explained = explainVmError(err, nameGuide);
  if (explained !== undefined) {
    return explained;
  }
  if (/out of memory|memory/iu.test(message)) {
    return createMemoryError(message);
  }

  return createRuntimeError(message);
};
