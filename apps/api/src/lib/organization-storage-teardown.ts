import { Result, TaggedError } from "better-result";
import {
  and,
  asc,
  eq,
  getTableName,
  gt,
  inArray,
  isNotNull,
  ne,
  sql,
} from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import type { PgTable } from "drizzle-orm/pg-core";

import { MATTER_DELETION_BUSY_CODE } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";

import { member, organization } from "@/api/db/auth-schema";
import { entityFeatureGateMetadata } from "@/api/db/entity-feature-gate-metadata";
import { SETTING_ORGANIZATION_DELETION_IDS } from "@/api/db/rls";
import {
  chatThreads,
  desktopEditSessions,
  documentProcessingRuns,
  entityDeletionCleanupRequests,
  expenses,
  fields,
  fileComparisonUploads,
  folioCollabRooms,
  hostedCustomerErasures,
  invoiceLines,
  invoices,
  legalHolds,
  pendingUploads,
  propertyDependencies,
  reportExports,
  styleSets,
  templates,
  templateVersions,
  timeEntries,
  unsavedDocumentCopies,
  userFiles,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { retainOrganizationAuditArchive } from "@/api/lib/account-export/organization-audit-retention";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId, SafeIdType } from "@/api/lib/branded-types";
import {
  preserveBufferObjectCleanupIntents,
  releaseObjectCleanupIntentsForLifecycle,
} from "@/api/lib/buffer-intent-reconciliation";
import { invalidateChatCompactionChains } from "@/api/lib/chat/compaction-chain";
import {
  holdsChatThreadRows,
  lockChatThreadsNoWaitOnTx,
  lockOrganizationObjectIntentsForLifecycle,
} from "@/api/lib/db/aggregate-lock";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { desktopEditMimeTypeForFileType } from "@/api/lib/desktop-edit-file-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createFileKey,
  createOcrSearchablePdfKey,
  createUserFileThumbnailKey,
} from "@/api/lib/file-key";
import { extractFieldFileRefs } from "@/api/lib/files/field-file-refs";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import { hostedExternalAccountRef } from "@/api/lib/hosted-usage-provider/external-account-ref";
import { LIMITS } from "@/api/lib/limits";
import { removeOrganizationMcpConnections } from "@/api/lib/mcp-upstream/connection-removal";
import type { TokenRevocation } from "@/api/lib/mcp-upstream/connection-removal";
import {
  forEachOcrDerivativePage,
  ocrDerivativeCursorFilter,
  ocrDerivativePageOrder,
} from "@/api/lib/ocr-derivative-pages";
import {
  cancelRecoverableUploads,
  pendingUploadS3KeysForDeletion,
} from "@/api/lib/pending-upload-keys";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { fileComparisonObjectKey } from "@/api/lib/uploads/file-comparison/uploads";
import {
  forgetClearHoldTargets,
  MATTER_DERIVED_RECORDS,
  matterOwnedChatThread,
  requireNoHold,
  shareLegalHoldFences,
} from "@/api/lib/workspaces/legal-holds/holds";
import {
  matterDerivedRecordsDeletion,
  threadsCompactedFrom,
} from "@/api/lib/workspaces/legal-holds/matter-derived-records";
import {
  lockMattersForSealing,
  sealMattersForDeletion,
} from "@/api/lib/workspaces/status-transition";

/**
 * Storage teardown for organization deletion.
 *
 * Deleting an organization cascades every row that names it, and those rows are
 * the only description of the objects the organization owns: object deletion
 * everywhere in this codebase is key-driven from database rows, nothing lists a
 * storage prefix, and the documents bucket expires only `tmp/` and `exports/`
 * keys. The erasure instructions therefore have to be written before the
 * cascade runs, into the two tombstone tables that deliberately reference
 * nothing (`entity_deletion_cleanup_requests`, `buffer_object_cleanup_intents`)
 * and so survive it. `apps/api/src/db/schema/entities.ts` states that contract
 * from the tombstones' side; this module owns the storage census for both
 * organization and matter lifecycles.
 *
 * Storage classes the enumeration covers, and how the deletion reaches each:
 *
 *   {org}/{matter}/{file}.{ext}   document sources, uploaded and restored
 *                                 versions, converted PDFs and image
 *                                 thumbnails — read from `fields.content`
 *                                 across every version of every document.
 *   {org}/{matter}/ocr/{run}.pdf  searchable-PDF derivatives, one per
 *                                 document-processing run.
 *   {org}/{matter}/{slot}.{ext}   desktop edit-session checkpoint slots, and
 *                                 the collaborative editor's snapshot and DOCX
 *                                 checkpoint slots.
 *   {org}/{matter}/tmp/{upload}   staged uploads that never finalized, plus the
 *                                 final key each one had already reserved.
 *   {org}/tmp/comparisons/{row}   the two DOCX files staged for a redline of
 *                                 files stella does not store, and the redline
 *                                 itself, one object per row.
 *   {org}/templates/…             template documents and their versions.
 *   {org}/style-sets/…            style-set packages, including one a
 *                                 replacement superseded.
 *   {user}/{file}.{ext}           chat attachments and their thumbnails. These
 *                                 belong to the organization, not to the user:
 *                                 the row hangs off a chat thread in this
 *                                 organization, and every row mints its key
 *                                 from its own id, so no other organization the
 *                                 same member belongs to can name the object.
 *
 * Deliberately not enumerated: chat exports, which are not owned by a durable
 * tenant row; `account-exports/{user}/…` archives, including the audit archive
 * this deletion requires, which belong to the requesting account and are
 * reclaimed by the account-export ledger when they expire; and the shared
 * legal-corpus objects under `case-law/` and
 * `legal-corpus/`, which belong to no tenant.
 */

