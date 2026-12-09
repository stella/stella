import { panic, TaggedError } from "better-result";

import { captureError } from "@/api/lib/analytics/capture";
import { hasUncommittedWrites } from "@/api/lib/idempotency/commit-effects";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { isLocalTestRun } from "@/api/runtime-mode";

export class UncommittedSideEffectError extends TaggedError(
  "UncommittedSideEffectError",
)<{ message: string; sideEffect: string }> {}

/**
 * Guard an awaited side effect another process acts on (a queued job, an
 * email). Started while the caller's writes are uncommitted, it can act on
 * rows nobody else sees yet, or on writes that roll back. The scope follows
 * the transaction at runtime, so a transaction handed through any number of
 * modules is still seen. Request such work through `afterCommit` instead.
 *
 * A local test run panics, so the suite names the call site; a deployed one
 * reports it and lets the work proceed, as it did before the guard.
 */
export const requireCommittedWrites = (sideEffect: string): void => {
  if (!hasUncommittedWrites()) {
    return;
  }
  const error = new UncommittedSideEffectError({
    message: `${sideEffect} started before the caller's writes committed; request it through afterCommit.`,
    sideEffect,
  });
  if (isLocalTestRun()) {
    panic(error.message, error);
  }
  captureError(
    error,
    handlerErrorContext("lib.requireCommittedWrites", { sideEffect }),
  );
};
