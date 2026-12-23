import { panic, Result } from "better-result";

import type { SkillBlindTestRefusal } from "@stll/api-contract/skill-blind-test";
import { Temporal } from "@stll/time";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { matterRefusal } from "@/api/lib/skill-blind-tests/eligibility";
import {
  isActiveBlindTestConflict,
  readBlindTestState,
} from "@/api/lib/skill-blind-tests/store";
import type { BlindTestKey } from "@/api/lib/skill-blind-tests/store";

import { blindTestBusyError, blindTestNotFoundError } from "./job";
import type { startBlindTestJob } from "./job";

export type ContinueOutcome =
  | { type: "started"; id: SafeId<"skillBlindTest"> }
  | { type: "refused"; reason: SkillBlindTestRefusal };

type ContinueDeps = {
  safeDb: SafeDb;
  startJob: typeof startBlindTestJob;
  /** False when the test is no longer in a state to go on from. */
  requeue: (tx: Transaction, key: BlindTestKey) => Promise<boolean>;
};

/** Queues a waiting, failed or stopped test again, if its matter still may be
 *  used, under the units its author agreed to at the start. */
export const continueBlindTest = async (
  key: BlindTestKey,
  { requeue, safeDb, startJob }: ContinueDeps,
): Promise<Result<ContinueOutcome, HandlerError | SafeDbError>> => {
  const moved = await safeDb(async (tx) => {
    const state = await readBlindTestState(tx, key);
    // An expired test is gone for its author before the sweep deletes it.
    if (
      state === null ||
      state.expiresAt.getTime() <= Temporal.Now.instant().epochMilliseconds
    ) {
      return { type: "missing" } as const;
    }
    if (state.isHeldByRun) {
      return { type: "finishing" } as const;
    }
    const { workspaceId } = state;
    const reason = await matterRefusal(tx, { ...key, workspaceId });
    if (reason !== null) {
      return { type: "refused", reason } as const;
    }
    return (await requeue(tx, key))
      ? ({ type: "queued", workspaceId } as const)
      : ({ type: "stale" } as const);
  });
  if (Result.isError(moved)) {
    return Result.err(
      isActiveBlindTestConflict(moved.error)
        ? blindTestBusyError()
        : moved.error,
    );
  }
  const { value } = moved;
  switch (value.type) {
    case "missing":
      return Result.err(blindTestNotFoundError());
    case "refused":
      return Result.ok(value);
    case "finishing":
      return Result.err(
        new HandlerError({
          status: 409,
          code: "conflict",
          message: "stella is still finishing the last answer of this test.",
          hint: "It is kept. Run the test again in a few minutes.",
        }),
      );
    case "stale":
      return Result.err(
        new HandlerError({
          status: 409,
          code: "conflict",
          message: "This blind test has moved on. Reload it and try again.",
        }),
      );
    case "queued": {
      const { workspaceId } = value;
      const started = await startJob({ ...key, workspaceId }, { safeDb });
      return Result.isError(started)
        ? Result.err(started.error)
        : Result.ok({ type: "started", id: key.id });
    }
    default:
      value satisfies never;
      return panic("Unhandled blind test continuation");
  }
};
