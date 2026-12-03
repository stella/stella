// Passive regression fixture for `result-boundary/no-throw-outside-boundary`,
// `result-boundary/no-try-catch-outside-boundary`,
// `result-boundary/no-rejected-result-error` and
// `result-boundary/no-wrapped-rejection-type-test`.
//
// Each `oxlint-disable-next-line` below intentionally suppresses a case the
// rule MUST flag. If the rule regresses, the corresponding disable becomes
// unused and `--report-unused-disable-directives-severity=error` fails CI.
// Each `expect-clean` marker names a case the rule must accept.

import {
  Result,
  UnhandledException,
  UnhandledException as WrappedRejection,
  panic,
  panic as invariantFailure,
} from "better-result";

declare class SomeTaggedError extends Error {
  constructor(message: string);
}
declare const toAPIError: (error: unknown) => Error;
declare const redirect: (target: string) => Error;
declare const recordRetryAttempt: () => void;
declare const cause: unknown;
declare const standaloneError: SomeTaggedError;
declare const riskyCall: () => Promise<string>;
declare const cleanup: () => void;
declare const parseInput: (input: string) => unknown;
declare const mapError: (error: unknown) => Error;
declare const loadInput: (input: string) => Promise<unknown>;

// --- no-throw-outside-boundary: flagged ---

// A newly constructed tagged error.
const _throwsNewTaggedError = (): never => {
  // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- fixture: throwing a new tagged error instead of returning Result.err
  throw new SomeTaggedError("boundary violation");
};

// The result of a factory or coercion call.
const _throwsFactoryError = (): never => {
  // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- fixture: throwing a factory-produced error instead of returning Result.err
  throw toAPIError(cause);
};

// A framework helper call (a router redirect).
const _throwsRedirect = (): never => {
  // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- fixture: throwing a framework helper call outside a boundary module
  throw redirect("/login");
};

// An identifier throw outside any catch is not a re-throw.
const _throwsStandaloneIdentifier = (): never => {
  // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- fixture: throwing an identifier outside a catch is not a re-throw
  throw standaloneError;
};

// A catch block that throws a new error (wrapping) is not a re-throw.
const _wrapsCaughtError = (): never => {
  // oxlint-disable-next-line result-boundary/no-try-catch-outside-boundary -- fixture: the enclosing try/catch is itself outside a boundary module
  try {
    return _throwsNewTaggedError();
  } catch (error) {
    // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- fixture: wrapping the caught error in a new throw is not a re-throw
    throw new SomeTaggedError(`wrapped: ${String(error)}`);
  }
};

// A closure captures the catch binding; its later throw is not the
// synchronous re-throw the exception permits.
const _throwsCatchBindingFromClosure = (): never => {
  // oxlint-disable-next-line result-boundary/no-try-catch-outside-boundary -- fixture: the enclosing try/catch is itself outside a boundary module
  try {
    return _throwsNewTaggedError();
  } catch (error) {
    const throwLater = (): never => {
      // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- fixture: a closure throw is not a synchronous catch re-throw
      throw error;
    };
    return throwLater();
  }
};

// The nested block's binding shadows the catch parameter.
const _throwsShadowedCatchBinding = (): never => {
  // oxlint-disable-next-line result-boundary/no-try-catch-outside-boundary -- fixture: the enclosing try/catch is itself outside a boundary module
  try {
    return _throwsNewTaggedError();
  } catch (error) {
    recordRetryAttempt();
    void error;
    {
      // oxlint-disable-next-line no-shadow -- fixture: shadowing proves the thrown binding is resolved by scope rather than spelling
      const error = standaloneError;
      // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- fixture: a shadowing local is not the catch binding
      throw error;
    }
  }
};

// A local function merely named `panic` is not better-result's panic.
const _throwsLocalPanicNamesake = (): never => {
  // oxlint-disable-next-line no-shadow -- fixture: the local namesake is the case under test
  const panic = (message: string): Error => new SomeTaggedError(message);
  // oxlint-disable-next-line result-boundary/no-throw-outside-boundary -- fixture: a local namesake of panic is not the better-result helper
  throw panic("not the better-result helper");
};

// --- no-throw-outside-boundary: accepted ---