/** Keys recorded per cleanup request, and rows read per enumeration page. */
const TEARDOWN_PAGE_SIZE = LIMITS.ocrDerivativeCleanupBatchSize;

export class OrganizationStorageTeardownBoundError extends TaggedError(
  "OrganizationStorageTeardownBoundError",
)<{
  message: string;
  organizationId: SafeId<"organization">;
}> {}

class OrganizationStorageTeardownStateError extends TaggedError(
  "OrganizationStorageTeardownStateError",
)<{
  message: string;
  organizationId: SafeId<"organization">;
}> {}

export class WorkspaceStorageTeardownBoundError extends TaggedError(
  "WorkspaceStorageTeardownBoundError",
)<{
  message: string;
  workspaceId: SafeId<"workspace">;
}> {}

export class WorkspaceBillingHistoryError extends TaggedError(
  "WorkspaceBillingHistoryError",
)<{
  message: string;
  workspaceId: SafeId<"workspace">;
}> {}

// Billing records that outlive a matter deletion request: issued documents
// with their snapshots, and the unbilled time and expenses not yet on one.
// The same policy drives the deletion fence and the foreign-key coverage
// census.
export const WORKSPACE_DELETION_RETAINED_TABLES = [
  invoices,
  invoiceLines,
  timeEntries,
  expenses,
] as const;

type RetainedTable = (typeof WORKSPACE_DELETION_RETAINED_TABLES)[number];

// Rows whose restrictive references refuse a matter or item deletion while
// they are active: the deletion's own hold check refuses first, and the delete
// backstop trigger removes released rows together with their matter or item.
export const WORKSPACE_DELETION_BLOCKING_TABLES = [legalHolds] as const;

const cascadesFrom = (child: PgTable, parent: PgTable) =>
  child !== parent &&
  getTableConfig(child).foreignKeys.some(
    (key) =>
      key.onDelete === "cascade" && key.reference().foreignTable === parent,
  );

const retainedDocuments = WORKSPACE_DELETION_RETAINED_TABLES.filter((table) =>
  WORKSPACE_DELETION_RETAINED_TABLES.some((other) =>
    cascadesFrom(other, table),
  ),
);
const retainedDocumentStage: readonly RetainedTable[] =
  WORKSPACE_DELETION_RETAINED_TABLES.filter(
    (table) =>
      retainedDocuments.includes(table) ||
      retainedDocuments.some((document) => cascadesFrom(table, document)),
  );

/**
 * The order in which a deliberate removal (the review reset, test cleanup)
 * deletes retained billing records: documents with their lines first, then
 * the records the lines bill. A line that still bills
 * an entry or expense refuses that record's deletion
 * (`invoice_lines_source_reference_check`), so no stage may delete a billed
 * record while its line remains.
 */
export const WORKSPACE_DELETION_RETAINED_STAGES: readonly (readonly RetainedTable[])[] =
  [
    retainedDocumentStage,
    WORKSPACE_DELETION_RETAINED_TABLES.filter(
      (table) => !retainedDocumentStage.includes(table),
    ),
  ];

/**
 * The matter still has rows that outlive it. The deletion fence reads this
 * inside its status transition, under the matter row lock, so concurrent
 * billing inserts cannot pass their foreign-key check until it completes.
 */
export const workspaceRetainsBillingHistory = ({
  organizationId,
  workspaceId,
}: {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
}) =>
  sql`EXISTS (${sql.join(
    WORKSPACE_DELETION_RETAINED_TABLES.map(
      (table) => sql`
        SELECT 1 FROM ${table}
        WHERE ${table.workspaceId} = ${workspaceId}
          AND ${table.organizationId} = ${organizationId}
      `,
    ),
    sql` UNION ALL `,
  )})`;

class WorkspaceStorageTeardownStateError extends TaggedError(
  "WorkspaceStorageTeardownStateError",
)<{
  message: string;
  workspaceId: SafeId<"workspace">;
}> {}

export const WORKSPACE_DELETION_MANUAL_TABLES = [
  userFiles,
  chatThreads,
  propertyDependencies,
] as const;

export const WORKSPACE_STORAGE_CLASS = {
  CHAT_ATTACHMENT: "chat-attachment",
  DESKTOP_EDIT_CHECKPOINT: "desktop-edit-checkpoint",
  FIELD_FILE: "field-file",
  FOLIO_DOCX_CHECKPOINT: "folio-docx-checkpoint",
  FOLIO_YJS_SNAPSHOT: "folio-yjs-snapshot",
  OCR_DERIVATIVE: "ocr-derivative",
  PENDING_UPLOAD: "pending-upload",
  REPORT_EXPORT: "report-export",
} as const;

export type WorkspaceStorageClass =
  (typeof WORKSPACE_STORAGE_CLASS)[keyof typeof WORKSPACE_STORAGE_CLASS];

export const WORKSPACE_STORAGE_DISPOSITION = {
  [WORKSPACE_STORAGE_CLASS.CHAT_ATTACHMENT]: "cleanup-request",
  [WORKSPACE_STORAGE_CLASS.DESKTOP_EDIT_CHECKPOINT]: "cleanup-request",
  [WORKSPACE_STORAGE_CLASS.FIELD_FILE]: "cleanup-request",
  [WORKSPACE_STORAGE_CLASS.FOLIO_DOCX_CHECKPOINT]: "cleanup-request",
  [WORKSPACE_STORAGE_CLASS.FOLIO_YJS_SNAPSHOT]: "cleanup-request",
  [WORKSPACE_STORAGE_CLASS.OCR_DERIVATIVE]: "cleanup-request",
  [WORKSPACE_STORAGE_CLASS.PENDING_UPLOAD]: "cleanup-request",
  [WORKSPACE_STORAGE_CLASS.REPORT_EXPORT]: "cleanup-request",
} as const satisfies Record<
  WorkspaceStorageClass,
  "bucket-lifecycle" | "cleanup-request"
