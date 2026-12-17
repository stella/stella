// parser-output-unchanged: tracks exception ownership without changing parser values.
import { AsyncLocalStorage } from "node:async_hooks";

import type { ExceptionScope } from "./exception-scope";

// context-store: errors.capture-scope
const captureScope = new AsyncLocalStorage<readonly ExceptionScope[]>();

/** Scope every nested capture, including detached continuations, at its owner. */
export const withExceptionScope = <TResult>(
  scope: ExceptionScope,
  operation: () => TResult,
): TResult =>
  captureScope.run([...(captureScope.getStore() ?? []), scope], operation);

/**
 * Run `operation` outside every exception scope: for work its caller does not
 * own, such as a refresh a request happened to start for the process.
 */
export const withoutExceptionScopes = <TResult>(
  operation: () => TResult,
): TResult => captureScope.exit(operation);

export const getExceptionScopes = (): readonly ExceptionScope[] =>
  captureScope.getStore() ?? [];
