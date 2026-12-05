import { Temporal } from "temporal-polyfill/full";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

/** The longest pause a register may ask for; a longer one is read as this. */
export const MAX_RETRY_AFTER_MS: number = 60 * 60 * 1000;

/**
 * Parse a `Retry-After` header into milliseconds. Supports both the
 * delta-seconds form (`Retry-After: 120`) and the HTTP-date form
 * (`Retry-After: Wed, 21 Oct 2026 07:28:00 GMT`). Returns `null` when
 * the header is absent or unparseable, never returns a negative value,
 * and caps the pause at {@link MAX_RETRY_AFTER_MS}.
 *
 * Single-homed here so a future retry layer (see
 * `RegistryRateLimitedError.retryAfterMs`) has one place to read the
 * budget; no adapter retries today. It reads headers only, so an adapter
 * whose requests the API performs reads the same budget.
 */
export const parseRetryAfterMs = ({
  headers,
}: {
  headers: Headers;
}): number | null => {
  const header = headers.get("retry-after");
  if (!header) {
    return null;
  }
  const trimmed = header.trim();
  const seconds = parseIntegerToken(trimmed, { sign: "unsigned" });
  if (seconds.isOk()) {
    return Math.min(seconds.value * 1000, MAX_RETRY_AFTER_MS);
  }
  // A delta too long for a safe integer is still a delta: the longest pause.
  if (/^\d+$/u.test(trimmed)) {
    return MAX_RETRY_AFTER_MS;
  }
  // HTTP-date is IMF-fixdate rather than an ISO Temporal grammar. Date is the
  // platform parser for this legacy protocol form.
  const dateMs = new Date(trimmed).getTime();
  if (Number.isNaN(dateMs)) {
    return null;
  }
  return Math.min(
    Math.max(dateMs - Temporal.Now.instant().epochMilliseconds, 0),
    MAX_RETRY_AFTER_MS,
  );
};
