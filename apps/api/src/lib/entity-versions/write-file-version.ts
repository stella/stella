import { panic } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";

import { allOf } from "@/api/db/predicates";
import {
  cellMetadata,
  desktopEditSessions,
  entities,
  entityVersions,
  fields,
  fileChatThreads,
  folioCollabRooms,
  properties,
  workspaces,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import {
  liveDesktopEditSessionPredicates,
  resumableEditSession,
} from "@/api/lib/desktop-edit-session-predicates";
import type { DocumentSource } from "@/api/lib/document-source";
import { authorizeBufferWrite } from "@/api/lib/entities/buffer-write-authority";
import type { BufferWriteAuthority } from "@/api/lib/entities/buffer-write-authority";
import type { FileProvenance } from "@/api/lib/entities/create-from-buffer";
import {
  keepDocumentName,
  readDocumentFile,
} from "@/api/lib/entities/document-file-name";
import { lockDesktopEditTarget } from "@/api/lib/entity-versions/desktop-edit-session-utils";
import { CARRIED_FIELD_COLUMNS } from "@/api/lib/entity-versions/field-clone-policy";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import type {
  LinkedWriteClearance,
  LinkedWriteConfirmOptions,
} from "@/api/lib/entity-versions/linked-write";
import {
  buildVersionStamp,
  cloneFieldsForRevision,
  nextEntityVersionNumber,
} from "@/api/lib/entity-versions/version-utils";
import type { FileEncryption } from "@/api/lib/files/detect-file-encryption";
import { fileContentWithMintedObject } from "@/api/lib/files/file-object-ids";
import type { MintedFileId } from "@/api/lib/files/file-object-ids";
import { pdfDerivativeStateForFile } from "@/api/lib/files/gotenberg";
import { thumbnailDerivativeStateForFile } from "@/api/lib/files/image-derivative";
import { FOLIO_COLLAB_ROOM_ACTIVITY_TIMEOUT_MS } from "@/api/lib/folio-collab-room-contract";
import {
  decideFolioCollabRoomsOnReplace,
  lockDocumentFolioCollabRooms,
  moveSavedFolioCollabRooms,
} from "@/api/lib/folio-collab-rooms";
import type { SavedFolioCollabRoom } from "@/api/lib/folio-collab-rooms";

export type FileVersionWritePolicy =
  | {
      type: "replace-current-file";
      expectedPropertyId?: SafeId<"property"> | undefined;
      /**
       * `keep-current`: a file with the current version's bytes makes no
       * version, and the answer names the current one. For a write that may
       * be repeated or sent twice at once.
       */
      sameBytes?: "new-version" | "keep-current" | undefined;
    }
  | {
      /**
       * An edit of a file someone opened. It replaces that file, in its own
       * file column, and only while no newer one stands there; sending the
       * stored bytes again makes no version.
       */
      type: "replace-opened-file";
      openedFieldId: SafeId<"field">;
    }
  | {
      type: "edit-document-properties";
      expectedCurrentVersionId: SafeId<"entityVersion">;
      filePropertyId: SafeId<"property">;
    }
  | {
      type: "replace-current-file-from-version";
      /** A staged upload supplies its own name, unlike an in-place edit. */
      uploaded?: true;
      expectedPropertyId?: SafeId<"property"> | undefined;
      expectedCurrentVersionId: SafeId<"entityVersion">;
    }
  | {
      type: "append-derived-file-from-version";
      comparisonVersionId: SafeId<"entityVersion">;
      expectedCurrentVersionId: SafeId<"entityVersion">;
      sourceVersionId: SafeId<"entityVersion">;
      filePropertyId: SafeId<"property">;
    }
  | {
      type: "automatic-docx-edit";
      expectedCurrentVersionId: SafeId<"entityVersion">;
      filePropertyId: SafeId<"property">;
      replacedFileFieldId: SafeId<"field">;
      /**
       * From `clearLinkedAgentWrite`: a synced document's SharePoint file
       * took the edit first, or the document has no synced link.
       */
      linkedWrite: LinkedWriteClearance;
    }
  | {
      /**
       * A linked document taking its remote file's newer bytes in the
       * background. Replaces the file property of the version the caller
       * read, and never lands while the document is open for editing.
       */
      type: "linked-file-pull";
      expectedCurrentVersionId: SafeId<"entityVersion">;
      filePropertyId: SafeId<"property">;
    }
  | {
      type: "collaboration-room-publish";
      expectedCurrentVersionId: SafeId<"entityVersion">;
      filePropertyId: SafeId<"property">;
    }
  | {
      type: "pdf-signature";
      expectedCurrentVersionId: SafeId<"entityVersion">;
      filePropertyId: SafeId<"property">;
    };

export type WriteFileVersionResult =
  | {
      status: "replayed";
      entityVersionId: SafeId<"entityVersion">;
      fieldId: SafeId<"field">;
      filePropertyId: SafeId<"property">;
      fileName: string;
      versionNumber: number;
    }
  | {
      status: "ok";
      entityVersionId: SafeId<"entityVersion">;
      fieldId: SafeId<"field">;
      filePropertyId: SafeId<"property">;
      /** The name the file is stored under: the document's, for its own file. */
      fileName: string;
      versionNumber: number;
    }
  | {
      status:
        | "current-version-not-found"
        | "current-version-changed"
        | "edit-session-open"
        | "entity-not-found"
        | "entity-read-only"
        | "external-link-changed"
        | "missing-file-field"
        | "source-version-not-found"
        | "target-file-not-found"
        | "unsaved-shared-edit"
        | "workspace-not-active";
    };

type WriteFileVersionInput = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  entityVersionId: SafeId<"entityVersion">;
  fieldId: SafeId<"field">;
  fileId: MintedFileId;
  fileName: string;
  mimeType: string;
  /** From `detect-file-encryption.ts`; the new bytes decide it, not the old version. */
  encryption: FileEncryption;
  sizeBytes: number;
  sha256Hex: string;
  source: DocumentSource | null;
  /** The stored file the bytes were copied from; recorded on the audit event. */
  provenance?: FileProvenance | undefined;
  scanWarnings?: string[] | undefined;
  versionMetadata?:
    | {
        collaborationContributorUserIds?: string[] | undefined;
        description?: string | undefined;
        label?: string | undefined;
      }
    | undefined;
  writePolicy: FileVersionWritePolicy;
  /**
   * From `readSavedFolioCollabRooms`, before the transaction: the shared
   * edits that move on with the new version. Empty when the version replaces
   * no file of the document or is a shared edit's own.
   */
  savedRooms: readonly SavedFolioCollabRoom[];
  /**
   * Required: a delayed member action rechecks its authority here, first in
   * the transaction, before the document and matter locks below. `afterWrite`
   * runs after those locks and must take no authority lock.
   */
  authority: BufferWriteAuthority;
  afterWrite?:
    | ((
        result: Extract<WriteFileVersionResult, { status: "ok" }>,
      ) => Promise<void>)
    | undefined;
};

