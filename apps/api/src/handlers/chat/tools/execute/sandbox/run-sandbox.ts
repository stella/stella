import { panic, Result } from "better-result";

import { sleep as ownerSleep } from "@stll/concurrency/sleep";
import { Temporal } from "@stll/time";

import { DEFAULT_SANDBOX_LIMITS } from "@/api/handlers/chat/tools/execute/sandbox/limits";
import type { SandboxLimits } from "@/api/handlers/chat/tools/execute/sandbox/limits";
import {
  buildHostBridgePrelude,
  buildNameGuidePrelude,
} from "@/api/handlers/chat/tools/execute/sandbox/run-sandbox-prelude";
import {
  countHostWork,
  forgetHostWork,
  runScriptProcess,
  type SandboxFunctionRegistry,
  type SandboxNameGuide,
  trackHostWork,
} from "@/api/handlers/chat/tools/execute/sandbox/script-process";
import { transpileSandboxSource } from "@/api/handlers/chat/tools/execute/sandbox/transpile";
import { SandboxError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { admitWork, readWorkPoolMetrics } from "@/api/lib/load/work-admission";
import { createWorkBudget, type WorkBudget } from "@/api/lib/load/work-budget";
import { logger } from "@/api/lib/observability/logger";

const SCRIPT_POOL = "chat-script";

export type RunSandboxInput = {
  concurrencyKey: string;
  source: string;
  registry: SandboxFunctionRegistry;
  limits?: Partial<SandboxLimits>;
  nameGuide?: SandboxNameGuide | undefined;
  /** Aborting ends the run, or its wait for a slot, at once. */
  signal?: AbortSignal | undefined;
};

type RunSandboxSuccess = {
  value: unknown;
  hostCalls: number;
  durationMs: number;
  logs: readonly string[];
};

export type RunSandboxResult = Result<RunSandboxSuccess, SandboxError>;

/**
 * One script at a time per key. It stands before the process's pool, so of
 * one user's parallel scripts only one ever waits there, and none of them
 * keeps another user from being next.
 */
const budgetByKey = new Map<string, WorkBudget>();

const forgetIdleBudget = (concurrencyKey: string): void => {
  const stats = budgetByKey.get(concurrencyKey)?.stats();
  if (stats?.inFlight === 0 && stats.queued === 0) {
    budgetByKey.delete(concurrencyKey);
  }
};

/** Keys whose run holds its own slot and waits for one of the process's. */
const keysQueuedInPool = new Set<string>();

const isQueued = (concurrencyKey: string): boolean =>
  keysQueuedInPool.has(concurrencyKey) ||
  (budgetByKey.get(concurrencyKey)?.stats().queued ?? 0) > 0;

// Test-only observers of queue changes; see `whenSandboxAdmissionQueued`.
const queueListeners = new Set<() => void>();
const notifyQueueListeners = (): void => {
  for (const listener of queueListeners) {
    listener();
  }
};

type SandboxAdmissionSnapshot = {
  activeSandboxCount: number;
  queuedWaiters: number;
  hostWorkInFlight: number;
};

const snapshotSandboxAdmission = (): SandboxAdmissionSnapshot => ({
  // Each count of a held slot must reach zero, and a user nobody serves any
  // more must be forgotten.
  activeSandboxCount: Math.max(
    readWorkPoolMetrics()[SCRIPT_POOL].inFlight,
    budgetByKey.size,
  ),
  queuedWaiters:
    readWorkPoolMetrics()[SCRIPT_POOL].queued +
    [...budgetByKey.values()].reduce(
      (sum, budget) => sum + budget.stats().queued,
      0,
    ),
  hostWorkInFlight: countHostWork(),
});

/**
 * Default budget for {@link awaitSandboxAdmissionIdle}. Generously above the
 * host-work tail a test legitimately leaves behind (every sandbox test settles
 * the host calls it starts) yet below the sandbox test suite's 15s per-test
 * ceiling, so a genuinely stranded host promise fails the drain fast with a
 * diagnostic instead of silently 15s-timing-out every subsequent test.
 */
const SANDBOX_ADMISSION_IDLE_TIMEOUT_MS = 10_000;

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

/**
 * Test-only: resolves once a run for `concurrencyKey` waits for a slot, its
 * user's or the process's. Concurrency tests use it to observe "this run is
 * QUEUED" as the state transition itself, instead of sleeping or polling the
 * counters.
 */
export const whenSandboxAdmissionQueued = async (
  concurrencyKey: string,
): Promise<void> => {
  if (isQueued(concurrencyKey)) {
    return;
  }
  const reached = Promise.withResolvers<undefined>();
  const listener = () => {
    if (isQueued(concurrencyKey)) {
      reached.resolve(undefined);
    }
  };
  queueListeners.add(listener);
  try {
    await reached.promise;
  } finally {
    queueListeners.delete(listener);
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
  trackHostWork(
    new Promise<void>(() => {
      // never settles; models a stranded host call
    }),
  );
};

/**
 * Test-only drain hook: resolves once no run is active or queued and no
 * orphaned host work is still settling in the background. It only READS the
 * admission counters and awaits already-scheduled work, so it cannot mask a
 * real admission-accounting bug. Every sandbox test file registers it in
 * `afterEach` (see `registerSandboxTestHygiene`) so one test's background host
 * work cannot leak into the timing of the next.
 *
 * The wait is bounded: a host promise that never settles holds no slot, but it
 * lingers in the in-flight set. On timeout the stranded host work is evicted
 * (safe once we have waited past every legitimate tail) so the poison does not
 * cascade, and the thrown diagnostic names the live counters. Admission counts
 * are never cleared: if they are the stuck dimension, that is a genuine
 * accounting bug and it should keep surfacing.
 */
export const awaitSandboxAdmissionIdle = async ({
  timeoutMs = SANDBOX_ADMISSION_IDLE_TIMEOUT_MS,
}: AwaitSandboxAdmissionIdleOptions = {}): Promise<void> => {
  const deadline = Temporal.Now.instant().epochMilliseconds + timeoutMs;

  while (true) {
    const snapshot = snapshotSandboxAdmission();
    if (Object.values(snapshot).every((count) => count === 0)) {
      return;
    }
    const remainingMs = deadline - Temporal.Now.instant().epochMilliseconds;
    if (remainingMs <= 0) {
      forgetHostWork();
      throw new SandboxAdmissionNotIdleError(snapshot, timeoutMs);
    }
    await ownerSleep(Math.min(remainingMs, 1));
  }
};

const busyError = () =>
  new SandboxError({
    reason: "busy",
    message:
      "Too many scripts are running right now, so this one did not start. Run it again in a moment, or use the direct tools.",
  });

const cancelledError = () =>
  new SandboxError({ reason: "cancelled", message: "The script was stopped." });

type AdmitScriptOptions<T> = {
  concurrencyKey: string;
  signal: AbortSignal | undefined;
  maxQueueWaitMs: number;
  run: (signal: AbortSignal) => Promise<Result<T, SandboxError>>;
};

/**
 * Runs `run` in the key's slot and then one of the process's. One deadline
 * covers the wait for both and ends when `run` starts.
 */
const admitScript = async <T>({
  concurrencyKey,
  signal,
  maxQueueWaitMs,
  run,
}: AdmitScriptOptions<T>): Promise<Result<T, SandboxError>> => {
  const queueDeadline = new AbortController();
  const queueTimer = setTimeout(() => queueDeadline.abort(), maxQueueWaitMs);
  const waitSignal =
    signal === undefined
      ? queueDeadline.signal
      : AbortSignal.any([signal, queueDeadline.signal]);
  const refusal = (reason: string) =>
    reason === "aborted" && !queueDeadline.signal.aborted
      ? cancelledError()
      : busyError();
  let budget = budgetByKey.get(concurrencyKey);
  if (budget === undefined) {
    budget = createWorkBudget({
      slots: 1,
      bytes: 0,
      maxWaiters: LIMITS.chatScriptMaxWaitersPerUser,
      maxWaitMs: LIMITS.workPoolChatScriptMaxWaitMs,
    });
    budgetByKey.set(concurrencyKey, budget);
  }
  const waiting = budget.acquire({ signal: waitSignal });
  notifyQueueListeners();
  const acquired = await waiting;
  if (acquired.type === "refused") {
    clearTimeout(queueTimer);
    forgetIdleBudget(concurrencyKey);
    return Result.err(refusal(acquired.reason));
  }

  const queuedBefore = readWorkPoolMetrics()[SCRIPT_POOL].queued;
  const admitting = admitWork({
    pool: SCRIPT_POOL,
    kind: "script",
    signal: waitSignal,
    run: async (admission) => {
      clearTimeout(queueTimer);
      keysQueuedInPool.delete(concurrencyKey);
      return { ran: await run(admission.signal) };
    },
  });
  if (readWorkPoolMetrics()[SCRIPT_POOL].queued > queuedBefore) {
    keysQueuedInPool.add(concurrencyKey);
    notifyQueueListeners();
  }
  const admitted = await admitting;
  clearTimeout(queueTimer);
  keysQueuedInPool.delete(concurrencyKey);
  acquired.release();
  forgetIdleBudget(concurrencyKey);

  if (Result.isOk(admitted)) {
    return admitted.value.ran;
  }
  if (admitted.error._tag === "UnhandledException") {
    return panic("A script run threw", admitted.error);
  }
  return Result.err(refusal(admitted.error.reason));
};

export const runSandbox = async ({
  concurrencyKey,
  source,
  registry,
  limits: partialLimits,
  nameGuide,
  signal,
}: RunSandboxInput): Promise<RunSandboxResult> => {
  const limits: SandboxLimits = {
    ...DEFAULT_SANDBOX_LIMITS,
    ...partialLimits,
  };
  const askedAt = performance.now();
  let admittedAt: number | null = null;
  let startMs = 0;
  let hostCalls = 0;

  const result = await admitScript({
    concurrencyKey,
    signal,
    maxQueueWaitMs: limits.maxQueueWaitMs,
    run: async (runSignal) => {
      const startedAt = performance.now();
      admittedAt = startedAt;
      const transpiled = transpileSandboxSource(source);
      if (Result.isError(transpiled)) {
        return Result.err(transpiled.error);
      }
      const ran = await runScriptProcess({
        script: [
          buildHostBridgePrelude(),
          nameGuide === undefined ? "" : buildNameGuidePrelude(nameGuide.names),
          transpiled.value,
        ].join("\n"),
        registry,
        limits,
        nameGuide,
        signal: runSignal,
      });
      return ran.map((success) => {
        startMs = success.startMs;
        hostCalls = success.hostCalls;
        return {
          value: success.value,
          hostCalls: success.hostCalls,
          durationMs: performance.now() - startedAt,
          logs: success.logs,
        };
      });
    },
  });

  // Numbers only: how long scripts wait and how often they are refused says
  // whether the slots still fit.
  const endedAt = performance.now();
  const outcome = result.match({ ok: () => "ok", err: ({ reason }) => reason });
  logger.info("chat.script_run", {
    outcome,
    waitedMs: Math.round((admittedAt ?? endedAt) - askedAt),
    startMs: Math.round(startMs),
    durationMs: Math.round(endedAt - (admittedAt ?? endedAt)),
    hostCalls,
  });
  return result;
};
