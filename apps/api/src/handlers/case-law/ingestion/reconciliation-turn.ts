import { sleep } from "@stll/concurrency/sleep";
import { Temporal } from "@stll/time";

import { detached } from "@/api/lib/analytics/capture";
import type { SafeId } from "@/api/lib/branded-types";
import {
  SOURCE_LEASE_RENEWAL_TIMEOUT_MS,
  type WaitForSourceLeaseTimer,
} from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";

const PROGRESS_INTERVAL_MS = 60_000;
const TURN_TIMER_FAILURE = failureSink({
  event: "case_law.reconciliation.turn_timer_failed",
  expected: [],
});

type ReconciliationPhase =
  | "admission"
  | "planning"
  | "acquiring-lease"
  | "lease-renewal"
  | "listing"
  | "applying"
  | "reservation"
  | "building"
  | "decision-write"
  | "marking"
  | "settling";

export type ReconciliationTurnStop = {
  type: "turn-deadline" | "phase-wedge";
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
  phase: ReconciliationPhase;
  slice: string | null;
  unit: string | null;
};

type TurnCounts = {
  listed: number;
  keyable: number;
  heldBefore: number;
  built: number;
  written: number;
  deferred: number;
};

export type ReconciliationTurn = {
  signal: AbortSignal;
  workEndsAtMs: number;
  deadlineAtMs: number;
  databaseWindowMs: number;
  assertTime: () => void;
  select: (unit: {
    type: string;
    slice: string | null;
    walkReason: string | null;
    recordBudget: number | null;
  }) => void;
  activeSlice: (slice: string) => void;
  trackCancelledWork: (completion: Promise<void>) => void;
  enter: (phase: ReconciliationPhase, progressWindowMs: number) => void;
  progress: (unit?: "page" | "item") => void;
  counts: (summary: TurnCounts) => void;
};

const loggedTurnCounts = (counts: TurnCounts | undefined) => ({
  listed: counts?.listed ?? 0,
  held: counts?.heldBefore ?? 0,
  missing: counts === undefined ? 0 : counts.keyable - counts.heldBefore,
  built: counts?.built ?? 0,
  written: counts?.written ?? 0,
  deferred: counts?.deferred ?? 0,
});

type TurnOutcome = { type: string; cause?: { type: string } };

type TurnStopHandler = (
  cause: ReconciliationTurnStop,
  signal: AbortSignal,
) => Promise<void>;
type AbandonedTurnHandler = (completion: Promise<void>) => void;

const waitForTurnCancellationGrace = async ({
  running,
  cause,
  graceSignal,
  cancelledWork,
  waitForTimer,
  onStop,
  onAbandoned,
}: {
  running: Promise<TurnOutcome>;
  cause: ReconciliationTurnStop;
  graceSignal: AbortSignal;
  cancelledWork: ReadonlySet<Promise<void>>;
  waitForTimer: WaitForSourceLeaseTimer;
  onStop: TurnStopHandler | undefined;
  onAbandoned: AbandonedTurnHandler | undefined;
}): Promise<void> => {
  const completion = Promise.allSettled([running])
    .then(() => undefined)
    .then(async () => {
      if (!graceSignal.aborted) {
        await onStop?.(cause, graceSignal);
      }
      await Promise.all(cancelledWork);
      return undefined;
    });
  const abandoned = await Promise.race([
    completion.then(() => false),
    waitForTimer(SOURCE_LEASE_RENEWAL_TIMEOUT_MS, graceSignal).then(() => true),
  ]);
  if (abandoned) {
    onAbandoned?.(completion);
  }
};

const reconciliationTurnResult = async <T>(
  running: Promise<T>,
  cancellation: Promise<ReconciliationTurnStop>,
) =>
  await Promise.race([
    running.then((value) => ({ type: "finished" as const, value })),
    cancellation.then((cause) => ({
      type: "cancelled" as const,
      cause,
    })),
  ]);