// Re-throwing the exact identifier bound by the enclosing catch.
const _rethrowsCatchBinding = (): never => {
  // oxlint-disable-next-line result-boundary/no-try-catch-outside-boundary -- fixture: the enclosing try/catch is itself outside a boundary module
  try {
    return _throwsNewTaggedError();
  } catch (error) {
    recordRetryAttempt();
    // expect-clean: result-boundary/no-throw-outside-boundary
    throw error;
  }
};

// `panic()` used as a statement for an impossible state.
const _panicsOnImpossibleState = (flag: boolean): void => {
  if (!flag) {
    panic("impossible state reached");
  }
};

// `panic()` returned directly from a function typed `never`.
const _returnsPanic = (flag: boolean): never =>
  flag ? panic("impossible state reached") : panic("unreachable");

// Defensive `throw panic(...)`: panic() never returns, so the wrapper is inert.
const _throwsPanicDefensively = (): never => {
  // expect-clean: result-boundary/no-throw-outside-boundary
  throw panic("defensive throw wrapper"); // oxlint-disable-line typescript/only-throw-error -- fixture: panic() returns `never`, which the built-in rule does not recognize as an Error-compatible throw
};

// Aliased import of panic.
const _throwsAliasedPanic = (): never => {
  // expect-clean: result-boundary/no-throw-outside-boundary
  throw invariantFailure("aliased import"); // oxlint-disable-line typescript/only-throw-error -- fixture: panic() returns `never`, which the built-in rule does not recognize as an Error-compatible throw
};

// --- no-try-catch-outside-boundary: flagged ---

// `try` with a `catch` clause.
const _tryCatch = async (): Promise<string | undefined> => {
  // oxlint-disable-next-line result-boundary/no-try-catch-outside-boundary -- fixture: try/catch outside a boundary module
  try {
    return await riskyCall();
  } catch {
    return undefined;
  }
};

// A literal try/catch nested inside the `try` callback of `Result.tryPromise`:
// the rule flags the AST shape, not the surrounding call.
const _nestedTryInsideTryPromise = async () =>
  await Result.tryPromise({
    try: async () => {
      // oxlint-disable-next-line result-boundary/no-try-catch-outside-boundary -- fixture: literal try/catch nested inside a Result.tryPromise callback
      try {
        return await riskyCall();
      } catch (error) {
        return mapError(error);
      }
    },
    catch: (error) => mapError(error),
  });

// --- no-try-catch-outside-boundary: accepted ---

// `try/finally` without a `catch` clause.
const _tryFinally = async (): Promise<string> => {
  // expect-clean: result-boundary/no-try-catch-outside-boundary
  try {
    return await riskyCall();
  } finally {
    cleanup();
  }
};

// `Result.tryPromise({ try, catch })`: object keys named `try` and `catch`
// must not trip a text or property matcher.
const _resultTryPromise = async () =>
  // expect-clean: result-boundary/no-try-catch-outside-boundary
  await Result.tryPromise({
    try: async () => await riskyCall(),
    catch: (error) => mapError(error),
  });

// `Result.try(...)` for a synchronous failable call.
const _resultTry = (input: string) =>
  // expect-clean: result-boundary/no-try-catch-outside-boundary
  Result.try(() => parseInput(input));

// --- no-rejected-result-error: flagged ---

// A rejection built from a Result's error is a throw by another name.
const _rejectsResultError = async (input: string) => {
  const parsed = Result.try(() => parseInput(input));
  if (Result.isError(parsed)) {
    // oxlint-disable-next-line result-boundary/no-rejected-result-error -- fixture: rejecting with a Result's error instead of returning the Result
    await Promise.reject(parsed.error);
  }
  return parsed;
};

// --- no-rejected-result-error: accepted ---

// A rejection built from a mapping call is not a bare Result error.
const _rejectsMappedError = async (input: string) => {
  const parsed = Result.try(() => parseInput(input));
  if (Result.isError(parsed)) {
    // expect-clean: result-boundary/no-rejected-result-error
    return await Promise.reject(mapError(parsed.error));
  }
  return parsed.value;
};

// --- no-wrapped-rejection-type-test: flagged ---

