import { CancelledError } from "@tanstack/react-query";
import { Result } from "better-result";

import { isDocumentEnding } from "@/lib/account/page-document";
import { APIError, isPageRefusal } from "@/lib/errors/api";
import {
  queryResultWithExpectedRefusal,
  readQueryResult,
} from "@/lib/errors/query-result";

// A fetch has one signal across its attempts. Keep its failure separate
// from other reads, including a later refresh of the very same query.
// These two reads need bounded retries: the caller still schedules backoff.
const failures = new WeakMap<AbortSignal, Error>();

export const readOnCurrentPage = async <T>(
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> => {
  // Leave the caller's retry policy alone. A retry while navigating away
  // sends nothing and must not hide a real failure behind a cancellation.
  if (isDocumentEnding()) {
    return readQueryResult(
      Result.err(failures.get(signal) ?? new CancelledError({ revert: false })),
    );
  }
  const result = await queryResultWithExpectedRefusal({
    run,
    isExpectedRefusal: (error): error is Error => error instanceof Error,
  });
  if (result.isErr()) {
    const { error } = result;
    if (
      isDocumentEnding() &&
      APIError.is(error) &&
      error.status === 412 &&
      isPageRefusal(error)
    ) {
      failures.delete(signal);
      return readQueryResult(Result.err(new CancelledError({ revert: false })));
    }
    failures.set(signal, error);
  } else {
    failures.delete(signal);
  }
  return readQueryResult(result);
};
