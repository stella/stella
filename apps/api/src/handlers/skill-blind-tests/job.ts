import { Result } from "better-result";

import { classifyFailure } from "@stll/errors";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { enqueueSkillBlindTest } from "@/api/lib/skill-blind-tests/run-queue";
import { failUnqueuedBlindTest } from "@/api/lib/skill-blind-tests/store";
import type { BlindTestKey } from "@/api/lib/skill-blind-tests/store";

export const blindTestBusyError = () =>
  new HandlerError({
    status: 409,
    code: "conflict",
    message: "Your organization already runs a blind test.",
    hint: "Try again when it has finished.",
  });

export const blindTestNotFoundError = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Blind test not found",
  });

/** Hands a queued test to its worker; one that cannot be handed over must not
 *  keep the organization's slot. */
export const startBlindTestJob = async (
  test: BlindTestKey & { workspaceId: SafeId<"workspace"> },
  { safeDb }: { safeDb: SafeDb },
): Promise<Result<void, HandlerError | SafeDbError>> => {
  const enqueued = await Result.tryPromise({
    try: async () =>
      await enqueueSkillBlindTest({
        runId: test.id,
        organizationId: test.organizationId,
        userId: test.userId,
        workspaceId: test.workspaceId,
      }),
    catch: (cause) => cause,
  });
  if (Result.isOk(enqueued)) {
    return Result.ok();
  }
  const failed = await safeDb(
    async (tx) => await failUnqueuedBlindTest(tx, test),
  );
  if (Result.isError(failed)) {
    return Result.err(failed.error);
  }
  return failed.value
    ? Result.err(
        classifyFailure(
          new HandlerError({
            status: 503,
            code: "service_unavailable",
            message: "The blind test could not be started. Try again.",
            cause: enqueued.error,
          }),
          "skill_blind_test_enqueue_failed",
        ),
      )
    : Result.ok();
};
