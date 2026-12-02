// parser-output-unchanged: unwraps a failure's wrappers for type tests; parser inputs and outputs are untouched.
import { UnhandledException } from "better-result";

import { MAX_EXCEPTION_CAUSE_DEPTH } from "./exception-cause-chain";

/**
 * The error a `Result.try(fn)` or `Result.tryPromise(fn)` callback threw.
 * Without a `catch` mapper, every failure arrives as an `UnhandledException`,
 * possibly nested when a rejection crosses several such calls; this removes
 * every wrapper, up to {@link MAX_EXCEPTION_CAUSE_DEPTH} of them, so a type
 * test sees the original error.
 */
export const rejectionCause = (error: unknown): unknown => {
  let current = error;
  for (
    let depth = 0;
    depth < MAX_EXCEPTION_CAUSE_DEPTH && UnhandledException.is(current);
    depth += 1
  ) {
    current = current.cause;
  }
  return current;
};
