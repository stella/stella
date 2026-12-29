import { CancelledError } from "@tanstack/react-query";
import { Result } from "better-result";

import { isDocumentEnding } from "@/lib/account/page-document";
import {
  APIError,
  isPageRefusal,
  shouldRetryAPIRequest,
} from "@/lib/errors/api";
import {
  queryResultWithExpectedRefusal,
  readQueryResult,
} from "@/lib/errors/query-result";

// An accepted switch can leave the old document mounted until navigation
// commits. Its optional reads end with it, including a late member refusal.
export const readOnCurrentPage = async <T>(
  run: () => Promise<T>,
): Promise<T> => {
  if (!isDocumentEnding()) {
    const result = await queryResultWithExpectedRefusal({
      run,
      isExpectedRefusal: (error): error is APIError =>
        isDocumentEnding() &&
        APIError.is(error) &&
        error.status === 412 &&
        isPageRefusal(error),
    });
    if (result.isOk()) {
      return result.value;
    }
  }
  return readQueryResult(Result.err(new CancelledError({ revert: false })));
};

// A retry after departure would replace a real failure with cancellation.
export const retryOnCurrentPage = (
  failureCount: number,
  error: unknown,
): boolean => !isDocumentEnding() && shouldRetryAPIRequest(failureCount, error);
