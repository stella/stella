import { Result, UnhandledException } from "better-result";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  cleanupObjectAfterWriter,
  lockObjectCleanupIntentsForWriter,
  reserveObjectCleanupIntent,
  retireOwedObjectDeletionsInTransaction,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { insertOwedObjectDeletion } from "@/api/lib/files/object-cleanup-intent-fence";
import { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import type { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { createFileKey, isDelayedByLegalHold } from "@/api/lib/files/utils";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  S3_OBJECT_WRITE_CERTAINTY,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import type { S3ObjectWriteCertainty } from "@/api/lib/s3";

const DELETE_TIMEOUT_MS = 10_000;

const REMOVAL_FAILED = failureSink({
  event: "desktop_edit.draft_file_removal_failed",
  expected: [],
});

type RemoveObjectOptions = {
  objectKey: string;
  organizationId: SafeId<"organization">;
};

/** Whether the object is gone. A removal that fails or waits stays owed. */
const removeObject = async ({
  objectKey,
  organizationId,
}: RemoveObjectOptions): Promise<boolean> => {
  const removed = Result.flatten(
    await Result.tryPromise({
      try: async () =>
        await deleteOrganizationFileWithSignal(
          objectKey,
          AbortSignal.timeout(DELETE_TIMEOUT_MS),
        ),
      catch: (cause) => cause,
    }),
  );
  if (Result.isError(removed) && !isDelayedByLegalHold(removed.error)) {
    observeFailure(removed.error, {
      sink: REMOVAL_FAILED,
      ctx: { organizationId },
    });
  }
  return Result.isOk(removed);
};

/** A stored draft no edit needs any more, with the removals recorded for it. */
export type OwedDraftFile = {
  objectKey: string;
  intentIds: readonly SafeId<"pendingUpload">[];
};

type RemoveOwedDraftFileOptions = OwedDraftFile & {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
};

/**
 * Removes the file now, once the transaction that recorded its removal has
 * committed. Whatever stops it here, the recorded removal is tried again.
 */
export const removeOwedDraftFile = async ({
  objectKey,
  intentIds,
  organizationId,
  safeDb,
}: RemoveOwedDraftFileOptions): Promise<void> => {
  if (!(await removeObject({ objectKey, organizationId }))) {
    return;
  }
  const retired = await safeDb(async (tx) => {
    await retireOwedObjectDeletionsInTransaction({ tx, intentIds });
  });
  if (Result.isError(retired)) {
    observeFailure(retired.error, {
      sink: REMOVAL_FAILED,
      ctx: { organizationId },
    });
  }
};

type DraftFileScope = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  mimeType: string;
};

/** A file of its own for one save, before any edit names it. */
export type NewDraftFile = {
  fileId: SafeId<"userFile">;
  objectKey: string;
  intentId: SafeId<"pendingUpload">;
  writeState: S3ObjectWriteCertainty;
};

type StoreDraftFileOptions = DraftFileScope & {
  bytes: Uint8Array;
  sha256Hex: string;
  /** Whether the edit has a saved text, which this one is to replace. */
  replacesSavedText: boolean;
  safeDb: SafeDb;
};

const writeDraftObject = async (
  {
    organizationId,
    mimeType,
    bytes,
    sha256Hex,
    replacesSavedText,
  }: StoreDraftFileOptions,
  { objectKey, intentId }: Pick<NewDraftFile, "objectKey" | "intentId">,
): Promise<
  Result<
    S3ObjectWriteCertainty,
    OrganizationFileUsageError | UnhandledException
  >
> => {
  const ownership = { type: "cleanup-intent", intent: intentId } as const;
  if (!isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")) {
    return await Result.tryPromise({
      try: async () =>
        await writeS3ObjectWithRetry(
          { contentType: mimeType, data: bytes, key: objectKey },
          ownership,
        ),
      catch: (cause) => new UnhandledException({ cause }),
    });
  }
  return await writeOrganizationFile({
    // For a moment both files are counted. A save that replaces a text must
    // not be refused for the bytes it is about to free.
    capacity: replacesSavedText ? "recorded" : "enforced",
    organizationId,
    objectKey,
    sizeBytes: bytes.byteLength,
    contentSha256Hex: sha256Hex,
    content: bytes,
    write: async ({ content, objectKey: key }) =>
      await writeS3ObjectWithRetry(
        { contentType: mimeType, data: content, key },
        ownership,
      ),
  });
};

/**
 * Stores the bytes in a new file, whose removal is recorded first: until an
 * edit names it, the file goes by itself, whatever happens to this process.
 */
export const storeDraftFile = async (
  options: StoreDraftFileOptions,
): Promise<
  Result<
    NewDraftFile,
    SafeDbError | OrganizationFileUsageError | UnhandledException
  >
> => {
  const { organizationId, workspaceId, mimeType, safeDb } = options;
  const fileId = createSafeId<"userFile">();
  const objectKey = createFileKey({
    fileId,
    mimeType,
    organizationId,
    workspaceId,
  });
  const reserved = await reserveObjectCleanupIntent({
    objectKey,
    organizationId,
    safeDb,
    workspaceId,
  });
  if (Result.isError(reserved)) {
    return Result.err(reserved.error);
  }
  const file = { fileId, objectKey, intentId: reserved.value };
  const written = await writeDraftObject(options, file);
  if (Result.isError(written)) {
    await discardDraftFile({
      file: { ...file, writeState: S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN },
      organizationId,
      safeDb,
    });
    return Result.err(written.error);
  }
  return Result.ok({ ...file, writeState: written.value });
};

type DiscardDraftFileOptions = {
  file: NewDraftFile;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
};

/**
 * Removes a file no edit took over. One that an edit names stays, also when
 * its transaction committed and only the answer was lost: its recorded removal
 * went with that commit.
 */
export const discardDraftFile = async ({
  file: { objectKey, intentId, writeState },
  organizationId,
  safeDb,
}: DiscardDraftFileOptions): Promise<void> => {
  const settled = await cleanupObjectAfterWriter({
    deleteObject: async () => await removeObject({ objectKey, organizationId }),
    intentId,
    safeDb,
    writeState,
  });
  if (Result.isError(settled)) {
    observeFailure(settled.error, {
      sink: REMOVAL_FAILED,
      ctx: { organizationId },
    });
  }
};

type TakeOverDraftFileOptions = DraftFileScope & {
  file: NewDraftFile;
  /** The file the edit named until now, and whether a text was saved in it. */
  replaced: { fileId: SafeId<"userFile">; sizeBytes: number | null };
};

/**
 * In the transaction in which the edit names the new file: its removal is
 * withdrawn, and the older file's is recorded. Fails when the cleanup already
 * took the new file, so that no edit names a file that is going.
 */
export const takeOverDraftFile = async (
  tx: Transaction,
  { file, replaced, ...scope }: TakeOverDraftFileOptions,
): Promise<OwedDraftFile | null> => {
  await lockObjectCleanupIntentsForWriter(tx, [file.intentId]);
  await retirePublishedObjectCleanupIntentsInTransaction({
    intentIds: [file.intentId],
    tx,
  });
  if (replaced.sizeBytes === null) {
    return null;
  }
  const id = createSafeId<"pendingUpload">();
  const objectKey = createFileKey({ ...scope, fileId: replaced.fileId });
  await insertOwedObjectDeletion(tx, {
    id,
    objectKey,
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
  });
  return { objectKey, intentIds: [id] };
};