>;

export const WORKSPACE_STORAGE_REFERENCE_DISPOSITION = {
  "agent_skill_draft_files.original_s3_key": "cleanup-request",
  // A skill file's original: its row's delete trigger queues the object in
  // agent_skill_original_cleanup_requests whatever removed the row.
  "agent_skill_resources.original_s3_key": "cleanup-request",
  "buffer_object_cleanup_intents.object_key": "recovery-tombstone",
  // Only says where a chat's file was saved: the chat keeps its file when the
  // matter goes, and the matter's document has bytes of its own.
  "chat_file_documents.user_file_id": "user-file-alias",
  // Names a `user_files` row, whose own key is cleaned up; the step's row
  // cascades when that row goes.
  "chat_local_run_step_contents.user_file_id": "user-file-alias",
  "desktop_edit_sessions.checkpoint_file_id": "cleanup-request",
  "document_processing_runs.id": "derived-key-cleanup-request",
  "document_processing_runs.source_file_id": "field-file-alias",
  "document_translation_runs.source_file_id": "field-file-alias",
  "document_understanding_records.source_file_id": "field-file-alias",
  "extracted_content.source_file_id": "field-file-alias",
  "fields.content": "cleanup-request",
  "fields.file_id": "reserved-no-writer",
  "folio_collab_rooms.docx_checkpoint_file_id": "cleanup-request",
  "folio_collab_rooms.yjs_snapshot_file_id": "cleanup-request",
  "office_file_evidence.source_file_id": "field-file-alias",
  "pending_uploads.purpose_data": "cleanup-request",
  "recording_transcription_runs.source_file_id": "field-file-alias",
  "report_exports.result_s3_key": "cleanup-request",
  "unsaved_document_copies.file_id": "cleanup-request",
  "user_files.s3_key": "cleanup-request",
  "user_files.thumbnail_file_id": "cleanup-request",
} as const;

/**
 * What the deletion does with a column that names matters, other than delete
 * its rows for drawing on one: those belong in `MATTER_DERIVED_RECORDS`, with
 * the hold rule that keeps them, so no value here says "delete the row".
 */
type DerivedReferenceDisposition =
  | "attenuation-only"
  | "delete-derived-thread"
  | "prune-reference"
  | "retain-history";

const WORKSPACE_DERIVED_REFERENCE_DISPOSITION = {
  "account_deletion_requests.workspace_ids": "retain-history",
  "chat_threads.context_matter_ids": "prune-reference",
  // A chat a hold retains refuses the deletion (`matterOwnedChatThread`).
  "chat_threads.data_workspace_ids": "delete-derived-thread",
  // A run's MCP token only narrows the live access set; an id of a deleted
  // workspace in it grants nothing.
  "desktop_runner_runs.workspace_ids": "attenuation-only",
} as const satisfies Record<string, DerivedReferenceDisposition>;

export const workspaceDerivedReferenceDisposition = (
  tables: readonly PgTable[],
) => ({
  ...WORKSPACE_DERIVED_REFERENCE_DISPOSITION,
  ...Object.fromEntries(
    Object.values(MATTER_DERIVED_RECORDS).map(({ sources, table }) => [
      `${getTableName(table)}.${sources.name}`,
      "delete-derived-row-unless-held",
    ]),
  ),
  ...Object.fromEntries(
    entityFeatureGateMetadata(tables)
      .filter(({ needsWorkspace }) => needsWorkspace)
      .map(({ tableName }) => [
        `${tableName}.entity_feature_workspace_ids`,
        "cascade-with-parent-row",
      ]),
  ),
});

/**
 * Sink for one page of keys. `workspaceId` names the matter the page came from,
 * or null for storage the organization owns directly, which never had one.
 */
type TeardownPageSink = (
  workspaceId: SafeId<"workspace"> | null,
  s3Keys: string[],
) => Promise<void>;

type TeardownRecorderOptions = {
  createBoundError: () => Error;
  organizationId: SafeId<"organization">;
  pagesMax: number;
  tx: Transaction;
};

const createTeardownRecorder = ({
  createBoundError,
  organizationId,
  pagesMax,
  tx,
}: TeardownRecorderOptions) => {
  const requestIds: SafeId<"entityDeletionCleanupRequest">[] = [];
  const record: TeardownPageSink = async (
    workspaceId: SafeId<"workspace"> | null,
    s3Keys: string[],
  ) => {
    const uniqueKeys = [...new Set(s3Keys)];
    if (uniqueKeys.length === 0) {
      return;
    }
    if (requestIds.length >= pagesMax) {
      throw createBoundError();
    }
    const requestId = createSafeId<"entityDeletionCleanupRequest">();
    // audit: skip — storage-erasure bookkeeping for the deletion whose
    // user-visible mutation and audit event own this transaction.
    await tx.insert(entityDeletionCleanupRequests).values({
      id: requestId,
      organizationId,
      s3Keys: uniqueKeys,
      workspaceId,
    });
    requestIds.push(requestId);
  };

  return { record, requestIds };
};

type OrganizationTeardownScope = {
  organizationId: SafeId<"organization">;
  tx: Transaction;
};

type OrganizationTeardownOptions = OrganizationTeardownScope & {
  /** Cleanup-request pages this deletion may record. Tests lower it. */
  pagesMax?: number;
};

/**
 * The previous page's last id, or null to start from the first row.
 *
 * The cursor carries the brand of the column it walks, so a walk cannot be
 * resumed from another table's id and the keyset comparison type-checks against
 * the column it compares. Every walk below reads its cursor straight off the
 * previous page's last row, which is already branded by the column's type, so
 * nothing has to be re-branded on the way round.
 */