const hasOpenDesktopEditSession = async ({
  tx,
  workspaceId,
  entityId,
  filePropertyId,
}: {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  filePropertyId: SafeId<"property">;
}): Promise<boolean> => {
  const now = new Date();
  const liveDesktopSessions = await tx
    .select({ id: desktopEditSessions.id })
    .from(desktopEditSessions)
    .where(
      allOf([
        eq(desktopEditSessions.entityId, entityId),
        eq(desktopEditSessions.propertyId, filePropertyId),
        eq(desktopEditSessions.workspaceId, workspaceId),
        ...liveDesktopEditSessionPredicates(now),
      ]),
    )
    .limit(1);
  return liveDesktopSessions.at(0) !== undefined;
};

export const hasOpenDocxEditSession = async ({
  tx,
  workspaceId,
  entityId,
  filePropertyId,
}: {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  filePropertyId: SafeId<"property">;
}): Promise<boolean> => {
  if (
    await hasOpenDesktopEditSession({
      tx,
      workspaceId,
      entityId,
      filePropertyId,
    })
  ) {
    return true;
  }

  const activeCollabRooms = await tx
    .select({ id: folioCollabRooms.id })
    .from(folioCollabRooms)
    .where(
      and(
        eq(folioCollabRooms.entityId, entityId),
        eq(folioCollabRooms.propertyId, filePropertyId),
        eq(folioCollabRooms.workspaceId, workspaceId),
        sql`${folioCollabRooms.lastActivityAt} > now() - (${FOLIO_COLLAB_ROOM_ACTIVITY_TIMEOUT_MS} * interval '1 millisecond')`,
      ),
    )
    .limit(1);
  return activeCollabRooms.at(0) !== undefined;
};

const FILE_PROPERTY_LOCK = {
  "replace-current-file": "none",
  "replace-opened-file": "none",
  "edit-document-properties": "update",
  "replace-current-file-from-version": "none",
  "append-derived-file-from-version": "source",
  "automatic-docx-edit": "update",
  "linked-file-pull": "update",
  "collaboration-room-publish": "update",
  "pdf-signature": "update",
} as const satisfies Record<
  FileVersionWritePolicy["type"],
  "none" | "source" | "update"
