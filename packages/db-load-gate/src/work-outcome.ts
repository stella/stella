import { panic } from "better-result";

import { backoffDelay } from "@stll/concurrency/backoff-delay";

/**
 * What one unit of retried work came to. Work that keeps failing the same
 * way backs off for longer each time and then quarantines; only progress
 * clears the count. Each queue keeps the count and the retry time durably in
 * its own state, and moves it only through `nextBackoff` and progress.
 */
export type WorkOutcome<Reason extends string> =
  | { type: "progressed" }
  | {
      type: "backoff";
      reason: Reason;
      /** Failures in a row, this one included. */
      attempts: number;
      retryNotBefore: Date;
    }
  | {
      type: "quarantine";
      reason: Reason;
      /** Failures in a row, this one included. */
      attempts: number;
      /**
       * A timed quarantine tries once more after it; null waits for the work
       * to change or for an operator, and never retries on its own.
       */
      retryNotBefore: Date | null;
    };

export type RetryDelayOptions = {
  /** Failures in a row, this one included: the first failure is 1. */
  attempts: number;
  /** The first backoff; each later one doubles, up to `capMs`. */
  baseMs: number;
  capMs: number;
};

export type NextBackoffOptions<Reason extends string> = Omit<
  RetryDelayOptions,
  "attempts"
> & {
  reason: Reason;
  /**
   * Failures in a row before this one, as the work's durable state holds
   * them. The one increment lives here, so no caller counts a failure twice.
   */
  failuresBefore: number;
  /** How many backoffs come before the work quarantines. */
  backoffsBeforeQuarantine: number;
  /** A timed quarantine lasts `capMs`; an untimed one has no retry time. */
  quarantine: "timed" | "untimed";
  now: Date;
};

const isCount = (value: number, min: number) =>
  Number.isSafeInteger(value) && value >= min;

const isDelayRange = (baseMs: number, capMs: number) =>
  Number.isFinite(baseMs) &&
  baseMs > 0 &&
  Number.isFinite(capMs) &&
  capMs >= baseMs;

/**
 * The backoff after the `attempts`-th failure in a row: `baseMs` first, each
 * later one doubled, never past `capMs`. A queue that computes it in SQL
 * tests its SQL against this function.
 */
export const retryDelayMs = ({
  attempts,
  baseMs,
  capMs,
}: RetryDelayOptions): number => {
  if (!isCount(attempts, 1) || !isDelayRange(baseMs, capMs)) {
    return panic("retryDelayMs needs attempts >= 1 and 0 < baseMs <= capMs");
  }
  // Past the doublings that reach the cap, more only overflow: one past
  // them already lies over the cap, whatever the rounding of the logarithm.
  const doublingsToCap = Math.ceil(Math.log2(capMs / baseMs)) + 1;
  return backoffDelay(Math.min(attempts - 1, doublingsToCap), {
    baseMs,
    maxMs: capMs,
  });
};

/** The outcome of a failure: the next backoff, or the quarantine past them. */
export const nextBackoff = <Reason extends string>({
  reason,
  failuresBefore,
  baseMs,
  capMs,
  backoffsBeforeQuarantine,
  quarantine,
  now,
}: NextBackoffOptions<Reason>): Exclude<
  WorkOutcome<Reason>,
  { type: "progressed" }
> => {
  if (
    !isCount(failuresBefore, 0) ||
    !isCount(backoffsBeforeQuarantine, 0) ||
    !isDelayRange(baseMs, capMs) ||
    !Number.isFinite(now.getTime())
  ) {
    return panic(
      "nextBackoff needs failuresBefore >= 0, backoffsBeforeQuarantine >= 0, 0 < baseMs <= capMs and a valid now",
    );
  }
  const attempts = failuresBefore + 1;
  const at = (delayMs: number) => {
    const retry = new Date(now.getTime() + delayMs);
    return Number.isNaN(retry.getTime())
      ? panic("nextBackoff's retry time lies past the range of a Date")
      : retry;
  };
  if (attempts > backoffsBeforeQuarantine) {
    return {
      type: "quarantine",
      reason,
      attempts,
      retryNotBefore: quarantine === "timed" ? at(capMs) : null,
    };
  }
  return {
    type: "backoff",
    reason,
    attempts,
    retryNotBefore: at(retryDelayMs({ attempts, baseMs, capMs })),
  };
};
