// parser-output-unchanged: failure grades and fingerprint dimensions preserve admitted work, error payloads and parser results.
import { panic, Result, TaggedError, UnhandledException } from "better-result";

import {
  declareFailureClass,
  declareFingerprintFields,
  type FailureReason,
} from "@stll/errors";
import { Temporal } from "@stll/time";

import { LIMITS } from "@/api/lib/limits";
import { createMemoryPressureGate } from "@/api/lib/memory-pressure";
import { logger } from "@/api/lib/observability/logger";
import { readProcessMemoryLimit } from "@/api/lib/observability/process-memory-limit";

import {
  readAdmissionRssBytes,
  registerWorkAdmissionTestReset,
} from "./work-admission-test-state";
import { createWorkBudget, type WorkBudget } from "./work-budget";
import { WORK_POOL_LIMITS, type WorkPool } from "./work-pools";

const ADMITTED = Symbol("work-admission");
type WorkHold = { status: "held" | "settled" };

const WORK_REFUSAL_REASON = {
  busy: "work_capacity_unavailable",
  memory: "work_capacity_unavailable",
  aborted: "work_cancelled",
} as const satisfies Record<WorkRefusal["reason"], FailureReason>;

export class WorkRefusal extends TaggedError("WorkRefusal")<{
  message: string;
  reason: "busy" | "memory" | "aborted";
  retryAfterMs: number;
}> {
  static {
    declareFailureClass(this, ({ reason }) => WORK_REFUSAL_REASON[reason]);
    declareFingerprintFields(this, ["reason"]);
  }
}

export class WorkDeadlineError extends TaggedError("WorkDeadlineError")<{
  message: string;
}> {}

export type WorkAdmission = {
  readonly pool: WorkPool;
  readonly kind: string;
  readonly signal: AbortSignal;
  readonly [ADMITTED]: WorkHold;
};

type PoolState = {
  budget: WorkBudget;
  refusedBusy: number;
  refusedMemory: number;
  deadlineCancelled: number;
};

type CreateWorkAdmissionOptions = {
  readRssBytes?: (() => number) | undefined;
};

type GeneratorResult =
  | Generator<unknown, unknown, unknown>
  | AsyncGenerator<unknown, unknown, unknown>;

/** Work settles inside `run`: a generator returned from it would run after the slot is released. */
export type AdmittedWork<T> = (
  admission: WorkAdmission,
) => Promise<T extends GeneratorResult ? never : T>;

const createPoolStateFor = (
  pool: WorkPool,
  processMemoryBytes: number,
  readRssBytes: () => number,
): PoolState => {
  const limits = WORK_POOL_LIMITS[pool];
  const memoryGate = createMemoryPressureGate({
    holdMs: 0,
    now: () => Temporal.Now.instant().epochMilliseconds,
    readRssBytes,
    rssHighBytes: Math.floor(processMemoryBytes * limits.memoryCloseAt),
  });
  return {
    budget: createWorkBudget({
      slots: limits.slots,
      bytes: limits.bytes,
      maxWaiters: limits.maxWaiters,
      maxWaitMs: limits.maxWaitMs,
      memoryOpen: () => memoryGate.read().cause === null,
    }),
    refusedBusy: 0,
    refusedMemory: 0,
    deadlineCancelled: 0,
  };
};

const recordWorkRefusal = ({
  state,
  pool,
  kind,
  reason,
  startedAt,
  retryAfterMs,
  bytes,
}: {
  state: PoolState;
  pool: WorkPool;
  kind: string;
  reason: WorkRefusal["reason"];
  startedAt: number;
  retryAfterMs: number;
  bytes: number;
}) => {
  if (reason === "memory") {
    state.refusedMemory += 1;
  } else if (reason === "busy") {
    state.refusedBusy += 1;
  }
  logger.warn("work.refused", {
    pool,
    kind,
    reason,
    waitedMs: Math.max(0, Temporal.Now.instant().epochMilliseconds - startedAt),
    retryAfterMs,
    bytes,
  });
  return Result.err(
    new WorkRefusal({
      message: "Work capacity is unavailable",
      reason,
      retryAfterMs,
    }),
  );
};

