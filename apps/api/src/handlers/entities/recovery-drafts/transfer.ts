import { panic } from "better-result";
import { and, asc, eq, inArray } from "drizzle-orm";

import { desktopEditSessions as drafts, properties } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { FileCopySource } from "@/api/handlers/entities/copy-utils";
import type { SafeId } from "@/api/lib/branded-types";
import { desktopEditMimeTypeForFileType } from "@/api/lib/desktop-edit-file-types";
import { editOnDocument } from "@/api/lib/desktop-edit-session-predicates";
import { retainedRecoveryDraft } from "@/api/lib/entities/retained-drafts";
import { createFileKey } from "@/api/lib/file-key";
import type { MintedFileId } from "@/api/lib/files/file-object-ids";
import { brandPersistedUserFileId } from "@/api/lib/safe-id-boundaries";
import { scheduleDesktopEditCheckpointCleanup } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";

type DocumentsScope = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityIds: SafeId<"entity">[];
};

/** The drafts of these documents that are kept for recovery. */
export const readRetainedRecoveryDrafts = async ({
  tx,
  workspaceId,
  entityIds,
}: DocumentsScope) => {
  const rows = await tx
    .select({
      id: drafts.id,
      entityId: drafts.entityId,
      propertyId: drafts.propertyId,
      /** Null when the column was removed from the matter. */
      columnName: properties.name,
      baseVersionId: drafts.baseVersionId,
      checkpointFileId: drafts.checkpointFileId,
      checkpointSizeBytes: drafts.checkpointSizeBytes,
      fileType: drafts.fileType,
      closedAt: drafts.closedAt,
    })
    .from(drafts)
    .leftJoin(
      properties,
      and(
        eq(properties.id, drafts.propertyId),
        eq(properties.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        eq(drafts.workspaceId, workspaceId),
        inArray(drafts.entityId, entityIds),
        retainedRecoveryDraft(),
      ),
    )
    // SAFETY: only drafts closed within the retention window of the documents
    // one transfer names, and a draft left out by a cap would be lost.
    // oxlint-disable-next-line require-query-limit/require-query-limit -- every retained draft must travel; see SAFETY above
    .orderBy(asc(drafts.id));
  return rows.flatMap((row) => {
    const draft = editOnDocument(row);
    return draft ? [draft] : [];
  });
};

export type RetainedRecoveryDraft = Awaited<
  ReturnType<typeof readRetainedRecoveryDrafts>
>[number];

/** Whether the drafts read before a transfer are still all there are. */
export const sameRecoveryDrafts = (
  before: readonly RetainedRecoveryDraft[],
  now: readonly RetainedRecoveryDraft[],
) =>
  before.length === now.length &&
  before.every(
    ({ id, checkpointFileId }, index) =>
      now[index]?.id === id && now[index].checkpointFileId === checkpointFileId,
  );

type RecoveryDraftFileSourcesOptions = {
  recoveryDrafts: readonly RetainedRecoveryDraft[];
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/** The stored files a move copies along with the document's own. */
export const recoveryDraftFileSources = ({
  recoveryDrafts,
  organizationId,
  workspaceId,
}: RecoveryDraftFileSourcesOptions): FileCopySource[] =>
  recoveryDrafts.map(({ entityId, checkpointFileId, fileType }) => {
    const mimeType = desktopEditMimeTypeForFileType(fileType);
    return {
      sourceEntityId: entityId,
      sourceFileId: checkpointFileId,
      mimeType,
      sourceKey: createFileKey({
        organizationId,
        workspaceId,
        fileId: checkpointFileId,
        mimeType,
      }),
    };
  });

type CarryRecoveryDraftsOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  targetWorkspaceId: SafeId<"workspace">;
  recoveryDrafts: readonly RetainedRecoveryDraft[];
  files: readonly { sourceFileId: string; newFileId: MintedFileId }[];
  entityIds: ReadonlyMap<SafeId<"entity">, SafeId<"entity">>;
  versionIds: ReadonlyMap<SafeId<"entityVersion">, SafeId<"entityVersion">>;
  propertyIds: ReadonlyMap<SafeId<"property">, SafeId<"property">>;
};

/**
 * Attach the drafts to the moved document before its source rows go. Who may
 * recover one is decided where the document now is, and it ends when it would
 * have: the copied file gets the original end date, and the file left behind
 * keeps the clean-up already scheduled for it.
 */
export const carryRecoveryDrafts = async ({
  tx,
  organizationId,
  targetWorkspaceId,
  recoveryDrafts,
  files,
  entityIds,
  versionIds,
  propertyIds,
}: CarryRecoveryDraftsOptions): Promise<void> => {
  for (const draft of recoveryDrafts) {
    const checkpointFileId = brandPersistedUserFileId(
      files.find(({ sourceFileId }) => sourceFileId === draft.checkpointFileId)
        ?.newFileId ?? panic("A carried draft's file was not copied"),
    );
    // db-await-in-loop: a document has at most a handful of drafts, each with its own target ids
    // audit: skip - the audited move owns the rows it carries.
    await tx
      .update(drafts)
      .set({
        workspaceId: targetWorkspaceId,
        entityId:
          entityIds.get(draft.entityId) ??
          panic("A carried draft's document was not moved"),
        propertyId:
          propertyIds.get(draft.propertyId) ??
          panic("A carried draft's column has no counterpart"),
        baseVersionId:
          versionIds.get(draft.baseVersionId) ??
          panic("A carried draft's version was not moved"),
        checkpointFileId,
      })
      .where(eq(drafts.id, draft.id));
    // db-await-in-loop: each draft keeps its own end date
    await scheduleDesktopEditCheckpointCleanup(tx, {
      now: draft.closedAt ?? panic("A draft kept for recovery is closed"),
      sessions: [
        {
          checkpointFileId,
          checkpointSizeBytes: draft.checkpointSizeBytes,
          fileType: draft.fileType,
          organizationId,
          workspaceId: targetWorkspaceId,
        },
      ],
    });
  }
};
