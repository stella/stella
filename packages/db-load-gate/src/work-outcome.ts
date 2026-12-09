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
      attempts: number;
      /**
       * A timed quarantine tries once more after it; null waits for the work
       * to change or for an operator, and never retries on its own.
       */
      retryNotBefore: Date | null;
    };

export type NextBackoffOptions<Reason extends string> = {
  reason: Reason;
  /** Failures in a row, counted after this one: the first failure is 1. */
  attempts: number;
  /** The first backoff; each later one doubles, up to `capMs`. */
  baseMs: number;
  capMs: number;
  /** How many backoffs come before the work quarantines. */
  backoffsBeforeQuarantine: number;
  /** A timed quarantine lasts `capMs`; an untimed one has no retry time. */
  quarantine: "timed" | "untimed";
  now: Date;
};

const isCount = (value: number, min: number) =>
  Number.isSafeInteger(value) && value >= min;

/** The outcome of a failure: the next backoff, or the quarantine past them. */
export const nextBackoff = <Reason extends string>({
  reason,
  attempts,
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
    !isCount(attempts, 1) ||
    !isCount(backoffsBeforeQuarantine, 0) ||
    !(Number.isFinite(baseMs) && baseMs > 0) ||
    !(Number.isFinite(capMs) && capMs >= baseMs) ||
    !Number.isFinite(now.getTime())
  ) {
    return panic(
      "nextBackoff needs attempts >= 1, backoffsBeforeQuarantine >= 0, 0 < baseMs <= capMs and a valid now",
    );
  }
  if (attempts > backoffsBeforeQuarantine) {
    return {
      type: "quarantine",
      reason,
      attempts,
      retryNotBefore:
        quarantine === "timed" ? new Date(now.getTime() + capMs) : null,
    };
  }
  return {
    type: "backoff",
    reason,
    attempts,
    retryNotBefore: new Date(
      now.getTime() + backoffDelay(attempts - 1, { baseMs, maxMs: capMs }),
    ),
  };
};