const createChildWorkerTracker = () => {
  const budget = createWorkBudget({
    slots: 6,
    bytes: LIMITS.childWorkerRssBudgetBytes,
    maxWaiters: 32,
    maxWaitMs: LIMITS.workPoolDocxLightMaxWaitMs,
    memoryOpen: () => true,
  });
  const idleEvictors = new Set<() => boolean>();

  const evictIdleFor = (neededBytes: number): void => {
    if (
      budget.stats().bytesInFlight + neededBytes <=
      LIMITS.childWorkerRssBudgetBytes
    ) {
      return;
    }
    for (const evict of idleEvictors) {
      if (
        evict() &&
        budget.stats().bytesInFlight + neededBytes <=
          LIMITS.childWorkerRssBudgetBytes
      ) {
        return;
      }
    }
  };

  const acquireRss = async ({
    bytes,
    maxWaitMs,
    signal,
  }: {
    bytes: number;
    maxWaitMs: number;
    signal?: AbortSignal | undefined;
  }): Promise<Result<() => void, WorkRefusal>> => {
    evictIdleFor(bytes);
    const acquired = await budget.acquire({
      bytes,
      maxWaitMs,
      ...(signal === undefined ? {} : { signal }),
    });
    if (acquired.type === "refused") {
      return Result.err(
        new WorkRefusal({
          message: "Work capacity is unavailable",
          reason: acquired.reason,
          retryAfterMs: acquired.retryAfterMs,
        }),
      );
    }
    return Result.ok(acquired.release);
  };

  return {
    budget,
    evictIdleFor,
    acquireRss,
    registerIdleEvictor: (evict: () => boolean): (() => void) => {
      idleEvictors.add(evict);
      return () => {
        idleEvictors.delete(evict);
      };
    },
    stats: () => budget.stats(),
  };
};

export const createWorkAdmission = ({
  readRssBytes = readAdmissionRssBytes,
}: CreateWorkAdmissionOptions = {}) => {
  const memoryLimit = readProcessMemoryLimit();
  const processMemoryBytes =
    memoryLimit.type === "limited"
      ? memoryLimit.bytes
      : LIMITS.fileDerivativeDeferRssFallbackBytes;
  const states = {
    "heavy-sidecar": createPoolStateFor(
      "heavy-sidecar",
      processMemoryBytes,
      readRssBytes,
    ),
    "file-scan": createPoolStateFor(
      "file-scan",
      processMemoryBytes,
      readRssBytes,
    ),
    "pdf-render": createPoolStateFor(
      "pdf-render",
      processMemoryBytes,
      readRssBytes,
    ),
    "document-mask": createPoolStateFor(
      "document-mask",
      processMemoryBytes,
      readRssBytes,
    ),
    "chat-script": createPoolStateFor(
      "chat-script",
      processMemoryBytes,
      readRssBytes,
    ),
    "docx-light": createPoolStateFor(
      "docx-light",
      processMemoryBytes,
      readRssBytes,
    ),
    "docx-heavy": createPoolStateFor(
      "docx-heavy",
      processMemoryBytes,
      readRssBytes,
    ),
  } as const satisfies Record<WorkPool, PoolState>;

  const childWorkers = createChildWorkerTracker();

  type AcquireOptions = {
    pool: WorkPool;
    kind: string;
    bytes?: number | undefined;
    deadlineMs?: number | undefined;
    /** Shortens the pool's own wait for this work; never lengthens it. */
    maxWaitMs?: number | undefined;
    signal?: AbortSignal | undefined;
  };

  const acquire = async ({
    pool,
    kind,
    bytes = 0,
    deadlineMs,
    maxWaitMs,
    signal,
  }: AcquireOptions) => {
    const state = states[pool];
    const startedAt = Temporal.Now.instant().epochMilliseconds;
    const acquired = await state.budget.acquire({
      bytes,
      maxWaitMs,
      ...(signal === undefined ? {} : { signal }),
    });
    switch (acquired.type) {
      case "refused":
        return recordWorkRefusal({
          state,
          pool,
          kind,
          reason: acquired.reason,
          startedAt,
          retryAfterMs: acquired.retryAfterMs,
          bytes,
        });
      case "admitted": {
        const childRssBytes = WORK_POOL_LIMITS[pool].childRssBytes;
        let releaseChildBudget: (() => void) | undefined;
        if (childRssBytes > 0) {
          const remainingWaitMs =
            maxWaitMs === undefined
              ? WORK_POOL_LIMITS[pool].maxWaitMs
              : Math.min(maxWaitMs, WORK_POOL_LIMITS[pool].maxWaitMs);
          childWorkers.evictIdleFor(childRssBytes);
          const childAcquired = await childWorkers.budget.acquire({
            bytes: childRssBytes,
            maxWaitMs: remainingWaitMs,
            ...(signal === undefined ? {} : { signal }),
          });
          if (childAcquired.type === "refused") {
            acquired.release();
            return recordWorkRefusal({
              state,
              pool,
              kind,
              reason: childAcquired.reason,
              startedAt,
              retryAfterMs: childAcquired.retryAfterMs,
              bytes: childRssBytes,
            });
          }
          releaseChildBudget = childAcquired.release;
        }
        const deadline = Math.min(
          deadlineMs ?? WORK_POOL_LIMITS[pool].deadlineMs,
          WORK_POOL_LIMITS[pool].deadlineMs,
        );
        const deadlineController = new AbortController();
        const parent = signal ?? new AbortController().signal;
        const combined = AbortSignal.any([parent, deadlineController.signal]);
        const hold: WorkHold = { status: "held" };
        let settled = false;
        const settle = () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          hold.status = "settled";
          releaseChildBudget?.();
          acquired.release();
        };
        const timer = setTimeout(() => {
          state.deadlineCancelled += 1;
          deadlineController.abort(
            new WorkDeadlineError({ message: "Work deadline expired" }),
          );
        }, deadline);
        return Result.ok({
          admission: { pool, kind, signal: combined, [ADMITTED]: hold },
          settle,
        });
      }
      default:
        acquired satisfies never;
        return panic("Unhandled work budget result");
    }
  };

  const admit = async <T>({
    run,
    ...options
  }: AcquireOptions & { run: AdmittedWork<T> }): Promise<
    Result<T, WorkRefusal | UnhandledException>
  > => {
    const acquired = await acquire(options);
    if (Result.isError(acquired)) {
      return acquired;
    }
    const ran = await Result.tryPromise({
      try: async () => await run(acquired.value.admission),
      catch: (cause) => new UnhandledException({ cause }),
    });
    acquired.value.settle();
    return ran;
  };

  const poolMetrics = (pool: WorkPool) => {
    const state = states[pool];
    return {
      ...state.budget.stats(),
      refusedBusy: state.refusedBusy,
      refusedMemory: state.refusedMemory,
      deadlineCancelled: state.deadlineCancelled,
    };
  };

  return {
    admit,
    acquireChildRss: childWorkers.acquireRss,
    registerIdleChildEvictor: childWorkers.registerIdleEvictor,
    childWorkerStats: childWorkers.stats,
    stats: () =>
      ({
        "heavy-sidecar": poolMetrics("heavy-sidecar"),
        "file-scan": poolMetrics("file-scan"),
        "pdf-render": poolMetrics("pdf-render"),
        "document-mask": poolMetrics("document-mask"),
        "chat-script": poolMetrics("chat-script"),
        "docx-light": poolMetrics("docx-light"),
        "docx-heavy": poolMetrics("docx-heavy"),
      }) as const satisfies Record<WorkPool, ReturnType<typeof poolMetrics>>,
  };
};

