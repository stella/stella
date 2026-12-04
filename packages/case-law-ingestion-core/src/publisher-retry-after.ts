// parser-output-unchanged: Retry timing leaves returned responses unchanged.
import { backoffDelay } from "@stll/concurrency/backoff-delay";

const PUBLISHER_BASE_DELAY_MS = 2000;
const PUBLISHER_MAX_DELAY_MS = 300_000;
export const RETRY_AFTER_MAX_MS = 900_000;

/** Parse the protocol value before a publisher policy applies its own bounds. */
export const parsePublisherRetryAfter = (
  retryAfter: string | null,
  now: number,
): number | null => {
  if (retryAfter === null) {
    return null;
  }
  const value = retryAfter.trim();
  // The platform date parser accepts bare numbers and non-HTTP dates; reject those rather
  // than interpreting malformed delta-seconds as a calendar date.
  let parsed = Number.NaN;
  if (/^\d+$/u.test(value)) {
    parsed = Number.parseInt(value, 10) * 1000;
  } else if (
    /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/u.test(
      value,
    )
  ) {
    // HTTP-date is a legacy protocol grammar rather than Temporal's ISO grammar.
    parsed = new Date(value).getTime() - now;
  }
  return Number.isNaN(parsed) ? null : parsed;
};

type PublisherRetryDelayOptions = {
  attempt: number;
  retryAfter: string | null;
  now: number;
  random: number;
  retryAfterMaxMs?: number;
};

const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;

/** A valid refusal deadline may exceed the ordinary transient retry window. */
export const publisherRefusalRetryCeiling = (
  retryAfter: string | null,
  now: number,
): number => {
  const parsed = parsePublisherRetryAfter(retryAfter, now);
  return parsed !== null &&
    Number.isSafeInteger(parsed) &&
    parsed <= MAX_DATE_EPOCH_MS - now
    ? MAX_DATE_EPOCH_MS - now
    : RETRY_AFTER_MAX_MS;
};

/** Full jitter, with the publisher's bounded Retry-After as a minimum. */
export const publisherRetryDelay = ({
  attempt,
  retryAfter,
  now,
  random,
  retryAfterMaxMs = RETRY_AFTER_MAX_MS,
}: PublisherRetryDelayOptions): number => {
  const jitter = backoffDelay(attempt, {
    baseMs: PUBLISHER_BASE_DELAY_MS,
    maxMs: PUBLISHER_MAX_DELAY_MS,
    jitter: { type: "full", random },
  });
  const parsed = parsePublisherRetryAfter(retryAfter, now);
  if (parsed === null) {
    return jitter;
  }
  return Math.max(jitter, Math.min(Math.max(0, parsed), retryAfterMaxMs));
};
