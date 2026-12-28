import { panic, TaggedError } from "better-result";

import { hasUncommittedWrites } from "@/api/lib/idempotency/commit-effects";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isLocalTestRun } from "@/api/runtime-mode";

export class UncommittedSideEffectError extends TaggedError(
  "UncommittedSideEffectError",
)<{ message: string; sideEffect: string }> {}

const UNCOMMITTED_SIDE_EFFECT_SINK = failureSink({
  event: "commit_effects.uncommitted_side_effect",
  expected: [],
});

/**
 * Guard an awaited side effect another process acts on (a queued job, an
 * email). Started while the caller's writes are uncommitted, it can act on
 * rows nobody else sees yet, or on writes that roll back. The scope follows
 * the transaction at runtime, so a transaction handed through any number of
 * modules is still seen. Request such work through `afterCommit` instead.
 *
 * A local test run panics, so the suite names the call site; a deployed one
 * reports it and lets the work proceed, as it did before the guard. The
 * end-to-end jobs fail on that report
 * (`scripts/ci/guard-committed-side-effects.sh`).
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
  observeFailure(error, {
    sink: UNCOMMITTED_SIDE_EFFECT_SINK,
    ctx: { operation: sideEffect },
  });
};