let processAdmission: ReturnType<typeof createWorkAdmission> | undefined;
const getWorkAdmission = () => {
  processAdmission ??= createWorkAdmission();
  return processAdmission;
};

export const admitWork: ReturnType<
  typeof createWorkAdmission
>["admit"] = async (options) => await getWorkAdmission().admit(options);
export const acquireChildWorkerRss: ReturnType<
  typeof createWorkAdmission
>["acquireChildRss"] = async (options) =>
  await getWorkAdmission().acquireChildRss(options);
export const registerIdleChildEvictor = (evict: () => boolean): (() => void) =>
  getWorkAdmission().registerIdleChildEvictor(evict);
export const readChildWorkerBudgetMetrics = () =>
  getWorkAdmission().childWorkerStats();
export const readWorkPoolMetrics = () => getWorkAdmission().stats();

export const resetWorkAdmissionForTesting = (
  options?: Parameters<typeof createWorkAdmission>[0],
): void => {
  const activePools =
    processAdmission === undefined
      ? []
      : Object.values(processAdmission.stats()).filter(
          ({ inFlight, queued }) => inFlight !== 0 || queued !== 0,
        );
  if (activePools.length > 0) {
    panic("Cannot reset work admission while work is active");
  }
  processAdmission =
    options === undefined ? undefined : createWorkAdmission(options);
};
registerWorkAdmissionTestReset(() => {
  resetWorkAdmissionForTesting();
});

export const assertWorkAdmission = (admission: WorkAdmission): void => {
  if (admission[ADMITTED].status === "settled") {
    panic("Work admission proof outlived its run");
  }
};