>;

/**
 * Whether the version replaces a file outside the document's shared edits,
 * which it must then refuse for or move on with. A comparison is stored next
 * to the current version, and a shared edit's own version moves its room.
 */
export const REPLACES_OUTSIDE_SHARED_EDITS = {
  "replace-current-file": true,
  "replace-opened-file": true,
  "edit-document-properties": true,
  "replace-current-file-from-version": true,
  "append-derived-file-from-version": false,
  "automatic-docx-edit": true,
  "linked-file-pull": true,
  "collaboration-room-publish": false,
  "pdf-signature": true,
} as const satisfies Record<FileVersionWritePolicy["type"], boolean>;

const SHARED_EDIT_REFUSAL_STATUS = {
  editing: "edit-session-open",
  unsaved: "unsaved-shared-edit",
} as const;

type WriteTarget = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  writePolicy: FileVersionWritePolicy;
};

/**
 * Between the matter and the document, the order of a restored version. The
 * named file's edit lock orders the write with an editor opening that file.
 */
const lockReplacedRooms = async ({
  tx,
  workspaceId,
  entityId,
  writePolicy,
}: WriteTarget) =>
  REPLACES_OUTSIDE_SHARED_EDITS[writePolicy.type]
    ? await lockDocumentFolioCollabRooms(tx, {
        workspaceId,
        entityId,
        filePropertyId:
          "filePropertyId" in writePolicy
            ? writePolicy.filePropertyId
            : undefined,
      })
    : [];

/** Whether an editor holds open the one file the version names. */
const isHeldOpen = async ({
  tx,
  workspaceId,
  entityId,
  writePolicy,
}: WriteTarget): Promise<boolean> => {
  switch (writePolicy.type) {
    case "replace-current-file":
    case "replace-opened-file":
    case "replace-current-file-from-version":
    case "append-derived-file-from-version": {
      return false;
    }
    // A metadata edit rewrites the stored bytes. The target lock acquired
    // by lockReplacedRooms serializes this check with opening an editor.
    // Even an expired browser draft can still publish its checkpoint.
    case "edit-document-properties": {
      const [session] = await tx
        .select({ id: desktopEditSessions.id })
        .from(desktopEditSessions)
        .where(
          allOf([
            eq(desktopEditSessions.entityId, entityId),
            eq(desktopEditSessions.propertyId, writePolicy.filePropertyId),
            eq(desktopEditSessions.workspaceId, workspaceId),
            ...resumableEditSession(new Date()),
          ]),
        )
        .limit(1);
      return session !== undefined;
    }
    // Both replace a file an editor may hold open.
    case "automatic-docx-edit":
    case "linked-file-pull": {
      return await hasOpenDocxEditSession({
        tx,
        workspaceId,
        entityId,
        filePropertyId: writePolicy.filePropertyId,
      });
    }
    // A signed PDF and a published collaboration snapshot both replace one
    // named file property from a pinned base, and both must not land while a
    // desktop session holds that file open.
    case "collaboration-room-publish":
    case "pdf-signature": {
      await lockDesktopEditTarget({
        entityId,
        propertyId: writePolicy.filePropertyId,
        tx,
        workspaceId,
      });
      return await hasOpenDesktopEditSession({
        tx,
        workspaceId,
        entityId,
        filePropertyId: writePolicy.filePropertyId,
      });
    }
    default: {
      writePolicy satisfies never;
      return panic(`Unhandled write policy: ${String(writePolicy)}`);
    }
  }
};

const isAutomaticRoomPublication = (
  writePolicy: FileVersionWritePolicy,
  metadata: WriteFileVersionInput["versionMetadata"],
) =>
  writePolicy.type === "collaboration-room-publish" &&
  (metadata === undefined ||
    (metadata.label === undefined && metadata.description === undefined));

/** Whether the caller asked for no second version of the current bytes. */
export const keepsCurrentBytes = (
  writePolicy: FileVersionWritePolicy,
): boolean =>
  writePolicy.type === "replace-current-file" &&
  writePolicy.sameBytes === "keep-current";

/** Whether a file with the current version's bytes answers with that version. */
const keepsSameBytes = (
  writePolicy: FileVersionWritePolicy,
  metadata: WriteFileVersionInput["versionMetadata"],
) =>
  isAutomaticRoomPublication(writePolicy, metadata) ||
  writePolicy.type === "replace-opened-file" ||
  keepsCurrentBytes(writePolicy);

type ComparisonReplayResult =
  | Extract<WriteFileVersionResult, { status: "replayed" }>
  | { status: "target-file-not-found" };