const logTurnStop = (
  phase: ReconciliationPhase,
  fields: NonNullable<Parameters<typeof logger.warn>[1]> & {
    reason: ReconciliationTurnStop["type"];
  },
) => {
  if (phase === "admission") {
    // Still waiting to be admitted (a held load brake, a spent budget):
    // nothing was leased, listed or written. The admitter says why.
    logger.info("case_law.reconciliation.turn_held_at_admission", fields);
    return;
  }
  logger.warn(
    fields.reason === "phase-wedge"
      ? "case_law.reconciliation.turn_wedged"
      : "case_law.reconciliation.turn_expired",
    fields,
  );
};

type BoundedTurnOptions<T> = {
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
  /**
   * The time since this source's previous turn began: one rotation of the
   * runner's loop. Work held behind a staged walk waits whole rotations, so
   * the turn log carries it to be watched.
   */
  sinceLastTurnMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  workWindowMs: number;
  settlementWindowMs: number;
  databaseWindowMs: number;
  planningWindowMs: number;
  waitForTimer?: WaitForSourceLeaseTimer | undefined;
  work: (turn: ReconciliationTurn) => Promise<T>;
  onAbandoned?: AbandonedTurnHandler | undefined;
  onStop?: TurnStopHandler | undefined;
};

/**
 * The deadline never moves with progress. The watchdog does, and follows the
 * phase rather than the lease heartbeat, which can run while work is wedged.
 */
export const runBoundedReconciliationTurn = async <T extends TurnOutcome>({
  adapterKey,
  sourceId,
  sinceLastTurnMs,
  nowMs = () => Temporal.Now.instant().epochMilliseconds,
  workWindowMs,
  settlementWindowMs,
  databaseWindowMs,
  planningWindowMs,
  waitForTimer = async (ms, signal) => {
    await sleep(ms, { signal });
  },
  work,
  onAbandoned,
  onStop,
}: BoundedTurnOptions<T>): Promise<
  T | { type: "aborted"; cause: ReconciliationTurnStop }
