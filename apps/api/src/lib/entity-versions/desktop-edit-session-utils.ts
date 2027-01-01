import { and, eq, isNull, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";

import { desktopEditSessions, entityVersions, fields } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  desktopEditMimeTypeForFileType,
  sessionFileTypeForMimeType,
} from "@/api/lib/desktop-edit-file-types";
import type { EditSessionFileType } from "@/api/lib/desktop-edit-file-types";
import { createFileKey } from "@/api/lib/files/utils";
import { presignDownloadUrl } from "@/api/lib/s3-presign";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import type { SyntheticSessionAuthorityReader } from "@/api/lib/synthetic-principal/session-authority";

type DatabaseTransaction = Transaction;

type FileFieldContent = Extract<FieldContent, { type: "file" }>;
export type DesktopEditableFileContent = FileFieldContent;

type DocxFieldContent = FileFieldContent & {
  mimeType: typeof DOCX_MIME_TYPE;
};

type DesktopEditableFileTarget = {
  fileContent: FileFieldContent;
  fileType: EditSessionFileType;
};

type FileFieldEntry = {
  content: FieldContent;
  propertyId: SafeId<"property">;
};

export const lockDesktopEditTarget = async ({
  entityId,
  propertyId,
  tx,
  workspaceId,
}: {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  tx: DatabaseTransaction;
  workspaceId: SafeId<"workspace">;
}) => {
  const lockKey = `docx-edit:${workspaceId}:${entityId}:${propertyId}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
};

// The advisory-lock namespace is stable across rolling deployments. Folio's
// DOCX collaboration path and native desktop editing must keep contending on
// the same target lock while older API instances may still be running.
export const lockDocxEditTarget = lockDesktopEditTarget;

export const asDesktopEditableFileContent = (
  content: FieldContent,
): DesktopEditableFileTarget | null => {
  // An encrypted file opens nowhere an editor would write it back from.
  if (content.type !== "file" || content.encrypted) {
    return null;
  }

  const fileType = sessionFileTypeForMimeType(content.mimeType);
  if (fileType === null) {
    return null;
  }

  return {
    fileContent: content,
    fileType,
  };
};

export const asDocxFieldContent = (
  content: FieldContent,
): DocxFieldContent | null => {
  if (
    content.type !== "file" ||
    content.mimeType !== DOCX_MIME_TYPE ||
    content.encrypted
  ) {
    return null;
  }

  return {
    ...content,
    mimeType: DOCX_MIME_TYPE,
  };
};

const findDocxFieldForProperty = ({
  fieldEntries,
  propertyId,
}: {
  fieldEntries: FileFieldEntry[];
  propertyId: SafeId<"property">;
}) => {
  const targetField = fieldEntries.find(
    (field) => field.propertyId === propertyId,
  );

  if (!targetField) {
    return null;
  }

  const content = asDocxFieldContent(targetField.content);
  if (!content) {
    return null;
  }

  return content;
};

export const findDesktopEditableFileForProperty = ({
  fieldEntries,
  propertyId,
}: {
  fieldEntries: FileFieldEntry[];
  propertyId: SafeId<"property">;
}) => {
  const targetField = fieldEntries.find(
    (field) => field.propertyId === propertyId,
  );

  if (!targetField) {
    return null;
  }

  return asDesktopEditableFileContent(targetField.content);
};

export const readCurrentDesktopEditTarget = async ({
  entityId,
  propertyId,
  tx,
  workspaceId,
}: {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  tx: DatabaseTransaction;
  workspaceId: SafeId<"workspace">;
}) => {
  const entity = await tx.query.entities.findFirst({
    where: {
      id: { eq: entityId },
      workspaceId: { eq: workspaceId },
      kind: { eq: "document" },
      readOnly: { eq: false },
    },
    columns: {
      id: true,
    },
    with: {
      currentVersion: {
        columns: {
          id: true,
          versionNumber: true,
        },
        with: {
          fields: {
            columns: {
              content: true,
              propertyId: true,
            },
          },
        },
      },
    },
  });

  if (!entity?.currentVersion) {
    return null;
  }

  const target = findDesktopEditableFileForProperty({
    fieldEntries: entity.currentVersion.fields,
    propertyId,
  });

  if (!target) {
    return null;
  }

  return {
    baseVersionId: entity.currentVersion.id,
    baseVersionNumber: entity.currentVersion.versionNumber,
    ...target,
  };
};

export const readCurrentDocxTarget = async ({
  entityId,
  propertyId,
  tx,
  workspaceId,
}: {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  tx: DatabaseTransaction;
  workspaceId: SafeId<"workspace">;
}) => {
  // Read (not lock) the entity's current version to open a NEW session against.
  // An earlier revision took `entities` FOR UPDATE here to serialize a
  // new-session open with a concurrent version tombstone, but that held the
  // entity row lock across the rest of the open transaction — including the S3
  // presign at the end (a lock held across an external await). The race it
  // closed is byte-safe without the lock, so it is deliberately dropped:
  //
  //   - Resume chokepoint: readVersionDocxTarget (the only path that serves a
  //     base version's bytes to a resuming session) requires deletedAt IS NULL,
  //     so a session anchored to a tombstoned version can never re-download it.
  //   - Finalize divergence check: finalize refuses a base whose version is no
  //     longer current (currentVersionId !== baseVersionId), which a tombstone
  //     always makes true (delete-version promotes currentVersionId off the
  //     withdrawn row first), so a stranded session can never finalize.
  //
  // The only residual is a harmless stranded session row that those two guards
  // neutralize; delete-version's cancel sweep withdraws it whenever it observes
  // it. See issue #1139 for the lock-hierarchy discussion.
  const entity = await tx.query.entities.findFirst({
    where: {
      id: { eq: entityId },
      workspaceId: { eq: workspaceId },
    },
    columns: {
      id: true,
    },
    with: {
      currentVersion: {
        columns: {
          id: true,
          versionNumber: true,
        },
        with: {
          fields: {
            columns: {
              content: true,
              propertyId: true,
            },
          },
        },
      },
    },
  });

  if (!entity?.currentVersion) {
    return null;
  }

  const content = findDocxFieldForProperty({
    fieldEntries: entity.currentVersion.fields,
    propertyId,
  });

  if (!content) {
    return null;
  }

  return {
    baseVersionId: entity.currentVersion.id,
    baseVersionNumber: entity.currentVersion.versionNumber,
    fileContent: content,
  };
};

export const readVersionDocxTarget = async ({
  entityVersionId,
  propertyId,
  tx,
  workspaceId,
}: {
  entityVersionId: SafeId<"entityVersion">;
  propertyId: SafeId<"property">;
  tx: Pick<DatabaseTransaction, "select">;
  workspaceId: SafeId<"workspace">;
}) => {
  // Class guard: join to entity_versions and require a live (non-tombstoned)
  // base version. This is the single chokepoint that serves a base version's
  // bytes to a resuming desktop edit session, so a tombstoned version can never
  // be downloaded here regardless of session state — even if a future tombstone
  // writer forgets to close the sessions that reference it.
  const rows = await tx
    .select({
      content: fields.content,
    })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      and(
        eq(fields.entityVersionId, entityVersionId),
        eq(fields.propertyId, propertyId),
        eq(fields.workspaceId, workspaceId),
        isNull(entityVersions.deletedAt),
      ),
    )
    .limit(1);

  const row = rows.at(0);
  if (!row) {
    return null;
  }

  return asDocxFieldContent(row.content);
};

export const readVersionDesktopEditTarget = async ({
  entityVersionId,
  fileType,
  propertyId,
  tx,
  workspaceId,
}: {
  entityVersionId: SafeId<"entityVersion">;
  fileType: EditSessionFileType;
  propertyId: SafeId<"property">;
  tx: DatabaseTransaction;
  workspaceId: SafeId<"workspace">;
}) => {
  const rows = await tx
    .select({
      content: fields.content,
    })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      and(
        eq(fields.entityVersionId, entityVersionId),
        eq(fields.propertyId, propertyId),
        eq(fields.workspaceId, workspaceId),
        isNull(entityVersions.deletedAt),
      ),
    )
    .limit(1);

  const row = rows.at(0);
  if (!row) {
    return null;
  }

  const target = asDesktopEditableFileContent(row.content);
  if (!target || target.fileType !== fileType) {
    return null;
  }

  return target;
};

export const presignDocxFieldDownload = async ({
  readSessionAuthority,
  fileContent,
  organizationId,
  source,
  userId,
  workspaceId,
}: {
  readSessionAuthority: SyntheticSessionAuthorityReader;
  fileContent: DocxFieldContent;
  organizationId: SafeId<"organization">;
  source: SignedDownloadSource;
  userId: SafeId<"user"> | null;
  workspaceId: SafeId<"workspace">;
}) =>
  await presignDownloadUrl(
    createFileKey({
      fileId: fileContent.id,
      mimeType: fileContent.mimeType,
      organizationId,
      workspaceId,
    }),
    {
      userId,
      expiresIn: 900,
      source,
      readSessionAuthority,
      fileName: fileContent.fileName,
      scope: { organizationId, workspaceId },
    },
  );

export const presignDocxDownloadFromFileId = async ({
  readSessionAuthority,
  fileId,
  fileName,
  organizationId,
  source,
  userId,
  workspaceId,
}: {
  readSessionAuthority: SyntheticSessionAuthorityReader;
  fileId: string;
  fileName: string;
  organizationId: SafeId<"organization">;
  source: SignedDownloadSource;
  userId: SafeId<"user"> | null;
  workspaceId: SafeId<"workspace">;
}) =>
  await presignDownloadUrl(
    createFileKey({
      fileId,
      mimeType: DOCX_MIME_TYPE,
      organizationId,
      workspaceId,
    }),
    {
      userId,
      expiresIn: 900,
      source,
      readSessionAuthority,
      fileName,
      scope: { organizationId, workspaceId },
    },
  );

export const presignDesktopEditFileDownload = async ({
  readSessionAuthority,
  fileTarget,
  organizationId,
  source,
  userId,
  workspaceId,
}: {
  readSessionAuthority: SyntheticSessionAuthorityReader;
  fileTarget: DesktopEditableFileTarget;
  organizationId: SafeId<"organization">;
  source: SignedDownloadSource;
  userId: SafeId<"user"> | null;
  workspaceId: SafeId<"workspace">;
}) =>
  await presignDownloadUrl(
    createFileKey({
      fileId: fileTarget.fileContent.id,
      mimeType: fileTarget.fileContent.mimeType,
      organizationId,
      workspaceId,
    }),
    {
      userId,
      expiresIn: 900,
      source,
      readSessionAuthority,
      fileName: fileTarget.fileContent.fileName,
      scope: { organizationId, workspaceId },
    },
  );

const DRAFT_LINK_LIFETIME_SECONDS = 900;
/** For a download that begins as its link ends, and for clocks that differ. */
const DRAFT_LINK_MARGIN_SECONDS = 60;

type GiveOutDraftLinkOptions = {
  readSessionAuthority: SyntheticSessionAuthorityReader;
  organizationId: SafeId<"organization">;
  session: Pick<
    typeof desktopEditSessions.$inferSelect,
    "id" | "checkpointFileId" | "fileName" | "fileType"
  >;
  source: SignedDownloadSource;
  userId: SafeId<"user"> | null;
  workspaceId: SafeId<"workspace">;
};

/**
 * A link to the saved text of an open edit, for a caller that holds the edit's
 * row. Whoever gets it loads the file later and without that lock, so the edit
 * keeps until when the link is good, and a save waits that long to remove the
 * file. The later of two links counts.
 */
export const giveOutDraftLink = async (
  tx: Transaction,
  {
    readSessionAuthority,
    organizationId,
    session: { id, checkpointFileId, fileName, fileType },
    source,
    userId,
    workspaceId,
  }: GiveOutDraftLinkOptions,
): Promise<string> => {
  const seconds = DRAFT_LINK_LIFETIME_SECONDS + DRAFT_LINK_MARGIN_SECONDS;
  // audit: skip - the audited opening gives out the link.
  await tx
    .update(desktopEditSessions)
    .set({
      checkpointLinkExpiresAt: sql`GREATEST(${desktopEditSessions.checkpointLinkExpiresAt}, clock_timestamp() + ${seconds} * interval '1 second')`,
    })
    .where(
      and(
        eq(desktopEditSessions.id, id),
        eq(desktopEditSessions.workspaceId, workspaceId),
      ),
    );
  return await presignDownloadUrl(
    createFileKey({
      fileId: checkpointFileId,
      mimeType: desktopEditMimeTypeForFileType(fileType),
      organizationId,
      workspaceId,
    }),
    {
      userId,
      expiresIn: DRAFT_LINK_LIFETIME_SECONDS,
      source,
      readSessionAuthority,
      fileName,
      scope: { organizationId, workspaceId },
    },
  );
};
