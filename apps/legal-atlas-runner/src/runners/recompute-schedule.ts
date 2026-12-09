import { panic } from "better-result";
/**
 * How long the citation-authority sweep waits before its next batch, given how
 * the batch that just finished ended.
 *
 * The sweep runs in passes of bounded batches, and between passes it reports
 * itself current until the next one is due. So the schedule has two regimes
 * rather than a single interval — a duty cycle while a pass is under way, and
 * a poll while none is.
 *
 * Kept free of the runner's DB and env imports so the schedule can be
 * exercised on its own.
 */

import { backoffDelay } from "@stll/concurrency/backoff-delay";

export const RECOMPUTE_OUTCOME = {
  /** A batch of the current pass ran. */
  ADVANCED: "advanced",
  /** No pass is due: the last one began less than an interval ago. */
  CURRENT: "current",
  /** Another process holds the sweep. Not an error; asked again next turn. */
  SKIPPED: "skipped",
  /** Nothing to rank: no citation has resolved to a target yet. */
  IDLE: "idle",
  /** The shared load governor holds the sweep; no batch ran. */
  HELD: "held",
  FAILED: "failed",
} as const;

export type RecomputeOutcome =
  (typeof RECOMPUTE_OUTCOME)[keyof typeof RECOMPUTE_OUTCOME];

type RecomputeDelayOptions = {
  /** Consecutive failures including this one; 0 for any other outcome. */
  consecutiveFailures: number;
  /**
   * Gap between two batches while there is work: the load governor's current
   * gap, which widens while the database is degraded.
   */
  batchDelayMs: number;
  /**
   * The first failure's delay, doubled per consecutive failure. Fixed rather
   * than the governor's gap, which narrows on a healthy database.
   */
  failureBaseMs: number;
  /** Poll gap once the corpus is current, and the ceiling on any backoff. */
  idleDelayMs: number;
} & (
  | { outcome: Exclude<RecomputeOutcome, typeof RECOMPUTE_OUTCOME.HELD> }
  | {
      outcome: typeof RECOMPUTE_OUTCOME.HELD;
      /** Until the governor's hold ends; its backoff grows while it holds. */
      holdDelayMs: number;
    }
);

/**
 * A batch is bounded, so a failing one no longer burns a whole-corpus
 * statement-timeout budget the way the single UPDATE did. It is still not
 * free: it fails against the same tables the ingest loops are writing, and
 * nothing about why it failed changes between two attempts seconds apart. So a
 * failure doubles its delay per consecutive failure up to the idle poll, which
 * is the cadence a sweep that can no longer finish settles at, and any
 * non-failure resets the doubling so a single blip costs one short retry
 * rather than a degraded schedule.
 *
 * A skip keeps the batch gap rather than backing off: the lock holder is doing
 * the work, and this process finding it held says nothing about how much work
 * is left. A hold waits out the governor's hold, which may pass the idle
 * poll: the governor, not the sweep, decides when the database has room.
 */
export const nextRecomputeDelayMs = (
  options: RecomputeDelayOptions,
): number => {
  const { consecutiveFailures, batchDelayMs, failureBaseMs, idleDelayMs } =
    options;
  switch (options.outcome) {
    case RECOMPUTE_OUTCOME.HELD:
      return Math.max(0, options.holdDelayMs);
    case RECOMPUTE_OUTCOME.ADVANCED:
      return batchDelayMs;
    case RECOMPUTE_OUTCOME.SKIPPED:
      return batchDelayMs;
    case RECOMPUTE_OUTCOME.CURRENT:
      return idleDelayMs;
    case RECOMPUTE_OUTCOME.IDLE:
      return idleDelayMs;
    case RECOMPUTE_OUTCOME.FAILED:
      return backoffDelay(Math.max(0, consecutiveFailures - 1), {
        baseMs: failureBaseMs,
        maxMs: idleDelayMs,
      });
    default: {
      options satisfies never;
      return panic("Unhandled citation authority outcome");
    }
  }
};
