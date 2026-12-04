import { Temporal } from "temporal-polyfill/full";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

/**
 * Parse a `Retry-After` header into milliseconds. Supports both the
 * delta-seconds form (`Retry-After: 120`) and the HTTP-date form
 * (`Retry-After: Wed, 21 Oct 2026 07:28:00 GMT`). Returns `null` when
 * the header is absent or unparseable, and never returns a negative
 * value.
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
    return seconds.value * 1000;
  }
  // HTTP-date is IMF-fixdate rather than an ISO Temporal grammar. Date is the
  // platform parser for this legacy protocol form.
  const dateMs = new Date(trimmed).getTime();
  if (Number.isNaN(dateMs)) {
    return null;
  }
  return Math.max(dateMs - Temporal.Now.instant().epochMilliseconds, 0);
};
