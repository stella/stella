import { Result, TaggedError, UnhandledException } from "better-result";
import { and, eq, gt, inArray, sql } from "drizzle-orm";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  bufferObjectCleanupIntents,
  desktopEditSessions,
} from "@/api/db/schema";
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
import { objectNeededByEdit } from "@/api/lib/entities/retained-drafts";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import { insertReplacedDraftRemoval } from "@/api/lib/files/object-cleanup-intent-fence";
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

type KeepWhileLinkedOptions = {
  sessionId: SafeId<"desktopEditSession">;
  file: OwedDraftFile;
};

/**
 * In the transaction that ends an edit: answers its file if it can go at once.
 * With a good link its recorded removal is moved to when the link runs out.
 */
export const keepWhileLinked = async (
  tx: Transaction,
  { sessionId, file }: KeepWhileLinkedOptions,
): Promise<OwedDraftFile | null> => {
  // audit: skip - the audited end of the edit owns the removal of its file.
  const waiting = await tx
    .update(bufferObjectCleanupIntents)
    .set({ nextAttemptAt: desktopEditSessions.checkpointLinkExpiresAt })
    .from(desktopEditSessions)
    .where(
      and(
        inArray(bufferObjectCleanupIntents.id, [...file.intentIds]),
        eq(desktopEditSessions.id, sessionId),
        gt(desktopEditSessions.checkpointLinkExpiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning({ id: bufferObjectCleanupIntents.id });
  return waiting.length === 0 ? file : null;
};

type RemoveOwedDraftFileOptions = OwedDraftFile & {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  safeDb: SafeDb;
};

/**
 * Removes the file now, once the transaction that recorded its removal has
 * committed. Whatever stops it here, the recorded removal is tried again. An
 * edit is asked about right before, a hold by the deletion itself; a version
 * never names a draft's file, because finishing copies it to a new one.
 */
export const removeOwedDraftFile = async ({
  objectKey,
  intentIds,
  organizationId,
  workspaceId,
  safeDb,
}: RemoveOwedDraftFileOptions): Promise<void> => {
  const owed = await safeDb(
    async (tx) =>
      await tx
        .select({
          isNeeded: objectNeededByEdit({
            objectKey: sql`${objectKey}::text`,
            workspaceId: sql`${workspaceId}::uuid`,
          }),
        })
        .from(bufferObjectCleanupIntents)
        .where(inArray(bufferObjectCleanupIntents.id, [...intentIds]))
        .limit(intentIds.length),
  );
  if (Result.isError(owed)) {
    observeFailure(owed.error, {
      sink: REMOVAL_FAILED,
      ctx: { organizationId },
    });
    return;
  }
  // Without a record the cleanup has removed the file already.
  if (owed.value.length === 0 || owed.value.some(({ isNeeded }) => isNeeded)) {
    return;
  }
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

/**
 * A file of its own for one save, before any edit names it. No upload of it is
 * still on its way: one that arrived after a later save removed the file would
 * bring it back for good.
 */
export type NewDraftFile = {
  fileId: SafeId<"userFile">;
  objectKey: string;
  intentId: SafeId<"pendingUpload">;
};

class DraftUploadUncertainError extends TaggedError(
  "DraftUploadUncertainError",
)<{ message: string }> {}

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
  { objectKey, intentId }: NewDraftFile,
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

type StoreDraftFileError =
  | SafeDbError
  | OrganizationFileUsageError
  | UnhandledException
  | DraftUploadUncertainError;

/** One upload under a new name. Null when an attempt may still arrive. */
const uploadDraftFile = async (
  options: StoreDraftFileOptions,
): Promise<Result<NewDraftFile | null, StoreDraftFileError>> => {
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
  if (
    Result.isOk(written) &&
    written.value === S3_OBJECT_WRITE_CERTAINTY.CONFIRMED
  ) {
    return Result.ok(file);
  }
  await discardDraftFile({
    file,
    organizationId,
    safeDb,
    writeState: S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN,
  });
  return written.map(() => null);
};

/**
 * Stores the bytes in a new file, whose removal is recorded first: until an
 * edit names it, the file goes by itself, whatever happens to this process.
 * An upload that succeeded only when repeated is made once more, under another
 * name.
 */
export const storeDraftFile = async (
  options: StoreDraftFileOptions,
): Promise<Result<NewDraftFile, StoreDraftFileError>> => {
  const first = await uploadDraftFile(options);
  const uploaded =
    Result.isOk(first) && first.value === null
      ? await uploadDraftFile(options)
      : first;
  return Result.andThen(uploaded, (file) =>
    file === null
      ? Result.err(
          new DraftUploadUncertainError({
            message: "No upload of the draft was certain to be complete",
          }),
        )
      : Result.ok(file),
  );
};

type DiscardDraftFileOptions = {
  file: NewDraftFile;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  writeState?: S3ObjectWriteCertainty;
};

/**
 * Removes a file whose save was refused. After an upload that may still
 * arrive, the recorded removal stays and is repeated for hours, far longer
 * than an upload can take.
 */
export const discardDraftFile = async ({
  file: { objectKey, intentId },
  organizationId,
  safeDb,
  writeState = S3_OBJECT_WRITE_CERTAINTY.CONFIRMED,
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
  replaced: {
    /** The file the edit named until now. */
    fileId: SafeId<"userFile">;
    /** Null when no text was saved in it. */
    sizeBytes: number | null;
    /** Until when a link given out for it is good; null when none is. */
    linkedUntil: Date | null;
  };
};

/**
 * In the transaction in which the edit names the new file: its removal is
 * withdrawn, and the older file's is recorded. Fails when the cleanup already
 * took the new file, so that no edit names a file that is going. Answers the
 * older file if it can go at once; one with a good link is left to the cleanup.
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
  await insertReplacedDraftRemoval(tx, {
    id,
    nextAttemptAt: replaced.linkedUntil ?? undefined,
    objectKey,
    organizationId: scope.organizationId,
    workspaceId: scope.workspaceId,
  });
  return replaced.linkedUntil ? null : { objectKey, intentIds: [id] };
};
