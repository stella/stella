import {
  RETRY_AFTER_MS_DETAIL,
  retryAfterMsFrom,
  serviceBusyRetryAfterMs,
  shouldRetryAPIRequest,
  type ToAPIErrorProps,
} from "@/lib/errors/api";

const BUSY_SEARCH_RETRIES = 1;

/** A search the server turned away for now and said when to ask again. */
export const isSearchBusy = (error: unknown): boolean =>
  serviceBusyRetryAfterMs(error) !== undefined;

/**
 * A refusal with a `Retry-After`, the delay carried in its body, which is what
 * reaches the query's error.
 */
export const withRetryAfterDetail = (
  error: ToAPIErrorProps,
  headers: Headers | undefined,
): ToAPIErrorProps => {
  const retryAfterMs =
    headers === undefined ? undefined : retryAfterMsFrom(headers);
  if (retryAfterMs === undefined) {
    return error;
  }
  const { value } = error;
  return {
    ...error,
    value: {
      ...(typeof value === "object" && value !== null ? value : {}),
      [RETRY_AFTER_MS_DETAIL]: retryAfterMs,
    },
  };
};

export const shouldRetrySearch = (
  failureCount: number,
  error: unknown,
): boolean =>
  isSearchBusy(error)
    ? failureCount < BUSY_SEARCH_RETRIES
    : shouldRetryAPIRequest(failureCount, error);