type ComparisonReplayOptions = {
  tx: Transaction;
  entityId: SafeId<"entity">;
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
  writePolicy: Extract<
    FileVersionWritePolicy,
    { type: "append-derived-file-from-version" }
  >;
};

const replayExistingComparisonVersion = async ({
  tx,
  entityId,
  workspaceId,
  entityVersionId,
  writePolicy,
}: ComparisonReplayOptions): Promise<ComparisonReplayResult | undefined> => {
  if (entityVersionId !== writePolicy.comparisonVersionId) {
    panic("Derived comparison must use its deterministic version identity");
  }
  const existing = await tx.query.entityVersions.findFirst({
    where: {
      id: { eq: entityVersionId },
      entityId: { eq: entityId },
      workspaceId: { eq: workspaceId },
    },
    columns: { id: true, versionNumber: true, deletedAt: true },
    with: {
      fields: {
        where: { propertyId: { eq: writePolicy.filePropertyId } },
        columns: { id: true, content: true },
        limit: 1,
      },
    },
  });
  if (!existing) {
    return undefined;
  }
  const existingField = existing.fields.at(0);
  if (existing.deletedAt !== null || existingField?.content.type !== "file") {
    return { status: "target-file-not-found" };
  }
  return {
    status: "replayed",
    entityVersionId: existing.id,
    fieldId: existingField.id,
    filePropertyId: writePolicy.filePropertyId,
    fileName: existingField.content.fileName,
    versionNumber: existing.versionNumber,
  };
};

type LockFileVersionParentsOptions = Pick<
  WriteFileVersionInput,
  "tx" | "organizationId" | "workspaceId"
> & { mode: "key share" | "update" };

// Every mode reads the workspace status under its lock: archiving takes the
// row FOR UPDATE, so the status cannot change before this write commits.
const lockFileVersionParents = async ({
  tx,
  organizationId,
  workspaceId,
  mode,
}: LockFileVersionParentsOptions) => {
  const workspaceLock = await withAggregateRowQuery({
    tx,
    aggregate: "workspace",
    id: { id: workspaceId, organizationId },
    mode,
    select: (lockTx) =>
      lockTx
        .select({
          id: workspaces.id,
          organizationId: workspaces.organizationId,
          reference: workspaces.reference,
          status: workspaces.status,
        })
        .from(workspaces),
  });
  return workspaceLock.rows.at(0) ?? null;
};

type LinkedWriteConfirmation = Omit<
  LinkedWriteConfirmOptions,
  "expectedCurrentVersionId"
>;

/**
 * Whether the write still stands against the document's SharePoint link:
 * an automatic edit confirms its clearance; other writes carry none.
 */
const linkedWriteStands = async (
  writePolicy: FileVersionWritePolicy,
  confirmation: LinkedWriteConfirmation,
): Promise<boolean> =>
  writePolicy.type !== "automatic-docx-edit" ||
  (await writePolicy.linkedWrite.confirm({
    ...confirmation,
    expectedCurrentVersionId: writePolicy.expectedCurrentVersionId,
  }));

/** Where a version's bytes came from, as its audit entry records it. */
const versionOrigin = ({
  provenance,
  source,
}: Pick<WriteFileVersionInput, "provenance" | "source">) => ({
  ...(source !== null && { source }),
  ...(provenance !== undefined && { provenance }),
});

type RevisionFileField = {
  id: SafeId<"field">;
  propertyId: SafeId<"property">;
  content: FieldContent;
};

type TargetedWritePolicy = Extract<
  FileVersionWritePolicy,
  { filePropertyId: SafeId<"property"> }
>;

/** Whether `candidate` holds the file a policy with a file column replaces. */
const isTargetedFileField = (
  candidate: RevisionFileField,
  writePolicy: TargetedWritePolicy,
): boolean =>
  candidate.propertyId === writePolicy.filePropertyId &&
  (writePolicy.type !== "automatic-docx-edit" ||
    candidate.id === writePolicy.replacedFileFieldId) &&
  candidate.content.type === "file" &&
  (writePolicy.type !== "append-derived-file-from-version" ||
    candidate.content.mimeType === DOCX_MIME_TYPE);

/** A recovery upload may replace the main file only in its original column. */
const mainFileMoved = (
  writePolicy: FileVersionWritePolicy,
  fileField: RevisionFileField | undefined,
): boolean =>
  (writePolicy.type === "replace-current-file" ||
    writePolicy.type === "replace-current-file-from-version") &&
  writePolicy.expectedPropertyId !== undefined &&
  writePolicy.expectedPropertyId !== fileField?.propertyId;

type FindDocumentFileFieldOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityVersionId: SafeId<"entityVersion">;
};

type ReadOpenedFileOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  openedFieldId: SafeId<"field">;
};

/** The file someone opened, by its field in whichever version they read. */
const readOpenedFile = async ({
  tx,
  workspaceId,
  entityId,
  openedFieldId,
}: ReadOpenedFileOptions) =>
  await tx
    .select({ propertyId: fields.propertyId, content: fields.content })
    .from(fields)
    .innerJoin(
      entityVersions,
      and(
        eq(entityVersions.id, fields.entityVersionId),
        eq(entityVersions.workspaceId, fields.workspaceId),
      ),
    )
    .where(
      and(
        eq(fields.id, openedFieldId),
        eq(fields.workspaceId, workspaceId),
        eq(entityVersions.entityId, entityId),
      ),
    )
    .limit(1)
    .then((rows) => rows.at(0));

/**
 * Whether two fields hold one stored file. A new version copies the files it
 * does not replace under new field ids, so those cannot tell.
 */
const holdsSameFile = (
  one: RevisionFileField["content"] | undefined,
  other: RevisionFileField["content"] | undefined,
) => one?.type === "file" && other?.type === "file" && one.id === other.id;

/** The document's own file among the version's fields. */
const findDocumentFileField = async <TField extends RevisionFileField>(
  candidates: readonly TField[],
  { tx, ...version }: FindDocumentFileFieldOptions,
): Promise<TField | undefined> => {
  const documentFile = await readDocumentFile(tx, version);
  return candidates.find(({ id }) => id === documentFile?.fieldId);
};

type FindKeptVersionOptions = Pick<
  WriteFileVersionInput,
  | "authority"
  | "entityId"
  | "organizationId"
  | "sha256Hex"
  | "tx"
  | "workspaceId"
>;

/**
 * The current version a repeated save keeps, looked up before room for its
 * bytes is reserved, so that a full organization still gets this answer. Null
 * when there is none, or when the document takes no writes: `writeFileVersion`
 * then decides under the entity lock.
 */
export const findKeptVersion = async ({
  authority,
  entityId,
  organizationId,
  sha256Hex,
  tx,
  workspaceId,
}: FindKeptVersionOptions): Promise<Extract<
  WriteFileVersionResult,
  { status: "replayed" }
> | null> => {
  await authorizeBufferWrite(authority, tx);
  const current = await tx
    .select({
      entityVersionId: entityVersions.id,
      versionNumber: entityVersions.versionNumber,
      workspaceStatus: workspaces.status,
    })
    .from(entities)
    .innerJoin(
      entityVersions,
      and(
        eq(entityVersions.id, entities.currentVersionId),
        eq(entityVersions.workspaceId, entities.workspaceId),
        isNull(entityVersions.deletedAt),
      ),
    )
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, entities.workspaceId),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .where(
      and(
        eq(entities.id, entityId),
        eq(entities.workspaceId, workspaceId),
        eq(entities.kind, "document"),
        eq(entities.readOnly, false),
      ),
    )
    .limit(1)
    .then((rows) => rows.at(0));
  if (
    current === undefined ||
    !workspaceAcceptsWrites(current.workspaceStatus)
  ) {
    return null;
  }
  const documentFile = await readDocumentFile(tx, {
    workspaceId,
    entityVersionId: current.entityVersionId,
  });
  return documentFile?.content.sha256Hex === sha256Hex
    ? {
        status: "replayed",
        entityVersionId: current.entityVersionId,
        fieldId: documentFile.fieldId,
        filePropertyId: documentFile.propertyId,
        fileName: documentFile.content.fileName,
        versionNumber: current.versionNumber,
      }
    : null;
};

/**
 * Whether a policy's file arrives from outside under a name of its own. The
 * others write back a file stella holds, under a name read earlier.
 */
const BRINGS_FILE_NAME = {
  "replace-current-file": true,
  "replace-opened-file": true,
  "edit-document-properties": false,
  "replace-current-file-from-version": false,
  "append-derived-file-from-version": false,
  "automatic-docx-edit": false,
  "linked-file-pull": true,
  "collaboration-room-publish": false,
  "pdf-signature": false,
} as const satisfies Record<FileVersionWritePolicy["type"], boolean>;

type SettleFileNameOptions = Pick<
  WriteFileVersionInput,
  | "tx"
  | "workspaceId"
  | "entityId"
  | "recordAuditEvent"
  | "writePolicy"
  | "fieldId"
  | "fileName"
