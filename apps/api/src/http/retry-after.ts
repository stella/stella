import { DAY_IN_MS } from "@stll/time";

/**
 * Maximum HTTP `Retry-After` delay emitted by header builders (one day).
 * Capping rather than dropping preserves a full-day backoff for long daily
 * limits while preventing overflow (`Infinity` or scientific notation) on
 * huge inputs.
 */
const MAX_RETRY_AFTER_MS = DAY_IN_MS;
const MAX_RETRY_AFTER_SECONDS = MAX_RETRY_AFTER_MS / 1000;

/**
 * Formats a retry delay in milliseconds as a whole-second HTTP `Retry-After`
 * header value with bounded positive jitter. Returns `undefined` when the
 * delay is absent or unusable so callers omit the header rather than guessing.
 */
export const retryAfterHeaderValue = (
  retryAfterMs: number | undefined,
): string | undefined => {
  if (
    retryAfterMs === undefined ||
    !Number.isFinite(retryAfterMs) ||
    retryAfterMs <= 0
  ) {
    return undefined;
  }
  const boundedMs = Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
  const jitteredSeconds = Math.ceil(
    (boundedMs * (1 + Math.random() * 0.5)) / 1000,
  );
  return String(
    Math.max(1, Math.min(jitteredSeconds, MAX_RETRY_AFTER_SECONDS)),
  );
};
