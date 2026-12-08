// parser-output-unchanged: Retry timing leaves returned responses unchanged.
// parser-output-unchanged: A jitter floor only lengthens waits; responses stay unchanged.
import * as v from "valibot";

import { backoffDelay } from "@stll/concurrency/backoff-delay";

const PUBLISHER_BASE_DELAY_MS = 2000;
const PUBLISHER_MAX_DELAY_MS = 300_000;
export const RETRY_AFTER_MAX_MS = 900_000;
/**
 * The shortest hold after a refusal: full jitter alone can draw a hold of a
 * few milliseconds, which sends the next request into the same refusal.
 */
export const PUBLISHER_REFUSAL_MIN_HOLD_MS = PUBLISHER_BASE_DELAY_MS / 2;

const deltaSeconds = v.pipe(v.string(), v.regex(/^\d+$/u), v.toNumber());
const HTTP_DATE =
  /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/u;

/** Parse the protocol value before a publisher policy applies its own bounds. */
export const parsePublisherRetryAfter = (
  retryAfter: string | null,
  now: number,
): number | null => {
  if (retryAfter === null) {
    return null;
  }
  const value = retryAfter.trim();
  const delta = v.safeParse(deltaSeconds, value);
  if (delta.success) {
    return delta.output * 1000;
  }
  // HTTP-date is a legacy protocol grammar. The platform date parser also accepts
  // bare numbers and non-HTTP dates, so check the grammar before using it.
  if (!HTTP_DATE.test(value)) {
    return null;
  }
  const parsed = new Date(value).getTime() - now;
  return Number.isNaN(parsed) ? null : parsed;
};

type PublisherRetryDelayOptions = {
  attempt: number;
  retryAfter: string | null;
  now: number;
  random: number;
  retryAfterMaxMs?: number;
  /** The jitter's lower bound; it spans the rest of the window. */
  minMs?: number;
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
  minMs,
}: PublisherRetryDelayOptions): number => {
  const jitter = backoffDelay(attempt, {
    baseMs: PUBLISHER_BASE_DELAY_MS,
    maxMs: PUBLISHER_MAX_DELAY_MS,
    jitter: { type: "full", random, ...(minMs === undefined ? {} : { minMs }) },
  });
  const parsed = parsePublisherRetryAfter(retryAfter, now);
  if (parsed === null) {
    return jitter;
  }
  return Math.max(jitter, Math.min(Math.max(0, parsed), retryAfterMaxMs));
};