> & { previousVersionId: SafeId<"entityVersion"> };

/** The name the written file is stored under, once the document kept its own. */
const settleFileName = async ({
  tx,
  writePolicy,
  fieldId,
  fileName,
  ...version
}: SettleFileNameOptions): Promise<string> => {
  // A derived comparison is not the document's current version.
  if (writePolicy.type === "append-derived-file-from-version") {
    return fileName;
  }
  const documentFile = await keepDocumentName(tx, {
    ...version,
    uploaded:
      BRINGS_FILE_NAME[writePolicy.type] ||
      (writePolicy.type === "replace-current-file-from-version" &&
        writePolicy.uploaded)
        ? { fieldId, fileName }
        : undefined,
  });
  return documentFile?.fieldId === fieldId ? documentFile.fileName : fileName;
};

/**
 * Canonical transaction for writing an entity file version.
 *
 * Ordinary transports and automatic DOCX edits delegate here, so row locking,
 * version numbering, field/cell cloning, edit-session exclusion, and audit
 * events cannot drift between CLI, MCP, chat, and HTTP entry points. Callers
 * own object-storage placement and post-commit derivative/extraction work.
 */
export const writeFileVersion = async ({
  tx,
  organizationId,
  workspaceId,
  entityId,
  userId,
  recordAuditEvent,
  entityVersionId,
  fieldId,
  fileId,
  fileName,
  mimeType,
  encryption,
  sizeBytes,
  sha256Hex,
  source,
  provenance,
  scanWarnings,
  versionMetadata,
  writePolicy,
  savedRooms,
  authority,
  afterWrite,
}: WriteFileVersionInput): Promise<WriteFileVersionResult> => {
  await authorizeBufferWrite(authority, tx);
  const locksFileProperty = FILE_PROPERTY_LOCK[writePolicy.type] === "update";
  const lockedWorkspace = await lockFileVersionParents({
    tx,
    organizationId,
    workspaceId,
    mode: locksFileProperty ? "update" : "key share",
  });

  const rooms = await lockReplacedRooms({
    tx,
    workspaceId,
    entityId,
    writePolicy,
  });
  if (await isHeldOpen({ tx, workspaceId, entityId, writePolicy })) {
    return { status: "edit-session-open" };
  }

  const targetsFileProperty = "filePropertyId" in writePolicy;
  if (
    lockedWorkspace === null ||
    !workspaceAcceptsWrites(lockedWorkspace.status)
  ) {
    return { status: "workspace-not-active" };
  }
  const entityLock = await withAggregateRowQuery({
    tx,
    aggregate: "entity",
    id: { id: entityId, workspaceId },
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          id: entities.id,
          workspaceId: entities.workspaceId,
          currentVersionId: entities.currentVersionId,
          docSequence: entities.docSequence,
          kind: entities.kind,
          readOnly: entities.readOnly,
        })
        .from(entities),
  });
  const lockedEntity = entityLock.rows.at(0);

  if (!lockedEntity?.currentVersionId) {
    return { status: "entity-not-found" };
  }
  if (lockedEntity.readOnly) {
    return { status: "entity-read-only" };
  }
  if (lockedEntity.kind !== "document") {
    return { status: "missing-file-field" };
  }

  if (writePolicy.type === "append-derived-file-from-version") {
    // The entity lock serializes creation and replay, including concurrent retries.
    const replay = await replayExistingComparisonVersion({
      tx,
      entityId,
      workspaceId,
      entityVersionId,
      writePolicy,
    });
    if (replay) {
      return replay;
    }
  }

  const currentVersionId = lockedEntity.currentVersionId;
  if (
    writePolicy.type !== "replace-current-file" &&
    writePolicy.type !== "replace-opened-file" &&
    currentVersionId !== writePolicy.expectedCurrentVersionId
  ) {
    return { status: "current-version-changed" };
  }
  const fieldSourceVersionId =
    writePolicy.type === "append-derived-file-from-version"
      ? writePolicy.sourceVersionId
      : currentVersionId;
  const fieldSourceVersion = await tx.query.entityVersions.findFirst({
    where: {
      id: { eq: fieldSourceVersionId },
      entityId: { eq: entityId },
      workspaceId: { eq: workspaceId },
      deletedAt: { isNull: true },
    },
    columns: { versionNumber: true },
    with: {
      fields: { columns: { id: true, ...CARRIED_FIELD_COLUMNS } },
    },
  });
  if (!fieldSourceVersion) {
    return {
      status:
        writePolicy.type === "append-derived-file-from-version"
          ? "source-version-not-found"
          : "current-version-not-found",
    };
  }

  const openedFile =
    writePolicy.type === "replace-opened-file"
      ? await readOpenedFile({
          tx,
          workspaceId,
          entityId,
          openedFieldId: writePolicy.openedFieldId,
        })
      : undefined;
  const findReplacedFile = async () => {
    if (targetsFileProperty) {
      return fieldSourceVersion.fields.find((candidate) =>
        isTargetedFileField(candidate, writePolicy),
      );
    }
    return writePolicy.type === "replace-opened-file"
      ? fieldSourceVersion.fields.find(
          ({ content, propertyId }) =>
            content.type === "file" && propertyId === openedFile?.propertyId,
        )
      : await findDocumentFileField(fieldSourceVersion.fields, {
          tx,
          workspaceId,
          entityVersionId: fieldSourceVersionId,
        });
  };
  const fileField = await findReplacedFile();
  if (
    ((targetsFileProperty || writePolicy.type === "replace-opened-file") &&
      !fileField) ||
    mainFileMoved(writePolicy, fileField)
  ) {
    return { status: "target-file-not-found" };
  }
  // Two collaborators can leave the same room in succession, and a save can
  // be repeated. Compare the bytes under the entity lock, after checking the base and write policy.
  // An explicitly labelled publication still records its requested metadata.
  if (
    keepsSameBytes(writePolicy, versionMetadata) &&
    fileField?.content.type === "file" &&
    fileField.content.sha256Hex === sha256Hex
  ) {
    return {
      status: "replayed",
      entityVersionId: currentVersionId,
      fieldId: fileField.id,
      filePropertyId: fileField.propertyId,
      fileName: fileField.content.fileName,
      versionNumber: fieldSourceVersion.versionNumber,
    };
  }
  // After the repeated save above: its own first attempt moved the file on.
  if (
    writePolicy.type === "replace-opened-file" &&
    !holdsSameFile(openedFile?.content, fileField?.content)
  ) {
    return { status: "current-version-changed" };
  }
  const systemFileProperty = fileField
    ? undefined
    : await tx
        .select({ id: properties.id })
        .from(properties)
        .where(
          and(
            eq(properties.workspaceId, workspaceId),
            eq(properties.system, true),
            sql`${properties.content}->>'type' = 'file'`,
          ),
        )
        .limit(1)
        .then((rows) => rows.at(0));
  const filePropertyId = fileField?.propertyId ?? systemFileProperty?.id;
  if (!filePropertyId) {
    return { status: "missing-file-field" };
  }
  // `save_document` deliberately creates an empty first version. Attaching
  // its first file is therefore an append under the workspace's system file
  // property, while ordinary version writes keep replacing the existing file
  // field. A row already occupying that property with a non-file shape is a
  // malformed document, not an empty one; reject it instead of colliding with
  // the per-version property uniqueness constraint below.
  if (
    !fileField &&
    fieldSourceVersion.fields.some(
      (candidate) => candidate.propertyId === filePropertyId,
    )
  ) {
    return { status: "missing-file-field" };
  }

  const roomOutcome = decideFolioCollabRoomsOnReplace({
    rooms,
    saved: savedRooms,
    currentVersionId,
  });
  if (roomOutcome.type !== "replaceable") {
    return { status: SHARED_EDIT_REFUSAL_STATUS[roomOutcome.type] };
  }

  // Last of the refusals: an uploaded clearance writes the link here, and
  // every later step either commits with it or fails the transaction.
  if (
    !(await linkedWriteStands(writePolicy, {
      tx,
      workspaceId,
      entityId,
      entityVersionId,
      recordAuditEvent,
    }))
  ) {
    return { status: "external-link-changed" };
  }
  const versionNumber = await nextEntityVersionNumber(tx, {
    entityId,
    workspaceId,
  });
  const stamp = buildVersionStamp({
    docSequence: lockedEntity.docSequence,
    versionNumber,
    workspaceReference: lockedWorkspace.reference,
  });

  await insertEntityVersion(tx, {
    collaborationContributorUserIds:
      versionMetadata?.collaborationContributorUserIds,
    createdBy: userId,
    description: versionMetadata?.description,
    entityId,
    id: entityVersionId,
    label: versionMetadata?.label,
    stamp: stamp.stamp,
    versionNumber,
    workspaceId,
    source,
  });

  const replacementContent = fileContentWithMintedObject({
    encryption,
    fileName,
    id: fileId,
    mimeType,
    pdfFileId: null,
    sha256Hex,
    sizeBytes,
    type: "file",
    version: 1,
    pdfDerivative: pdfDerivativeStateForFile({
      encrypted: encryption.encrypted,
      mimeType,
    }),
    thumbnailFileId: null,
    thumbnailDerivative: thumbnailDerivativeStateForFile({
      encrypted: encryption.encrypted,
      mimeType,
    }),
    ...(scanWarnings !== undefined && { scanWarnings }),
  });
  const revisionFields = cloneFieldsForRevision({
    currentFields: fieldSourceVersion.fields,
    entityVersionId,
    propertyId: filePropertyId,
    replacementFieldId: fieldId,
    replacementContent,
    workspaceId,
  });
  if (!fileField) {
    revisionFields.push({
      id: fieldId,
      content: replacementContent,
      // A new file is no run's outcome.
      aiSettlement: null,
      entityVersionId,
      propertyId: filePropertyId,
      workspaceId,
    });
  }
  await tx.insert(fields).values(revisionFields);

  const currentCellMetadataRows = await tx
    .select({
      createdAt: cellMetadata.createdAt,
      createdBy: cellMetadata.createdBy,
      metadata: cellMetadata.metadata,
      propertyId: cellMetadata.propertyId,
      updatedAt: cellMetadata.updatedAt,
      updatedBy: cellMetadata.updatedBy,
    })
    .from(cellMetadata)
    .where(
      and(
        eq(cellMetadata.workspaceId, workspaceId),
        eq(cellMetadata.entityVersionId, fieldSourceVersionId),
      ),
    )
    .for("update");
  const metadataToCopy = currentCellMetadataRows.filter(
    (row) => row.propertyId !== filePropertyId,
  );
  if (metadataToCopy.length > 0) {
    await tx.insert(cellMetadata).values(
      metadataToCopy.map((row) => ({
        workspaceId,
        entityVersionId,
        propertyId: row.propertyId,
        metadata: row.metadata,
        createdBy: row.createdBy,
        updatedBy: row.updatedBy,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    );
  }

  if (writePolicy.type !== "append-derived-file-from-version") {
    await tx
      .update(entities)
      .set({
        currentVersionId: entityVersionId,
        lastEditedBy: userId,
        updatedAt: new Date(),
      })
      .where(
        and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
      );
  }
  if (writePolicy.type === "automatic-docx-edit") {
    await writePolicy.linkedWrite.settle({ tx, workspaceId, entityVersionId });
    // File-chat identity follows the logical document across automatic edits.
    // Move every user's exact field mapping atomically with the version write.
    await tx
      .update(fileChatThreads)
      .set({ fieldId })
      .where(
        and(
          eq(fileChatThreads.organizationId, organizationId),
          eq(fileChatThreads.workspaceId, workspaceId),
          eq(fileChatThreads.entityId, entityId),
          eq(fileChatThreads.fieldId, writePolicy.replacedFileFieldId),
        ),
      );
  }
  await tx
    .update(workspaces)
    .set({ lastActivityAt: new Date() })
    .where(eq(workspaces.id, workspaceId));

  const createdVersionAuditEvent = {
    action: AUDIT_ACTION.CREATE,
    resourceType: AUDIT_RESOURCE_TYPE.ENTITY_VERSION,
    resourceId: entityVersionId,
    workspaceId,
    changes: {
      created: {
        old: null,
        new: {
          entityId,
          versionNumber,
          fileName,
          mimeType,
          sizeBytes,
          sha256Hex,
        },
      },
    },
    metadata: {
      fileName,
      mimeType,
      sizeBytes,
      sha256Hex,
      ...versionOrigin({ provenance, source }),
    },
  } satisfies AuditEvent;
  if (writePolicy.type === "append-derived-file-from-version") {
    await recordAuditEvent(tx, createdVersionAuditEvent);
  } else {
    await recordAuditEvent(tx, [
      createdVersionAuditEvent,
      {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
        resourceId: entityId,
        workspaceId,
        changes: {
          currentVersionId: { old: currentVersionId, new: entityVersionId },
        },
      },
    ]);
  }

  const storedFileName = await settleFileName({
    tx,
    workspaceId,
    entityId,
    previousVersionId: currentVersionId,
    recordAuditEvent,
    writePolicy,
    fieldId,
    fileName,
  });
  await moveSavedFolioCollabRooms({
    tx,
    rooms: roomOutcome.move,
    versionId: entityVersionId,
    organizationId,
    workspaceId,
    recordAuditEvent,
  });

  const result = {
    status: "ok",
    entityVersionId,
    fieldId,
    filePropertyId,
    fileName: storedFileName,
    versionNumber,
  } as const;
  await afterWrite?.(result);
  return result;
};
