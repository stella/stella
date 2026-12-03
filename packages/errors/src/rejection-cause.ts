// parser-output-unchanged: unwraps a failure's wrappers for type tests; parser inputs and outputs are untouched.
import { UnhandledException } from "better-result";

/**
 * How many causes one unwrapping or cause-chain walk follows before it stops.
 * A caller that must decide something about a chain this long, or a cyclic
 * one, decides it itself; {@link rejectionCause} only stops.
 */
export const MAX_REJECTION_CAUSE_DEPTH = 32;

/**
 * The error a `Result.try(fn)` or `Result.tryPromise(fn)` callback threw.
 * Without a `catch` mapper, every failure arrives as an `UnhandledException`,
 * possibly nested when a rejection crosses several such calls; this removes
 * every wrapper so a type test sees the original error. It stops after
 * {@link MAX_REJECTION_CAUSE_DEPTH} wrappers or at a wrapper it has already
 * seen, and returns the wrapper it stopped at.
 */
export const rejectionCause = (error: unknown): unknown => {
  const seen = new Set<unknown>();
  let current = error;
  while (
    UnhandledException.is(current) &&
    seen.size < MAX_REJECTION_CAUSE_DEPTH &&
    !seen.has(current)
  ) {
    seen.add(current);
    current = current.cause;
  }
  return current;
};
