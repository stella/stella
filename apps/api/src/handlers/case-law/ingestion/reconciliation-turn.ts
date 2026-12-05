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
  "planning" | "acquiring-lease" | "listing" | "applying" | "settling";

export type ReconciliationTurnStop = {
  type: "turn-deadline" | "phase-wedge";
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
  phase: ReconciliationPhase;
  slice: string | null;
};

type TurnCounts = {
  listed: number;
  keyable: number;
  heldBefore: number;
  built: number;
  written: number;
};

export type ReconciliationTurn = {
  signal: AbortSignal;
  assertTime: () => void;
  select: (unit: {
    type: string;
    slice: string | null;
    walkReason: string | null;
    budgetMs: number;
    recordBudget: number | null;
  }) => number;
  enter: (phase: ReconciliationPhase, progressWindowMs: number) => void;
  progress: (unit?: "page" | "item") => void;
  counts: (summary: TurnCounts) => void;
};

type TurnOutcome = { type: string; cause?: { type: string } };

/**
 * The deadline never moves with progress. The watchdog does, and follows the
 * phase rather than the lease heartbeat, which can run while work is wedged.
 */
export const runBoundedReconciliationTurn = async <T extends TurnOutcome>({
  adapterKey,
  sourceId,
  planningWindowMs,
  waitForTimer = async (ms, signal) => {
    await sleep(ms, { signal });
  },
  work,
}: {
  adapterKey: string;
  sourceId: SafeId<"caseLawSource">;
  planningWindowMs: number;
  waitForTimer?: WaitForSourceLeaseTimer | undefined;
  work: (turn: ReconciliationTurn) => Promise<T>;
}): Promise<T | { type: "aborted"; cause: ReconciliationTurnStop }> => {
  const nowMs = () => Temporal.Now.instant().epochMilliseconds;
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
  let deadlineAtMs = Infinity;
  const cancellation = Promise.withResolvers<ReconciliationTurnStop>();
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
    listed: counts?.listed ?? 0,
    held: counts?.heldBefore ?? 0,
    missing: counts === undefined ? 0 : counts.keyable - counts.heldBefore,
    built: counts?.built ?? 0,
    written: counts?.written ?? 0,
    durationMs: nowMs() - startedAtMs,
    sinceProgressMs: nowMs() - lastProgressAtMs,
  });
  const stop = (type: ReconciliationTurnStop["type"]) => {
    if (finished.signal.aborted) {
      return;
    }
    const cause = { ...source, type, phase, slice };
    stopCause = cause;
    cancelled.abort(cause);
    finished.abort();
    logger.warn(
      type === "phase-wedge"
        ? "case_law.reconciliation.turn_wedged"
        : "case_law.reconciliation.turn_expired",
      { ...fields(), reason: type },
    );
    cancellation.resolve(cause);
  };
  const after = (delayMs: number, signal: AbortSignal, elapsed: () => void) => {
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
      deadlineAtMs = startedAtMs + unit.budgetMs;
      const remainingMs = deadlineAtMs - nowMs();
      if (remainingMs <= 0) {
        stop("turn-deadline");
      } else {
        after(remainingMs, finished.signal, () => {
          stop("turn-deadline");
        });
      }
      return deadlineAtMs;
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
  enter("planning", planningWindowMs);
  reportProgress();
  const running = work(turn);
  try {
    const result = await Promise.race([
      running.then((value) => ({ type: "finished" as const, value })),
      cancellation.promise.then((cause) => ({
        type: "cancelled" as const,
        cause,
      })),
    ]);
    if (result.type === "finished" && stopCause === undefined) {
      outcome = result.value.type;
      stopKind = result.value.cause?.type;
      return result.value;
    }
    outcome = "aborted";
    // Both write fences close before we let a stuck await outlive its turn.
    // Give the old owner the ordinary renewal window to roll back and release.
    await Promise.race([
      running.then(
        () => undefined,
        () => undefined,
      ),
      waitForTimer(SOURCE_LEASE_RENEWAL_TIMEOUT_MS, grace.signal),
    ]);
    const cause =
      result.type === "cancelled" ? result.cause : await cancellation.promise;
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