type PageCursor<TId extends SafeIdType> = SafeId<TId> | null;

/**
 * Every walk below is recursion rather than a loop: a page is fully recorded
 * before its cursor advances, so "read a bounded page, durably record it, move
 * past it" stays an explicit sequence that no early exit can skip a page in. It
 * also keeps the awaited database calls out of a loop body, which this
 * repository's lint rules forbid.
 */

const recordFieldFilePage = async (
  scope: OrganizationTeardownScope,
  workspaceId: SafeId<"workspace">,
  record: TeardownPageSink,
  cursor: PageCursor<"field"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({ content: fields.content, id: fields.id })
    .from(fields)
    .where(
      and(
        eq(fields.workspaceId, workspaceId),
        sql`${fields.content}->>'type' = 'file'`,
        cursor === null ? undefined : gt(fields.id, cursor),
      ),
    )
    .orderBy(asc(fields.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await record(
    workspaceId,
    page.flatMap((row) =>
      extractFieldFileRefs(row.content).map(({ fileId, mimeType }) =>
        createFileKey({
          fileId,
          mimeType,
          organizationId: scope.organizationId,
          workspaceId,
        }),
      ),
    ),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordFieldFilePage(scope, workspaceId, record, lastRow.id);
};

const recordOcrDerivatives = async (
  scope: OrganizationTeardownScope,
  workspaceId: SafeId<"workspace">,
  record: TeardownPageSink,
): Promise<void> =>
  await forEachOcrDerivativePage({
    readPage: async (cursor, limit) =>
      await scope.tx
        .select({ id: documentProcessingRuns.id })
        .from(documentProcessingRuns)
        .where(
          and(
            eq(documentProcessingRuns.workspaceId, workspaceId),
            ocrDerivativeCursorFilter(cursor),
          ),
        )
        .orderBy(() => [...ocrDerivativePageOrder()])
        .limit(limit),
    onPage: async (runs) =>
      await record(
        workspaceId,
        runs.map(({ id }) =>
          createOcrSearchablePdfKey({
            organizationId: scope.organizationId,
            runId: id,
            workspaceId,
          }),
        ),
      ),
  });

const recordUnsavedCopyPage = async (
  scope: OrganizationTeardownScope,
  workspaceId: SafeId<"workspace">,
  record: TeardownPageSink,
  cursor: PageCursor<"unsavedDocumentCopy"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({
      fileId: unsavedDocumentCopies.fileId,
      format: unsavedDocumentCopies.format,
      id: unsavedDocumentCopies.id,
    })
    .from(unsavedDocumentCopies)
    .where(
      and(
        eq(unsavedDocumentCopies.workspaceId, workspaceId),
        cursor === null ? undefined : gt(unsavedDocumentCopies.id, cursor),
      ),
    )
    .orderBy(asc(unsavedDocumentCopies.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await record(
    workspaceId,
    page.map((copy) =>
      unsavedCopyObjectKey({
        ...copy,
        organizationId: scope.organizationId,
        workspaceId,
      }),
    ),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordUnsavedCopyPage(scope, workspaceId, record, lastRow.id);
};

/**
 * Probe for kept copies with the first checkpoint page, after sealing the
 * matter against publication. Start from the matter so the probe still runs
 * when every edit session has gone. Only a positive answer needs another read.
 */
const recordDraftPage = async (
  scope: OrganizationTeardownScope,
  workspaceId: SafeId<"workspace">,
  record: TeardownPageSink,
  cursor: PageCursor<"desktopEditSession"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({
      checkpoint: {
        workspaceId: desktopEditSessions.workspaceId,
        checkpointFileId: desktopEditSessions.checkpointFileId,
        fileType: desktopEditSessions.fileType,
        id: desktopEditSessions.id,
      },
      hasCopies:
        cursor === null
          ? sql<boolean>`EXISTS (SELECT 1 FROM ${unsavedDocumentCopies} WHERE ${unsavedDocumentCopies.workspaceId} = ${workspaceId})`
          : sql<boolean>`false`,
    })
    .from(workspaces)
    .leftJoin(
      desktopEditSessions,
      eq(desktopEditSessions.workspaceId, workspaces.id),
    )
    .where(
      and(
        eq(workspaces.id, workspaceId),
        cursor === null ? undefined : gt(desktopEditSessions.id, cursor),
      ),
    )
    .orderBy(asc(desktopEditSessions.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.at(0)?.hasCopies) {
    await recordUnsavedCopyPage(scope, workspaceId, record);
  }
  const checkpoints = page.flatMap(({ checkpoint }) =>
    checkpoint ? [checkpoint] : [],
  );
  if (checkpoints.length === 0) {
    return;
  }
  await record(
    workspaceId,
    checkpoints.map(({ checkpointFileId, fileType }) =>
      createFileKey({
        fileId: checkpointFileId,
        mimeType: desktopEditMimeTypeForFileType(fileType),
        organizationId: scope.organizationId,
        workspaceId,
      }),
    ),
  );
  const last =
    checkpoints.length < TEARDOWN_PAGE_SIZE ? undefined : checkpoints.at(-1);
  if (last) {
    await recordDraftPage(scope, workspaceId, record, last.id);
  }
};

const recordFolioCollabRoomFilePage = async (
  scope: OrganizationTeardownScope,
  workspaceId: SafeId<"workspace">,
  record: TeardownPageSink,
  cursor: PageCursor<"folioCollabRoom"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({
      docxCheckpointFileId: folioCollabRooms.docxCheckpointFileId,
      id: folioCollabRooms.id,
      yjsSnapshotFileId: folioCollabRooms.yjsSnapshotFileId,
    })
    .from(folioCollabRooms)
    .where(
      and(
        eq(folioCollabRooms.workspaceId, workspaceId),
        cursor === null ? undefined : gt(folioCollabRooms.id, cursor),
      ),
    )
    .orderBy(asc(folioCollabRooms.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await record(
    workspaceId,
    page.flatMap(({ docxCheckpointFileId, yjsSnapshotFileId }) => [
      createFileKey({
        fileId: yjsSnapshotFileId,
        mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
        organizationId: scope.organizationId,
        workspaceId,
      }),
      createFileKey({
        fileId: docxCheckpointFileId,
        mimeType: DOCX_MIME_TYPE,
        organizationId: scope.organizationId,
        workspaceId,
      }),
    ]),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordFolioCollabRoomFilePage(scope, workspaceId, record, lastRow.id);
};

/**
 * Staged uploads that never finalized. Both the staging object and the final
 * key the reservation had already claimed are recorded, and a reservation whose
 * writer may still publish additionally hands its key to the buffer tombstone,
 * the mechanism that already owns "an object may appear after the row
 * describing it is gone".
 */
const recordPendingUploadPage = async (
  scope: OrganizationTeardownScope,
  workspaceId: SafeId<"workspace">,
  record: TeardownPageSink,
  cursor: PageCursor<"pendingUpload"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({
      declaredMime: pendingUploads.declaredMime,
      id: pendingUploads.id,
      organizationId: pendingUploads.organizationId,
      purpose: pendingUploads.purpose,
      purposeData: pendingUploads.purposeData,
      status: pendingUploads.status,
      workspaceId: pendingUploads.workspaceId,
    })
    .from(pendingUploads)
    .where(
      and(
        eq(pendingUploads.workspaceId, workspaceId),
        ne(pendingUploads.status, "finalized"),
        cursor === null ? undefined : gt(pendingUploads.id, cursor),
      ),
    )
    .orderBy(asc(pendingUploads.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await preserveBufferObjectCleanupIntents(
    scope.tx,
    page.filter(({ status }) => status === "scanning" || status === "failed"),
  );
  await record(workspaceId, page.flatMap(pendingUploadS3KeysForDeletion));

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordPendingUploadPage(scope, workspaceId, record, lastRow.id);
};

const recordReportExportPage = async (
  scope: OrganizationTeardownScope,
  workspaceId: SafeId<"workspace">,
  record: TeardownPageSink,
  cursor: PageCursor<"reportExport"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({ id: reportExports.id, s3Key: reportExports.resultS3Key })
    .from(reportExports)
    .where(
      and(
        eq(reportExports.workspaceId, workspaceId),
        isNotNull(reportExports.resultS3Key),
        cursor === null ? undefined : gt(reportExports.id, cursor),
      ),
    )
    .orderBy(asc(reportExports.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await record(
    workspaceId,
    page.flatMap(({ s3Key }) => (s3Key === null ? [] : [s3Key])),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordReportExportPage(scope, workspaceId, record, lastRow.id);
};

type ChatAttachment = {
  s3Key: string;
  thumbnailFileId: string | null;
  userId: SafeId<"user">;
};

type ChatAttachmentTeardownScope =
  | { type: "organization" }
  | { type: "workspace"; workspaceId: SafeId<"workspace"> };

/**
 * Chat attachments and their thumbnails. The key is minted from the user id, so
 * it names no matter and the page is recorded against the organization itself.
 * `user_files.s3_key` is read rather than rebuilt, because it is the key the
 * upload actually wrote.
 */
const recordChatAttachmentPage = async (
  scope: OrganizationTeardownScope,
  record: TeardownPageSink,
  teardownScope: ChatAttachmentTeardownScope,
  cursor: PageCursor<"userFile"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({
      id: userFiles.id,
      s3Key: userFiles.s3Key,
      thumbnailFileId: userFiles.thumbnailFileId,
      userId: userFiles.userId,
    })
    .from(userFiles)
    .innerJoin(chatThreads, eq(userFiles.threadId, chatThreads.id))
    .where(
      and(
        eq(chatThreads.organizationId, scope.organizationId),
        teardownScope.type === "workspace"
          ? matterOwnedChatThread(teardownScope.workspaceId)
          : undefined,
        cursor === null ? undefined : gt(userFiles.id, cursor),
      ),
    )
    .orderBy(asc(userFiles.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  // Branded here, at the read boundary: `user_files.user_id` is a plain text
  // column, and this is where the value read off the persisted row becomes the
  // ownership id the thumbnail key is built from. Nothing downstream sees the
  // bare string.
  const attachments: ChatAttachment[] = page.map((row) => ({
    s3Key: row.s3Key,
    thumbnailFileId: row.thumbnailFileId,
    userId: brandPersistedUserId(row.userId),
  }));

  await record(
    teardownScope.type === "workspace" ? teardownScope.workspaceId : null,
    attachments
      .flatMap((attachment) =>
        attachment.thumbnailFileId === null
          ? [attachment.s3Key]
          : [
              attachment.s3Key,
              createUserFileThumbnailKey({
                sourceKey: attachment.s3Key,
                thumbnailFileId: attachment.thumbnailFileId,
                organizationId: scope.organizationId,
                uploaderUserId: attachment.userId,
              }),
            ],
      )
      .filter((key) => key !== null),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordChatAttachmentPage(scope, record, teardownScope, lastRow.id);
};

/**
 * Comparison staging belongs to the organization and never had a matter: the
 * rows carry no workspace, so a matter deletion owns none of them and only the
 * organization walk reads this table.
 */
const recordFileComparisonUploadPage = async (
  scope: OrganizationTeardownScope,
  record: TeardownPageSink,
  cursor: PageCursor<"fileComparisonUpload"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({
      id: fileComparisonUploads.id,
      organizationId: fileComparisonUploads.organizationId,
    })
    .from(fileComparisonUploads)
    .where(
      and(
        eq(fileComparisonUploads.organizationId, scope.organizationId),
        cursor === null ? undefined : gt(fileComparisonUploads.id, cursor),
      ),
    )
    .orderBy(asc(fileComparisonUploads.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await record(
    null,
    page.map((row) =>
      fileComparisonObjectKey({
        organizationId: row.organizationId,
        uploadId: row.id,
      }),
    ),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordFileComparisonUploadPage(scope, record, lastRow.id);
};

const recordTemplatePage = async (
  scope: OrganizationTeardownScope,
  record: TeardownPageSink,
  cursor: PageCursor<"template"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({ id: templates.id, s3Key: templates.s3Key })
    .from(templates)
    .where(
      and(
        eq(templates.organizationId, scope.organizationId),
        cursor === null ? undefined : gt(templates.id, cursor),
      ),
    )
    .orderBy(asc(templates.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await record(
    null,
    page.map(({ s3Key }) => s3Key),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordTemplatePage(scope, record, lastRow.id);
};

const recordTemplateVersionPage = async (
  scope: OrganizationTeardownScope,
  record: TeardownPageSink,
  cursor: PageCursor<"templateVersion"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({ id: templateVersions.id, s3Key: templateVersions.s3Key })
    .from(templateVersions)
    .where(
      and(
        eq(templateVersions.organizationId, scope.organizationId),
        cursor === null ? undefined : gt(templateVersions.id, cursor),
      ),
    )
    .orderBy(asc(templateVersions.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await record(
    null,
    page.map(({ s3Key }) => s3Key),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordTemplateVersionPage(scope, record, lastRow.id);
};

const recordStyleSetPage = async (
  scope: OrganizationTeardownScope,
  record: TeardownPageSink,
  cursor: PageCursor<"styleSet"> = null,
): Promise<void> => {
  const page = await scope.tx
    .select({
      cleanupS3Key: styleSets.cleanupS3Key,
      id: styleSets.id,
      s3Key: styleSets.s3Key,
    })
    .from(styleSets)
    .where(
      and(
        eq(styleSets.organizationId, scope.organizationId),
        cursor === null ? undefined : gt(styleSets.id, cursor),
      ),
    )
    .orderBy(asc(styleSets.id))
    .limit(TEARDOWN_PAGE_SIZE);
  if (page.length === 0) {
    return;
  }

  await record(
    null,
    page.flatMap(({ cleanupS3Key, s3Key }) =>
      cleanupS3Key === null ? [s3Key] : [s3Key, cleanupS3Key],
    ),
  );

  const lastRow = page.length < TEARDOWN_PAGE_SIZE ? undefined : page.at(-1);
  if (!lastRow) {
    return;
  }
  await recordStyleSetPage(scope, record, lastRow.id);
};

/**
 * One matter at a time, recursively for the same reason the page walks are:
 * each matter is fully recorded before the next starts, and the awaited reads
 * stay out of a loop body.
 */
const recordMatterStorage = async (
  scope: OrganizationTeardownScope,
  workspaceIds: SafeId<"workspace">[],
  record: TeardownPageSink,
  index = 0,
): Promise<void> => {
  const workspaceId = workspaceIds.at(index);
  if (workspaceId === undefined) {
    return;
  }
  await recordFieldFilePage(scope, workspaceId, record);
  await recordOcrDerivatives(scope, workspaceId, record);
  await recordDraftPage(scope, workspaceId, record);
  await recordFolioCollabRoomFilePage(scope, workspaceId, record);
  await recordPendingUploadPage(scope, workspaceId, record);
  await recordReportExportPage(scope, workspaceId, record);
  await recordMatterStorage(scope, workspaceIds, record, index + 1);
};

/**
 * Close the organization's lifecycle: exact-key writers share the advisory
 * lock while reserving storage, so taking it exclusively closes the lifecycle
 * to matter-scoped and organization-scoped publications; the row lock then
 * waits out, and holds off, every insert that references the organization,
 * its audit trail included. Re-entrant within one transaction.
 */
const lockOrganizationForLifecycle = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<void> => {
  await lockOrganizationObjectIntentsForLifecycle(tx, organizationId);
  const lockedOrganizations = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(eq(organization.id, organizationId))
    .limit(1)
    .for("update");
  if (lockedOrganizations.length !== 1) {
    throw new OrganizationStorageTeardownStateError({
      message: "Organization teardown target no longer exists.",
      organizationId,
    });
  }
};

type OrganizationStorageTeardownResult = {
  requestIds: SafeId<"entityDeletionCleanupRequest">[];
};

/**
 * Write the organization's storage-erasure instructions into the tombstone
 * tables.
 *
 * Enumeration is bounded twice: each page is one bounded read that becomes one
 * durable request row, and the number of pages a single deletion may record is
 * capped, so a deletion cannot enumerate without limit inside the transaction
 * that removes the organization. Reaching either bound rejects the deletion
 * rather than dropping the remainder, because a page that is never recorded is
 * an object nothing can name again.
 */
export const recordOrganizationStorageTeardown = async ({
  organizationId,
  pagesMax = LIMITS.organizationStorageTeardownPagesMax,
  tx,
}: OrganizationTeardownOptions): Promise<OrganizationStorageTeardownResult> => {
  await lockOrganizationForLifecycle(tx, organizationId);
  const hold = await requireNoHold({
    tx,
    organizationId,
    target: { type: "organization" },
  });
  if (hold.isErr()) {
    abortTransaction(hold.error);
  }
  const { record, requestIds } = createTeardownRecorder({
    createBoundError: () =>
      new OrganizationStorageTeardownBoundError({
        message:
          "This organization holds more stored files than one deletion can " +
          "clear. Delete some matters first, then delete the organization.",
        organizationId,
      }),
    organizationId,
    pagesMax,
    tx,
  });

  const scope = { organizationId, tx };
  const workspaceRows = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId))
    .orderBy(asc(workspaces.id))
    .limit(LIMITS.workspacesCount + 1);
  if (workspaceRows.length > LIMITS.workspacesCount) {
    throw new OrganizationStorageTeardownBoundError({
      message:
        "This organization holds more matters than one deletion can clear. " +
        "Delete some matters first, then delete the organization.",
      organizationId,
    });
  }

  // Seal before enumerating, exactly as the matter deletion does: mark every
  // matter `deleting` so no further lease is granted, then cancel the leases
  // already out. Without this an upload could publish after its keys were
  // read and survive the cascade with no row naming it.
  const workspaceIds = workspaceRows.map(({ id }) => id);
  // The organization row lock already keeps new matters out.
  await sealMattersForDeletion({
    lock: await lockMattersForSealing({ tx, organizationId, workspaceIds }),
    from: [
      WORKSPACE_STATUS.active,
      WORKSPACE_STATUS.archived,
      WORKSPACE_STATUS.deleting,
    ],
  });
  // A publication locks its matter, then its intents; so does this teardown.
  await releaseObjectCleanupIntentsForLifecycle(tx, {
    organizationId,
    type: "organization",
  });
  await cancelRecoverableUploads(tx, workspaceIds);

  await recordChatAttachmentPage(scope, record, { type: "organization" });
  await recordFileComparisonUploadPage(scope, record);
  await recordTemplatePage(scope, record);
  await recordTemplateVersionPage(scope, record);
  await recordStyleSetPage(scope, record);
  await recordMatterStorage(scope, workspaceIds, record);

  return { requestIds };
};

type WorkspaceStorageTeardownOptions = OrganizationTeardownScope & {
  pagesMax?: number;
  workspaceId: SafeId<"workspace">;
};

/** Record every durable object class owned by one matter. */
const recordWorkspaceStorageTeardown = async ({
  organizationId,
  pagesMax = LIMITS.organizationStorageTeardownPagesMax,
  tx,
  workspaceId,
}: WorkspaceStorageTeardownOptions): Promise<OrganizationStorageTeardownResult> => {
  await releaseObjectCleanupIntentsForLifecycle(tx, {
    organizationId,
    type: "workspace",
    workspaceId,
  });
  const { record, requestIds } = createTeardownRecorder({
    createBoundError: () =>
      new WorkspaceStorageTeardownBoundError({
        message:
          "This matter holds more stored files than one deletion can clear.",
        workspaceId,
      }),
    organizationId,
    pagesMax,
    tx,
  });
  const scope = { organizationId, tx };

  await cancelRecoverableUploads(tx, [workspaceId]);
  await recordFieldFilePage(scope, workspaceId, record);
  await recordOcrDerivatives(scope, workspaceId, record);
  await recordDraftPage(scope, workspaceId, record);
  await recordFolioCollabRoomFilePage(scope, workspaceId, record);
  await recordPendingUploadPage(scope, workspaceId, record);
  await recordReportExportPage(scope, workspaceId, record);
  await recordChatAttachmentPage(scope, record, {
    type: "workspace",
    workspaceId,
  });

  return { requestIds };
};

/** The chats a matter's deletion takes with it, as a select of their ids. */
export const chatsOfDeletedMatter = ({
  organizationId,
  tx,
  workspaceId,
}: OrganizationTeardownScope & { workspaceId: SafeId<"workspace"> }) =>
  tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(
      and(
        eq(chatThreads.organizationId, organizationId),
        matterOwnedChatThread(workspaceId),
      ),
    );

/** A chat of the matter is being written: the same deletion works shortly. */
const matterChatsBusy = () =>
  new HandlerError({
    status: 409,
    code: MATTER_DELETION_BUSY_CODE,
    retryable: true,
    message:
      "A chat in this matter is being updated. Please try again shortly.",
  });

/**
 * Remove one matter's restrictive and derived rows after its storage keys have
 * been durably recorded. The caller owns authorization, the workspace lock,
 * processing fences, status transition, and audit event in this transaction.
 *
 * The rows of the matter's chats are held before the legal holds are read, so
 * what a chat drew on by then counts. The caller waits for those chats before
 * it takes the matter's row; one that joined the matter since is only tried
 * here. A chat this transaction did not hold is never deleted: the deletion
 * is refused for a retry, as it is when such a chat is busy.
 */
export const completeWorkspaceDeletion = async ({
  organizationId,
  pagesMax,
  tx,
  workspaceId,
}: WorkspaceStorageTeardownOptions): Promise<OrganizationStorageTeardownResult> => {
  await lockOrganizationObjectIntentsForLifecycle(tx, organizationId);
  await shareLegalHoldFences({ tx, organizationIds: [organizationId] });
  const deletedThreadIds = chatsOfDeletedMatter({
    organizationId,
    tx,
    workspaceId,
  });
  const chats = await Result.tryPromise({
    try: async () =>
      await lockChatThreadsNoWaitOnTx({ threadIds: deletedThreadIds, tx }),
    catch: (error) => error,
  });
  if (Result.isError(chats)) {
    abortTransaction(
      isPgError(chats.error, PG_ERROR.LOCK_NOT_AVAILABLE)
        ? matterChatsBusy()
        : chats.error,
    );
  }
  // What an earlier check in this transaction found is from before the rows
  // were held.
  forgetClearHoldTargets(tx);
  const hold = await requireNoHold({
    tx,
    organizationId,
    target: { type: "matterDeletion", workspaceId },
  });
  if (hold.isErr()) {
    abortTransaction(hold.error);
  }
  const teardown = await recordWorkspaceStorageTeardown({
    organizationId,
    ...(pagesMax === undefined ? {} : { pagesMax }),
    tx,
    workspaceId,
  });

  // audit: skip; storage-owning and derived rows of the audited matter delete.
  await tx
    .delete(userFiles)
    .where(inArray(userFiles.threadId, deletedThreadIds));
  const deletedThreads = await tx
    .delete(chatThreads)
    .where(
      and(
        eq(chatThreads.organizationId, organizationId),
        matterOwnedChatThread(workspaceId),
      ),
    )
    .returning({ id: chatThreads.id });
  if (
    !holdsChatThreadRows(
      tx,
      deletedThreads.map(({ id }) => id),
    )
  ) {
    abortTransaction(matterChatsBusy());
  }
  await tx
    .update(chatThreads)
    .set({
      contextMatterIds: sql`array_remove(${chatThreads.contextMatterIds}, ${workspaceId}::uuid)`,
    })
    .where(
      and(
        eq(chatThreads.organizationId, organizationId),
        sql`${chatThreads.contextMatterIds} @> ARRAY[${workspaceId}]::uuid[]`,
      ),
    );
  const matter = { organizationId, workspaceId };
  await tx.execute(matterDerivedRecordsDeletion(matter));
  await invalidateChatCompactionChains({
    threadIds: threadsCompactedFrom(matter),
    tx,
  });
  await tx
    .delete(propertyDependencies)
    .where(eq(propertyDependencies.workspaceId, workspaceId));
  await tx
    .update(member)
    .set({ lastActiveWorkspaceId: null })
    .where(eq(member.lastActiveWorkspaceId, workspaceId));
  const deletedWorkspaces = await tx
    .delete(workspaces)
    .where(
      and(
        eq(workspaces.id, workspaceId),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .returning({ id: workspaces.id });
  if (deletedWorkspaces.length !== 1) {
    throw new WorkspaceStorageTeardownStateError({
      message: "Matter deletion did not remove exactly one row.",
      workspaceId,
    });
  }

  return teardown;
};

export type OrganizationDeletionOutcome = {
  type: "deleted";
  requestIds: SafeId<"entityDeletionCleanupRequest">[];
  /** Tokens of the members' connections, for one attempt after the commit. */
  tokenRevocations: TokenRevocation[];
};

type CompleteOrganizationDeletionOptions = OrganizationTeardownOptions & {
  /** The owner deleting the organization. */
  deletedBy: SafeId<"user">;
};

/**
 * Complete one organization's deletion: keep the deleting owner's archive of
 * the audit trail when they hold one, record every storage-erasure
 * instruction, remove the chat rows that own storage, and delete the
 * organization, all inside the caller's single transaction. This is the only
 * place an organization row is deleted.
 *
 * The audit trail cascades with the organization. An owner's ready archive of
 * it is retained past the deletion; without one the trail goes with the
 * organization, which the owner confirmed. The archive and organization row
 * locks are taken first, in the registered order, and every audit insert
 * waits for the organization lock, so no audit row lands during the cascade.
 *
 * The organization row is deleted here rather than left to the caller so that
 * the instructions and the cascade that strands the objects commit together.
 * Recording the instructions in an earlier transaction would be the dangerous
 * ordering: were the cascade then to fail, the erasure worker would already
 * hold keys naming a live organization's documents. Committing both together
 * means the tombstones exist only in the world where the objects they name have
 * genuinely lost their rows.
 *
 * Chat attachments go for the same reason the matter deletion removes them:
 * `user_files.thread_id` is `ON DELETE RESTRICT`, so those rows do not leave on
 * their own, and the objects they name are the ones this teardown just
 * recorded. Their threads follow, which is also what lets the organization's
 * own cascade reach its matters, since `chat_threads.workspace_id` is
 * `ON DELETE RESTRICT` too.
 */
export const completeOrganizationDeletion = async ({
  deletedBy,
  organizationId,
  pagesMax,
  tx,
}: CompleteOrganizationDeletionOptions): Promise<OrganizationDeletionOutcome> => {
  await retainOrganizationAuditArchive({
    tx,
    organizationId,
    userId: deletedBy,
    lockOrganization: async () =>
      await lockOrganizationForLifecycle(tx, organizationId),
  });

  // Every deletion records the intent: a checkout can create the provider
  // record before any entitlement exists, and a missing record erases as done.
  await tx
    .insert(hostedCustomerErasures)
    .values({ externalCustomerRef: hostedExternalAccountRef(organizationId) })
    .onConflictDoNothing({
      target: hostedCustomerErasures.externalCustomerRef,
    });

  const teardown = await recordOrganizationStorageTeardown({
    organizationId,
    ...(pagesMax === undefined ? {} : { pagesMax }),
    tx,
  });

  const organizationThreadIds = tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(eq(chatThreads.organizationId, organizationId));
  const organizationWorkspaceIds = tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.organizationId, organizationId));

  // audit: skip — the storage-owning rows of the organization deletion the
  // endpoint already answers for.
  await tx
    .delete(userFiles)
    .where(inArray(userFiles.threadId, organizationThreadIds));
  await tx
    .delete(chatThreads)
    .where(eq(chatThreads.organizationId, organizationId));
  await tx
    .delete(propertyDependencies)
    .where(inArray(propertyDependencies.workspaceId, organizationWorkspaceIds));
  const tokenRevocations = await removeOrganizationMcpConnections(
    tx,
    organizationId,
  );
  // The organization delete guard admits exactly the row named here.
  await tx.execute(
    sql`SELECT pg_catalog.set_config(${SETTING_ORGANIZATION_DELETION_IDS}, ${organizationId}, true)`,
  );
  await tx.delete(organization).where(eq(organization.id, organizationId));

  return {
    type: "deleted",
    requestIds: teardown.requestIds,
    tokenRevocations,
  };
};
