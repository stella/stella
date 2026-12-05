/**
 * How long the adapter loop waits after failed cycles: the one owner of the
 * failure classes, their ceilings and the ladder between them. The loop
 * applies it, and the pipeline's tests read the wait each real cycle earns
 * from it.
 */

import { panic } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";

import { isUnusableAnswer } from "./ingestion-cycle";

/** The first failure already waits twice this, as the loop always has. */
const FAILURE_BACKOFF_BASE_MS = 5000;

/** A transient stop clears by itself, so asking again within a minute is cheap. */
const TRANSIENT_FAILURE_MAX_DELAY_MS = 60_000;

/** An unusable answer stays the same until something changes. */
const UNUSABLE_FAILURE_MAX_DELAY_MS = 60 * 60 * 1000;

/**
 * Why failed cycles are expected to keep failing. An answer the shared page
 * reader read and classified as unusable is the same answer next time; every
 * other stop, an adapter error the page reader did not classify included,
 * clears without a change on our side.
 */
export const FAILURE_CLASS = {
  TRANSIENT: "transient",
  UNUSABLE: "unusable",
} as const;

export type FailureClass = (typeof FAILURE_CLASS)[keyof typeof FAILURE_CLASS];

const FAILURE_CLASS_MAX_DELAY_MS = {
  [FAILURE_CLASS.TRANSIENT]: TRANSIENT_FAILURE_MAX_DELAY_MS,
  [FAILURE_CLASS.UNUSABLE]: UNUSABLE_FAILURE_MAX_DELAY_MS,
} as const satisfies Record<FailureClass, number>;

/**
 * The delay after `failures` failed cycles in a row, on one class's ladder:
 * 10 s, then doubling.
 *
 * A transient stop is asked again within a minute. An unusable answer keeps
 * doubling up to an hour, and only an adapter update or a changed answer
 * ends it. The park reads the stored events apart from this delay, which
 * lives only in the loop.
 */
export const failureBackoffMs = ({
  failures,
  failureClass,
}: {
  /** Failed cycles in a row, at least one. */
  failures: number;
  failureClass: FailureClass;
}): number => {
  if (!Number.isSafeInteger(failures) || failures < 1) {
    return panic("A failure backoff needs at least one failed cycle");
  }
  return backoffDelay(failures, {
    baseMs: FAILURE_BACKOFF_BASE_MS,
    maxMs: FAILURE_CLASS_MAX_DELAY_MS[failureClass],
  });
};

/**
 * Failed cycles in a row, and how many of the latest ones share the latest
 * one's class; nothing when the run is clear.
 */
export type FailureRun =
  | { failures: 0 }
  | { failures: number; failureClass: FailureClass; classFailures: number };

export const NO_FAILURE_RUN: FailureRun = { failures: 0 };

/**
 * The failure run after one more failed cycle, and the wait it earns. The
 * cycle is graded by whether the page reader's owner made the verdict, never
 * by shape. It waits the longer of the transient ladder at the whole run and
 * its own class's ladder at that class's latest count, so a change of class
 * never shortens the wait, and an unusable answer climbs past a minute only
 * while it repeats.
 */
export const stepFailureRun = (
  run: FailureRun,
  { unusableAnswer }: { unusableAnswer?: unknown },
): { run: FailureRun; delayMs: number } => {
  const failureClass = isUnusableAnswer(unusableAnswer)
    ? FAILURE_CLASS.UNUSABLE
    : FAILURE_CLASS.TRANSIENT;
  const failures = run.failures + 1;
  const classFailures =
    "failureClass" in run && run.failureClass === failureClass
      ? run.classFailures + 1
      : 1;
  return {
    run: { failures, failureClass, classFailures },
    delayMs: Math.max(
      failureBackoffMs({ failures, failureClass: FAILURE_CLASS.TRANSIENT }),
      failureBackoffMs({ failures: classFailures, failureClass }),
    ),
  };
};
