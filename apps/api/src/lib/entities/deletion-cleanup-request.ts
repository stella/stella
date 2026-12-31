import { Result, UnhandledException } from "better-result";

import type { SafeId } from "@/api/lib/branded-types";
import type { EntityDeletionEffectClaim } from "@/api/lib/entity-deletion-effect-store";
import { isDelayedByLegalHold } from "@/api/lib/files/utils";
import type { deleteS3Keys } from "@/api/lib/files/utils";
import { withTimeout } from "@/api/lib/with-timeout";

const MAX_CHUNKS_PER_JOB = 10;
const STORAGE_DELETE_TIMEOUT_LABEL = "entity-deletion-cleanup.storage-delete";

export type EntityDeletionCleanupRequestDeps = {
  claimChunk: (
    requestId: SafeId<"entityDeletionCleanupRequest">,
  ) => Promise<EntityDeletionEffectClaim | null>;
  completeChunk: (claim: EntityDeletionEffectClaim) => Promise<boolean>;
  deleteS3Keys: typeof deleteS3Keys;
  ensureChunks: (
    requestId: SafeId<"entityDeletionCleanupRequest">,
  ) => Promise<number>;
  failChunk: (
    claim: EntityDeletionEffectClaim,
    error: Error,
  ) => Promise<boolean>;
  storageDeleteTimeoutMs: number;
};

type DrainEntityDeletionEffectsParams = {
  deps: EntityDeletionCleanupRequestDeps;
  remaining: number;
  requestId: SafeId<"entityDeletionCleanupRequest">;
};

const drainEntityDeletionEffects = async ({
  deps,
  remaining,
  requestId,
}: DrainEntityDeletionEffectsParams): Promise<void> => {
  if (remaining === 0) {
    return;
  }
  const claim = await deps.claimChunk(requestId);
  if (!claim) {
    return;
  }
  const deleteAttempt = await Result.tryPromise({
    try: async () =>
      await withTimeout(async () => await deps.deleteS3Keys(claim.s3Keys), {
        label: STORAGE_DELETE_TIMEOUT_LABEL,
        timeoutMs: deps.storageDeleteTimeoutMs,
      }),
    catch: (cause) =>
      cause instanceof Error ? cause : new UnhandledException({ cause }),
  });
  let deleteError = Result.isError(deleteAttempt) ? deleteAttempt.error : null;
  if (!Result.isError(deleteAttempt) && Result.isError(deleteAttempt.value)) {
    deleteError = deleteAttempt.value.error;
  }
  if (deleteError !== null) {
    await deps.failChunk(claim, deleteError);
    // The chunk is tried again after the hold; the chunks behind it go now.
    if (!isDelayedByLegalHold(deleteError)) {
      throw deleteError;
    }
  } else {
    await deps.completeChunk(claim);
  }
  await drainEntityDeletionEffects({
    deps,
    remaining: remaining - 1,
    requestId,
  });
};

export const processEntityDeletionCleanupRequest = async (
  requestId: SafeId<"entityDeletionCleanupRequest">,
  deps: EntityDeletionCleanupRequestDeps,
): Promise<void> => {
  await deps.ensureChunks(requestId);
  await drainEntityDeletionEffects({
    deps,
    remaining: MAX_CHUNKS_PER_JOB,
    requestId,
  });
};