// An unmapped try wraps every rejection, so a type test on its error never
// matches the error the callback threw.
const _testsWrappedRejection = async (input: string) => {
  const read = await Result.tryPromise(async () => await loadInput(input));
  // oxlint-disable-next-line result-boundary/no-wrapped-rejection-type-test -- fixture: a type test on the wrapper instead of its cause
  if (Result.isError(read) && read.error instanceof SomeTaggedError) {
    return null;
  }
  return read;
};

// An alias of the error, or the error destructured from the result, is the
// same wrapper.
const _testsAliasedWrappedRejection = async (input: string) => {
  const read = await Result.tryPromise(async () => await loadInput(input));
  const failure = read.error;
  // oxlint-disable-next-line result-boundary/no-wrapped-rejection-type-test -- fixture: a type test on an alias of the wrapper
  const aliased = failure instanceof SomeTaggedError;
  const { error } = read;
  // oxlint-disable-next-line result-boundary/no-wrapped-rejection-type-test -- fixture: a type test on the destructured wrapper
  return aliased || error instanceof SomeTaggedError;
};

// The error read straight off the awaited call is the same wrapper.
const _testsImmediateWrappedRejection = async (input: string) =>
  // oxlint-disable-next-line result-boundary/no-wrapped-rejection-type-test -- fixture: a type test on the error of the call itself
  (await Result.tryPromise(async () => await loadInput(input))).error instanceof SomeTaggedError;

// --- no-wrapped-rejection-type-test: accepted ---

// The wrapper itself, and a mapped try whose error is what the mapper returned.
const _testsWrapperOrMappedError = async (input: string) => {
  const read = await Result.tryPromise(async () => await loadInput(input));
  // expect-clean: result-boundary/no-wrapped-rejection-type-test
  const wrapped = Result.isError(read) && read.error instanceof UnhandledException;
  const mapped = await Result.tryPromise({
    try: async () => await loadInput(input),
    catch: (failure: unknown) => failure,
  });
  // expect-clean: result-boundary/no-wrapped-rejection-type-test
  return wrapped || (Result.isError(mapped) && mapped.error instanceof SomeTaggedError);
};

// A mapper passed through an options binding maps the failure too.
const _testsOptionsMappedError = async (input: string) => {
  const options = {
    try: async () => await loadInput(input),
    catch: (failure: unknown) => failure,
  };
  const mapped = await Result.tryPromise(options);
  // expect-clean: result-boundary/no-wrapped-rejection-type-test
  return Result.isError(mapped) && mapped.error instanceof SomeTaggedError;
};

// The wrapper under a local import name, an identity comparison, and a
// mapper under a computed literal key.
const _testsAliasedWrapperAndIdentity = async (input: string, expected: unknown) => {
  const read = await Result.tryPromise(async () => await loadInput(input));
  // expect-clean: result-boundary/no-wrapped-rejection-type-test
  const wrapped = Result.isError(read) && read.error instanceof WrappedRejection;
  // expect-clean: result-boundary/no-wrapped-rejection-type-test
  const same = Result.isError(read) && Object.is(read.error, expected);
  const mapped = await Result.tryPromise({
    try: async () => await loadInput(input),
    // oxlint-disable-next-line no-useless-computed-key -- fixture: the computed literal key is the shape under test
    ["catch"]: (failure: unknown) => failure,
  });
  // expect-clean: result-boundary/no-wrapped-rejection-type-test
  return wrapped || same || (Result.isError(mapped) && mapped.error instanceof SomeTaggedError);
};

export const __resultBoundaryFixture = {
  _testsWrappedRejection,
  _testsWrapperOrMappedError,
  _testsAliasedWrappedRejection,
  _testsImmediateWrappedRejection,
  _testsOptionsMappedError,
  _testsAliasedWrapperAndIdentity,
  _rejectsResultError,
  _rejectsMappedError,
  _throwsNewTaggedError,
  _throwsFactoryError,
  _throwsRedirect,
  _throwsStandaloneIdentifier,
  _wrapsCaughtError,
  _throwsCatchBindingFromClosure,
  _throwsShadowedCatchBinding,
  _throwsLocalPanicNamesake,
  _rethrowsCatchBinding,
  _panicsOnImpossibleState,
  _returnsPanic,
  _throwsPanicDefensively,
  _throwsAliasedPanic,
  _tryCatch,
  _nestedTryInsideTryPromise,
  _tryFinally,
  _resultTryPromise,
  _resultTry,
};