> => {
  const startedAtMs = nowMs();
  const cancelled = new AbortController();
  const finished = new AbortController();
  const grace = new AbortController();
  let phase: ReconciliationPhase = "planning";
  let slice: string | null = null;
  let unitType: string | null = null;
  let walkReason: string | null = null;
  let recordBudget: number | null = null;
  let lastProgressAtMs = startedAtMs;
  let pages = 0;
  let items = 0;
  let counts: TurnCounts | undefined;
  let watchdog: AbortController | undefined;
  let outcome = "failed";
  let stopCause: ReconciliationTurnStop | undefined;
  let stopKind: string | undefined;
  const workEndsAtMs = startedAtMs + workWindowMs;
  const deadlineAtMs = workEndsAtMs + settlementWindowMs;
  const cancellation = Promise.withResolvers<ReconciliationTurnStop>();
  const cancelledWork = new Set<Promise<void>>();
  const source = { adapterKey, sourceId };
  const fields = () => ({
    ...source,
    phase,
    slice,
    unit: unitType,
    walkReason,
    pages,
    items,
    recordBudget,
    ...loggedTurnCounts(counts),
    durationMs: nowMs() - startedAtMs,
    sinceProgressMs: nowMs() - lastProgressAtMs,
    sinceLastTurnMs,
  });
  const stop = (type: ReconciliationTurnStop["type"]) => {
    if (finished.signal.aborted) {
      return;
    }
    const cause = { ...source, type, phase, slice, unit: unitType };
    stopCause = cause;
    cancelled.abort(cause);
    finished.abort();
    logTurnStop(phase, { ...fields(), reason: type });
    cancellation.resolve(cause);
  };
  const after = (delayMs: number, signal: AbortSignal, elapsed: () => void) => {
    // loss-ok: the timer bounds a turn of this process and ends with it
    detached(
      async () => {
        await waitForTimer(delayMs, signal);
        if (!signal.aborted) {
          elapsed();
        }
      },
      "reconciliation.turn-timer",
      (error) => {
        if (!signal.aborted) {
          observeFailure(error, {
            sink: TURN_TIMER_FAILURE,
            ctx: { adapterKey, phase },
          });
          stop("phase-wedge");
        }
      },
    );
  };
  const enter: ReconciliationTurn["enter"] = (next, windowMs) => {
    if (finished.signal.aborted) {
      return;
    }
    phase = next;
    lastProgressAtMs = nowMs();
    watchdog?.abort();
    watchdog = new AbortController();
    const signal = AbortSignal.any([finished.signal, watchdog.signal]);
    const check = () => {
      const remaining = windowMs - (nowMs() - lastProgressAtMs);
      if (remaining <= 0) {
        stop("phase-wedge");
      } else {
        after(remaining, signal, check);
      }
    };
    after(windowMs, signal, check);
  };
  const reportProgress = () => {
    after(PROGRESS_INTERVAL_MS, finished.signal, () => {
      logger.info("case_law.reconciliation.turn_progress", fields());
      reportProgress();
    });
  };
  const turn: ReconciliationTurn = {
    signal: cancelled.signal,
    workEndsAtMs,
    deadlineAtMs,
    databaseWindowMs,
    assertTime: () => {
      if (nowMs() >= deadlineAtMs) {
        stop("turn-deadline");
      }
      cancelled.signal.throwIfAborted();
    },
    select: (unit) => {
      unitType = unit.type;
      slice = unit.slice;
      walkReason = unit.walkReason;
      recordBudget = unit.recordBudget;
    },
    activeSlice: (active) => {
      slice = active;
    },
    trackCancelledWork: (completion) => {
      cancelledWork.add(completion);
    },
    enter,
    progress: (kind) => {
      if (finished.signal.aborted) {
        return;
      }
      lastProgressAtMs = nowMs();
      if (kind === "page") {
        pages += 1;
      } else if (kind === "item") {
        items += 1;
      }
    },
    counts: (summary) => {
      counts = summary;
    },
  };

  logger.info("case_law.reconciliation.turn_started", source);
  after(workWindowMs + settlementWindowMs, finished.signal, () => {
    stop("turn-deadline");
  });
  enter("planning", planningWindowMs);
  reportProgress();
  const running = work(turn);
  try {
    const result = await reconciliationTurnResult(
      running,
      cancellation.promise,
    );
    if (result.type === "finished" && stopCause === undefined) {
      outcome = result.value.type;
      stopKind = result.value.cause?.type;
      return result.value;
    }
    outcome = "aborted";
    // Both write fences close before we let a stuck await outlive its turn.
    // Give the old owner the ordinary renewal window to roll back and release.
    const cause =
      result.type === "cancelled" ? result.cause : await cancellation.promise;
    await waitForTurnCancellationGrace({
      running,
      cause,
      graceSignal: grace.signal,
      cancelledWork,
      waitForTimer,
      onStop,
      onAbandoned,
    });
    return { type: "aborted", cause };
  } finally {
    finished.abort();
    grace.abort();
    logger.info("case_law.reconciliation.turn_finished", {
      ...fields(),
      outcome,
      stopKind: stopCause?.type ?? stopKind ?? outcome,
    });
  }
};

/** More than one surviving supervised turn is a process-health failure. */
export const createReconciliationTurnHealth = () => {
  const abandoned = new Set<Promise<void>>();
  let healthy = true;
  return {
    healthy: () => healthy,
    record: (completion: Promise<void>) => {
      abandoned.add(completion);
      if (healthy && abandoned.size > 1) {
        healthy = false;
        logger.error("case_law.reconciliation.process_unhealthy", {
          abandoned: abandoned.size,
        });
      }
      // loss-ok: this counts turns still running in this process; the next
      // process starts with none
      detached(async () => {
        try {
          await completion;
        } finally {
          abandoned.delete(completion);
        }
      }, "reconciliation.abandoned-turn");
    },
  };
};
