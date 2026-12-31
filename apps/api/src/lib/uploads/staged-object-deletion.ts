import { Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db";
import type { SafeId } from "@/api/lib/branded-types";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { insertOwedObjectDeletion } from "@/api/lib/files/object-cleanup-intent-fence";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { deleteS3ObjectWithSignal } from "@/api/lib/s3";
import { tmpUploadKey, tmpUploadKeys } from "@/api/lib/uploads/runtime";
import { withTimeout } from "@/api/lib/with-timeout";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";

const STAGED_OBJECT_DELETE_TIMEOUT_MS = 30 * 1000;

const STAGED_CLEANUP_FAILED = failureSink({
  event: "upload.staged_cleanup_failed",
  expected: [],
});

export type DeleteStagedObject = (
  key: string,
  signal: AbortSignal,
) => Promise<
  Awaited<ReturnType<typeof deleteOrganizationFileWithSignal>> | undefined
>;

type StagedObjectDeletion = {
  deleteObject?: DeleteStagedObject | undefined;
  key: string;
  signal?: AbortSignal | undefined;
};

/**
 * Delete one staged object before the row that names it goes. A row removed
 * first leaves bytes nothing can name; a row left behind is retried
 * harmlessly, because deleting an absent key succeeds.
 */
export const deleteStagedObject = async ({
  deleteObject = deleteOrganizationFileWithSignal,
  key,
  signal,
}: StagedObjectDeletion): Promise<Result<void, unknown>> => {
  const deleted = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async (operationSignal) => await deleteObject(key, operationSignal),
        {
          label: "staged-object.delete",
          signal,
          timeoutMs: STAGED_OBJECT_DELETE_TIMEOUT_MS,
        },
      ),
    catch: (cause) => cause,
  });
  return Result.flatten(deleted.map((value) => value ?? Result.ok(undefined)));
};

type StagedUploadDeletion = {
  organizationId: SafeId<"organization">;
  uploadId: SafeId<"pendingUpload">;
  workspaceId: SafeId<"workspace">;
  safeDb: SafeDb;
};

/**
 * Delete what an ended upload staged. The upload has ended either way, so
 * nothing here fails it: a deletion a hold delays is left to a cleanup intent,
 * which runs once the hold is over, and any other failure is reported and left
 * to the bucket's expiry.
 */
export const deleteStagedUpload = async ({
  safeDb,
  ...upload
}: StagedUploadDeletion): Promise<void> => {
  const ctx = {
    organizationId: upload.organizationId,
    workspaceId: upload.workspaceId,
  };
  const scopedKey = tmpUploadKey(upload);
  let scopedKeyIsHeld = false;
  for (const key of tmpUploadKeys(upload)) {
    const deleted = await deleteStagedObject({ key });
    if (Result.isOk(deleted)) {
      continue;
    }
    if (!LegalHoldActiveError.is(deleted.error)) {
      observeFailure(deleted.error, { sink: STAGED_CLEANUP_FAILED, ctx });
      continue;
    }
    // Only the matter's own prefix can be owed; the older one expires.
    scopedKeyIsHeld ||= key === scopedKey;
  }
  if (!scopedKeyIsHeld) {
    return;
  }
  const owed = await safeDb(async (tx) => {
    await insertOwedObjectDeletion(tx, {
      objectKey: scopedKey,
      organizationId: upload.organizationId,
      workspaceId: upload.workspaceId,
    });
  });
  if (Result.isError(owed)) {
    observeFailure(owed.error, { sink: STAGED_CLEANUP_FAILED, ctx });
  }
};

/**
 * Delete the staged copy of a finalized upload. No hold is asked: the same
 * bytes are the published document's now, and a hold keeps that one.
 */
export const deletePublishedUploadCopy = async (key: string): Promise<void> => {
  await deleteS3ObjectWithSignal(
    key,
    AbortSignal.timeout(STAGED_OBJECT_DELETE_TIMEOUT_MS),
  );
};
