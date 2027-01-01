import type { SQL } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import type {
  AiCellSettlement,
  ApiFileSecurityRejectionDetails,
} from "@stll/api-contract";
import type { EmailFilingRefusal } from "@stll/api-contract/correspondence";
import { DESKTOP_HANDOFF_FAILURE_REASONS } from "@stll/api-contract/desktop-handoff";
import { DOCUMENT_REFERENCE_MAX_LENGTH } from "@stll/api-contract/document-reference";
import type { DocumentTranslationSourceLanguageCode } from "@stll/api-contract/document-translation";

import { entityFeaturePolicies } from "@/api/db/entity-feature-policies";
import { DESKTOP_EDIT_FILE_TYPES } from "@/api/lib/desktop-edit-file-types";
import {
  FOLIO_COLLAB_CHECKPOINT_MAX_BYTES,
  FOLIO_COLLAB_CONTRIBUTOR_MAX_COUNT,
  FOLIO_COLLAB_ROOM_SEED_STATES,
  FOLIO_COLLAB_ROOM_SNAPSHOT_STATES,
  FOLIO_COLLAB_ROOM_UNSEEDED_STATES,
  FOLIO_COLLAB_SNAPSHOT_MAX_BYTES,
} from "@/api/lib/folio-collab-room-contract";
import type { FolioCollabSavedSnapshotCut } from "@/api/lib/folio-collab-room-contract";
import type { SkippedSkillFile } from "@/api/lib/skills/skipped-skill-file";

import { session as authSession } from "../auth-schema";
import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import { fieldsSetTogetherCheck } from "../field-groups";
import {
  deletionCleanupConstraints,
  deletionCleanupRetryColumns,
  destructiveEffectChunkColumns,
  destructiveEffectChunkConstraints,
} from "./cleanup-ledgers";
import {
  AGENDA_AVAILABILITIES,
  AGENDA_ITEM_KINDS,
  AGENDA_ITEM_SOURCES,
  AGENDA_SENSITIVITIES,
  ENTITY_DELETION_CLEANUP_STATUSES,
  ENTITY_KINDS,
  isNotNull,
  jsonb,
  LIST_ITEM_TYPES,
  namedWorkspacePolicies,
  organization,
  organizationCheck,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  stella,
  TASK_ASSIGNEE_ROLES,
  timestamptz,
  user,
  workspaceCheck,
  wsOrganizationPolicies,
  wsPolicies,
} from "./common";
import type {
  AgendaAttendee,
  AgendaExternalData,
  AgendaParticipant,
  AgendaRecurrence,
  AnyPgColumn,
  BoundingBoxes,
  CellMetadata,
  DocumentSource,
  EntityDeletionCleanupStatus,
  FieldContent,
  ImportDocumentSource,
  JustificationContent,
  LinkMetadata,
  SafeId,
} from "./common";
import { workspaces } from "./contacts";
import { properties } from "./properties";

const LIST_ITEM_TYPE_SQL_VALUES = LIST_ITEM_TYPES.map((itemType) =>
  sql.raw(`'${itemType}'`),
);

const ENTITY_DELETION_CLEANUP_STATUS_SQL_VALUES =
  ENTITY_DELETION_CLEANUP_STATUSES.map((status) => sql.raw(`'${status}'`));

export const entities = p.pgTable(
  "entities",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"entity">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    kind: p.text("kind", { enum: ENTITY_KINDS }).notNull().default("document"),
    listItemType: p.text("list_item_type", { enum: LIST_ITEM_TYPES }),
    parentId: safeUuid<"entity">("parent_id").references(
      (): AnyPgColumn => entities.id,
      {
        onDelete: "set null",
      },
    ),
    name: p.text("name").notNull(),
    // The root of a copy records its source so a caller-provided
    // target identity can be replayed without creating another document.
    duplicateSourceEntityId: safeUuid<"entity">("duplicate_source_entity_id"),
    displayName: p
      .varchar("display_name", { length: 512 })
      .notNull()
      .default("Untitled"),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    lastEditedBy: p
      .text("last_edited_by")
      .references(() => user.id, { onDelete: "set null" }),
    currentVersionId: safeUuid<"entityVersion">(
      "current_version_id",
    ).references((): AnyPgColumn => entityVersions.id, {
      onDelete: "restrict",
    }),
    /** Sequential document number within the workspace (null for folders). */
    docSequence: p.integer("doc_sequence"),
    status: p.varchar({ length: 32 }),
    priority: p.varchar({ length: 16 }),
    dueDate: p.date("due_date", { mode: "string" }),
    agendaKind: p.text("agenda_kind", { enum: AGENDA_ITEM_KINDS }),
    startAt: timestamptz("start_at"),
    endAt: timestamptz("end_at"),
    occurredAt: timestamptz("occurred_at"),
    remindAt: timestamptz("remind_at"),
    allDay: p.boolean("all_day").notNull().default(false),
    timeZone: p.varchar("time_zone", { length: 64 }),
    location: p.text("location"),
    onlineMeetingUrl: p.text("online_meeting_url"),
    availability: p.text("availability", { enum: AGENDA_AVAILABILITIES }),
    sensitivity: p.text("sensitivity", { enum: AGENDA_SENSITIVITIES }),
    organizer: jsonb("organizer").$type<AgendaParticipant | null>(),
    attendees: jsonb("attendees").$type<AgendaAttendee[] | null>(),
    recurrence: jsonb("recurrence").$type<AgendaRecurrence | null>(),
    agendaSource: p.text("agenda_source", { enum: AGENDA_ITEM_SOURCES }),
    externalSource: p.varchar("external_source", { length: 64 }),
    externalId: p.varchar("external_id", { length: 256 }),
    externalChangeKey: p.varchar("external_change_key", { length: 512 }),
    externalICalUid: p.varchar("external_ical_uid", { length: 512 }),
    externalData: jsonb("external_data").$type<AgendaExternalData | null>(),
    readOnly: p.boolean("read_only").notNull().default(false),
    sortOrder: p.varchar("sort_order", { length: 64 }),
    /** Structured metadata for non-document entity kinds (e.g. links). */
    metadata: jsonb().$type<LinkMetadata | null>(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").defaultNow(),
  },
  (table) => [
    p.index("entities_workspace_id_idx").on(table.workspaceId),
    p
      .index("entities_ws_created_at_id_idx")
      .on(table.workspaceId, table.createdAt, table.id),
    p
      .index("entities_ws_updated_at_id_idx")
      .on(table.workspaceId, table.updatedAt, table.id),
    p
      .index("entities_ws_updated_at_coalesce_id_idx")
      .on(
        table.workspaceId,
        sql`COALESCE(${table.updatedAt}, '0001-01-01 00:00:00+00'::timestamptz)`,
        table.id,
      ),
    p
      .index("entities_ws_display_name_id_idx")
      .on(table.workspaceId, table.displayName, table.id),
    p
      .index("entities_ws_kind_created_at_id_idx")
      .on(table.workspaceId, table.kind, table.createdAt, table.id),
    p
      .index("entities_parent_id_idx")
      .on(table.parentId)
      .where(isNotNull(table.parentId)),
    p
      .index("entities_ws_editor_updated_idx")
      .on(table.workspaceId, table.lastEditedBy, table.updatedAt)
      .where(sql`${table.kind} = 'document'`),
    p.index("entities_workspace_name_idx").on(table.workspaceId, table.name),
    p
      .uniqueIndex("entities_ws_doc_seq_uidx")
      .on(table.workspaceId, table.docSequence)
      .where(isNotNull(table.docSequence)),
    p.unique("entities_id_ws_unq").on(table.id, table.workspaceId),
    p
      .index("entities_workspace_status_idx")
      .on(table.workspaceId, table.status)
      .where(isNotNull(table.status)),
    p
      .index("entities_workspace_priority_idx")
      .on(table.workspaceId, table.priority)
      .where(isNotNull(table.priority)),
    p
      .index("entities_due_date_idx")
      .on(table.workspaceId, table.dueDate)
      .where(isNotNull(table.dueDate)),
    ...entityFeatureGateChecks(table),
    p.check(
      "entities_list_item_type_task_only",
      sql`${table.listItemType} IS NULL OR (${table.kind} = 'task' AND ${table.listItemType} IN (${sql.join(LIST_ITEM_TYPE_SQL_VALUES, sql`, `)}))`,
    ),
    p
      .index("entities_agenda_kind_idx")
      .on(table.workspaceId, table.agendaKind)
      .where(isNotNull(table.agendaKind)),
    p
      .index("entities_agenda_start_at_idx")
      .on(table.workspaceId, table.startAt)
      .where(isNotNull(table.startAt)),
    p
      .index("entities_agenda_occurred_at_idx")
      .on(table.workspaceId, table.occurredAt)
      .where(isNotNull(table.occurredAt)),
    p
      .uniqueIndex("entities_agenda_external_uidx")
      .on(table.workspaceId, table.externalSource, table.externalId)
      .where(isNotNull(table.externalId)),
    p
      .index("entities_agenda_ical_uid_idx")
      .on(table.workspaceId, table.externalICalUid)
      .where(isNotNull(table.externalICalUid)),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.parentId, { target: "entities", kind: "context" }],
        [
          table.currentVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
      ]),
    }),
  ],
);

/**
 * Durable S3 cleanup work created in the same transaction as an entity delete.
 *
 * This table has NO foreign keys, to any ancestor, including `organization`.
 * That is load-bearing, not an oversight, and `entities.test.ts` fails if one
 * is added. The reason is that `s3_keys` is the only surviving record of which
 * objects to erase: every S3 deletion in the codebase is key-driven from rows
 * like this one (`deleteS3Keys` in `lib/files/utils.ts`), nothing anywhere
 * lists an S3 prefix, and the documents bucket expires only `tmp/` and
 * `exports/` keys, never a finalized `{org}/{workspace}/{file}` key. So a
 * cascade here does not clean up: it destroys the erasure instructions while
 * the objects they name still exist, and no later process can rediscover them.
 *
 * Adding an ancestor reference is therefore only safe once that ancestor's
 * deletion performs its own storage teardown. Until then the row must outlive
 * every ancestor, and tenancy stays a plain column that the RLS policy reads.
 */
export const entityDeletionCleanupRequests = p.pgTable(
  "entity_deletion_cleanup_requests",
  {
    id: pUuid<"entityDeletionCleanupRequest">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    /**
     * The matter whose storage this page erases, or null for keys the
     * organization owns directly (`{org}/templates/…`, `{org}/style-sets/…`,
     * and the user-prefixed chat objects, none of which sit under a matter).
     * Organization deletion records both kinds, so the column states which
     * scope a page came from rather than forcing a matter onto keys that
     * never had one.
     */
    workspaceId: safeWorkspaceId("workspace_id"),
    s3Keys: p.text("s3_keys").array().notNull(),
    status: p
      .text("status", { enum: ENTITY_DELETION_CLEANUP_STATUSES })
      .$type<EntityDeletionCleanupStatus>()
      .notNull()
      .default("pending"),
    ...deletionCleanupRetryColumns(),
  },
  (table) => [
    ...deletionCleanupConstraints({
      table,
      prefix: "entity_deletion_cleanup",
      statusSqlValues: ENTITY_DELETION_CLEANUP_STATUS_SQL_VALUES,
    }),
    // The delete request may create this outbox row through its scoped
    // transaction; all later reads and state transitions are root-worker only.
    p.pgPolicy("entity_deletion_cleanup_insert", {
      for: "insert",
      to: stella,
      withCheck: sql`(workspace_id IS NULL OR ${workspaceCheck}) AND ${organizationCheck}`,
    }),
  ],
);

/**
 * Root-worker-only, bounded S3 deletion effects materialized from one durable
 * entity-cleanup request.
 */
export const entityDeletionEffectChunks = p.pgTable.withRLS(
  "entity_deletion_effect_chunks",
  {
    id: pUuid<"entityDeletionEffectChunk">().primaryKey(),
    requestId: safeUuid<"entityDeletionCleanupRequest">("request_id").notNull(),
    ...destructiveEffectChunkColumns(),
  },
  (table) =>
    destructiveEffectChunkConstraints({
      table,
      requestIdColumn: entityDeletionCleanupRequests.id,
      prefix: "entity_deletion_effect_chunks",
    }),
);

export const taskAssignees = p.pgTable(
  "task_assignees",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"taskAssignee">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entityId: safeUuid<"entity">("entity_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: p.text("role", { enum: TASK_ASSIGNEE_ROLES }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.index("task_assignees_workspace_id_idx").on(table.workspaceId),
    p.index("task_assignees_entity_id_idx").on(table.entityId),
    p.index("task_assignees_user_id_idx").on(table.userId),
    p
      .uniqueIndex("task_assignees_entity_user_uidx")
      .on(table.entityId, table.userId),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);

export const entityLinks = p.pgTable(
  "entity_links",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"entityLink">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sourceEntityId: safeUuid<"entity">("source_entity_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    targetEntityId: safeUuid<"entity">("target_entity_id")
      .notNull()
      .references(() => entities.id, { onDelete: "cascade" }),
    linkType: p
      .varchar("link_type", { length: 32 })
      .notNull()
      .default("related"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.index("entity_links_workspace_id_idx").on(table.workspaceId),
    p.index("entity_links_source_idx").on(table.sourceEntityId),
    p.index("entity_links_target_idx").on(table.targetEntityId),
    p
      .uniqueIndex("entity_links_source_target_uidx")
      .on(table.sourceEntityId, table.targetEntityId),
    p
      .uniqueIndex("entity_links_pair_uidx")
      .using(
        "btree",
        sql`LEAST(${table.sourceEntityId}, ${table.targetEntityId})`,
        sql`GREATEST(${table.sourceEntityId}, ${table.targetEntityId})`,
      ),
    p.check(
      "entity_links_no_self_ref_check",
      sql`${table.sourceEntityId} != ${table.targetEntityId}`,
    ),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.sourceEntityId, { target: "entities", kind: "owned-content" }],
        [table.targetEntityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);

export const entityVersions = p.pgTable(
  "entity_versions",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"entityVersion">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    versionNumber: p.integer("version_number").notNull().default(1),
    /** Refusal for the projected email file in this version, cleared on a successful replay. */
    emailFilingRefusal: jsonb("email_filing_refusal").$type<{
      sourceFileId: string;
      reason: EmailFilingRefusal;
    }>(),
    /** Frozen human-readable reference (e.g. "2026/001/015.v3"). */
    stamp: p.varchar("stamp", { length: DOCUMENT_REFERENCE_MAX_LENGTH }),
    /** User-assigned workflow label (e.g. "Internal draft", "Final version"). */
    label: p.varchar("label", { length: 128 }),
    /** Free-text note describing this version. */
    description: p.varchar("description", { length: 1024 }),
    /** Word-level diff stats vs previous version (computed on finalization). */
    diffWordsAdded: p.integer("diff_words_added"),
    diffWordsRemoved: p.integer("diff_words_removed"),
    /** Globally unique verification code (no stl: prefix). */
    verificationCode: p.varchar("verification_code", {
      length: 16,
    }),
    /** User who created this version (uploader, desktop editor, or restorer). */
    createdBy: p.text("created_by"),
    /**
     * Provenance of this version's bytes (see {@link DocumentSource}). A
     * discriminated union, not a boolean. Null on legacy rows and creation
     * paths not yet threaded.
     */
    source: jsonb("source").$type<DocumentSource | null>(),
    collaborationContributorUserIds: jsonb(
      "collaboration_contributor_user_ids",
    ).$type<string[] | null>(),
    /**
     * The document's own language as declared by DOCX `w:lang` run defaults
     * (see `lib/document-translation/docx-language.ts`), stored as a
     * `DOCUMENT_TRANSLATION_SOURCE_LANGUAGES` code: BCP-47 shaped, e.g. `CS`,
     * `EN-GB`, `PT-PT`. Native extraction writes it once. Null means the DOCX
     * has no usable declaration, predates this metadata, or is another format.
     */
    detectedLanguage: p
      .varchar("detected_language", { length: 10 })
      .$type<DocumentTranslationSourceLanguageCode>(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    /**
     * Version tombstone. Deleting a version sets `deletedAt` and keeps the
     * row, its fields and their storage objects; a non-null `deletedAt` hides
     * the version from every read / list / restore / download path. Moving
     * the document to another matter carries its tombstones with it,
     * `deletedAt`/`deletedBy` unchanged. Deleting the whole document removes
     * all of its versions, tombstones included, with their objects.
     * `deletedBy` mirrors `createdBy` (plain user id, no FK) so the actor
     * survives a user deletion.
     */
    deletedAt: timestamptz("deleted_at"),
    deletedBy: p.text("deleted_by"),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .uniqueIndex("entity_versions_id_entity_ws_uidx")
      .on(table.id, table.entityId, table.workspaceId),
    p
      .uniqueIndex("entity_versions_entity_number_uidx")
      .on(table.entityId, table.versionNumber),
    p.check(
      "entity_versions_collaboration_contributors_check",
      sql`${table.collaborationContributorUserIds} IS NULL OR (jsonb_typeof(${table.collaborationContributorUserIds}) = 'array' AND jsonb_array_length(${table.collaborationContributorUserIds}) <= ${FOLIO_COLLAB_CONTRIBUTOR_MAX_COUNT})`,
    ),
    p.index("entity_versions_entity_id_idx").on(table.entityId),
    // Equality reads need the heap's row-local gate; hash lookup avoids repeated
    // B-tree levels when search checks the current version for each match.
    p.index("entity_versions_id_hash_idx").using("hash", table.id),
    p
      .index("entity_versions_stamp_idx")
      .on(table.stamp)
      .where(isNotNull(table.stamp)),
    p
      .uniqueIndex("entity_versions_vcode_uidx")
      .on(table.verificationCode)
      .where(isNotNull(table.verificationCode)),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p.index("entity_versions_workspace_id_idx").on(table.workspaceId),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);

export const entityVersionAiSummaries = p.pgTable(
  "entity_version_ai_summaries",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"entityVersionAiSummary">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id")
      .notNull()
      .references(() => entityVersions.id, { onDelete: "cascade" }),
    promptVersion: p.smallint("prompt_version").notNull(),
    sourceTextHash: p.varchar("source_text_hash", { length: 64 }).notNull(),
    summary: p.text().notNull(),
    language: p.varchar("language", { length: 10 }),
    modelProvider: p.varchar("model_provider", { length: 64 }).notNull(),
    modelId: p.varchar("model_id", { length: 256 }).notNull(),
    generatedAt: timestamptz("generated_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.index("entity_version_ai_summaries_workspace_idx").on(table.workspaceId),
    p.index("entity_version_ai_summaries_entity_idx").on(table.entityId),
    p
      .uniqueIndex("entity_version_ai_summaries_version_prompt_uidx")
      .on(table.entityVersionId, table.promptVersion),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "entity_version_ai_summaries_workspace_organization_fk",
      })
      .onDelete("cascade"),
    ...wsOrganizationPolicies("entity_version_ai_summaries", {
      columns: table,
      references: new Map([
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);

export const DESKTOP_EDIT_SESSION_STATUSES = [
  "open",
  "finalized",
  "cancelled",
  // Ended by somebody else; what it had saved is kept for recovery for a while.
  "revoked",
  "expired",
] as const;

/** Why an edit was `revoked`. Null for one whose reason only the audit log has. */
export const DESKTOP_EDIT_CLOSE_REASONS = [
  "access_removed",
  "version_withdrawn",
  "document_deleted",
] as const;
export type DesktopEditCloseReason =
  (typeof DESKTOP_EDIT_CLOSE_REASONS)[number];

const DESKTOP_EDIT_CLOSE_REASON_SQL_VALUES = sql.raw(
  DESKTOP_EDIT_CLOSE_REASONS.map((reason) => `'${reason}'`).join(", "),
);

const DESKTOP_EDIT_FILE_TYPE_SQL_VALUES = sql.raw(
  DESKTOP_EDIT_FILE_TYPES.map((fileType) => `'${fileType}'`).join(", "),
);

/** A person a comment names, before any stored version holds the comment. */
export type CommentMentionIntent = {
  /**
   * One request of the author, as a comment's number can be used again. The
   * mention it brings about is stored under it, so it tells of one comment.
   */
  id: SafeId<"documentCommentMention">;
  authorId: SafeId<"user">;
  /** The comment's `w:id` in the document being edited. */
  commentId: number;
  /** The mention as the comment must write it: `@Name`. */
  label: string;
  userId: SafeId<"user">;
  /**
   * The name a shared edit writes its author's comments under, which tells
   * them from a colleague's. Null in a draft only its author writes in.
   */
  writtenAs: string | null;
};

export type FolioCollabTokenPermissions = {
  canEdit: boolean;
};

export const desktopEditSessions = p.pgTable(
  "desktop_edit_sessions",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"desktopEditSession">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The edited document. Null once a kept draft has outlived it. */
    entityId: safeUuid<"entity">("entity_id"),
    propertyId: safeUuid<"property">("property_id").notNull(),
    /** The version the edit began on. Null together with the document. */
    baseVersionId: safeUuid<"entityVersion">("base_version_id").references(
      () => entityVersions.id,
      { onDelete: "cascade" },
    ),
    finalizedVersionId: safeUuid<"entityVersion">(
      "finalized_version_id",
    ).references(() => entityVersions.id, { onDelete: "set null" }),
    createdBy: p
      .text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    status: p
      .text("status", { enum: DESKTOP_EDIT_SESSION_STATUSES })
      .notNull()
      .default("open"),
    closeReason: p.text("close_reason", { enum: DESKTOP_EDIT_CLOSE_REASONS }),
    fileType: p.text("file_type", { enum: DESKTOP_EDIT_FILE_TYPES }).notNull(),
    fileName: p.varchar("file_name", { length: 256 }).notNull(),
    checkpointFileId: safeUuid<"userFile">("checkpoint_file_id").notNull(),
    checkpointSha256Hex: p.varchar("checkpoint_sha256_hex", { length: 64 }),
    checkpointSizeBytes: p.integer("checkpoint_size_bytes"),
    checkpointScanWarnings: jsonb("checkpoint_scan_warnings").$type<
      string[] | null
    >(),
    checkpointUpdatedAt: timestamptz("checkpoint_updated_at"),
    /**
     * Until when a link given out for the file in `checkpointFileId` is good.
     * Null while none was given out for it, as after each save, which stores a
     * new file.
     */
    checkpointLinkExpiresAt: timestamptz("checkpoint_link_expires_at"),
    /** People named in comments of this draft, told once a version holds them. */
    commentMentionIntents: jsonb("comment_mention_intents").$type<
      CommentMentionIntent[]
    >(),
    sessionTokenHash: p.varchar("session_token_hash", { length: 64 }).notNull(),
    tokenExpiresAt: timestamptz("token_expires_at").notNull(),
    takeoverRequestedBy: p
      .text("takeover_requested_by")
      .references(() => user.id, { onDelete: "set null" }),
    takeoverRequestedAt: timestamptz("takeover_requested_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    closedAt: timestamptz("closed_at"),
    // A browser has no local file to recover after a crash.
    onExpiry: p
      .text("on_expiry", { enum: ["expire", "finalize"] })
      .notNull()
      .default("expire"),
    expiryNotificationPublishedAt: timestamptz(
      "expiry_notification_published_at",
    ),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.index("desktop_edit_sessions_workspace_id_idx").on(table.workspaceId),
    p.index("desktop_edit_sessions_entity_id_idx").on(table.entityId),
    p.index("desktop_edit_sessions_property_id_idx").on(table.propertyId),
    p
      .index("desktop_edit_sessions_base_version_id_idx")
      .on(table.baseVersionId),
    p
      .uniqueIndex("desktop_edit_sessions_session_token_hash_uidx")
      .on(table.sessionTokenHash),
    p
      .uniqueIndex("desktop_edit_sessions_open_uidx")
      .on(table.createdBy, table.entityId, table.propertyId)
      .where(sql`${table.status} = 'open'`),
    // Closed sessions stay too, and an account's end reads them all.
    p.index("desktop_edit_sessions_created_by_idx").on(table.createdBy),
    // Selects the oldest live session per entity for table/window reads.
    p
      .index("desktop_edit_sessions_live_entity_created_id_idx")
      .on(table.workspaceId, table.entityId, table.createdAt, table.id)
      .where(sql`${table.status} = 'open'`),
    // Serves the hourly expiry sweep: scan open sessions ordered by token TTL.
    p
      .index("desktop_edit_sessions_open_token_expires_idx")
      .on(table.tokenExpiresAt)
      .where(sql`${table.status} = 'open'`),
    p
      .index("desktop_edit_sessions_expired_unnotified_idx")
      .on(table.closedAt)
      .where(
        sql`${table.status} = 'expired' AND ${table.expiryNotificationPublishedAt} IS NULL`,
      ),
    p.check(
      "desktop_edit_sessions_file_type_check",
      sql`${table.fileType} in (${DESKTOP_EDIT_FILE_TYPE_SQL_VALUES})`,
    ),
    p.check(
      "desktop_edit_sessions_close_reason_check",
      sql`${table.closeReason} IS NULL OR (${table.status} = 'revoked' AND ${table.closeReason} in (${DESKTOP_EDIT_CLOSE_REASON_SQL_VALUES}))`,
    ),
    // Only a kept draft may be without its document, and then without both.
    p.check(
      "desktop_edit_sessions_document_check",
      sql`(${table.entityId} IS NOT NULL AND ${table.baseVersionId} IS NOT NULL) OR (${table.entityId} IS NULL AND ${table.baseVersionId} IS NULL AND ${table.status} = 'revoked')`,
    ),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.propertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
      })
      .onDelete("cascade"),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [
          table.baseVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [
          table.finalizedVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
    p
      .index("desktop_edit_sessions_ef_finalized_version_id_idx")
      .on(table.finalizedVersionId),
  ],
);

export type DesktopEditLinkedAccountSnapshot = {
  email: string;
  name: string | null;
  verifiedAt: string;
};

export const desktopEditHandoffs = p.pgTable(
  "desktop_edit_handoffs",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"desktopEditHandoff">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    propertyId: safeUuid<"property">("property_id").notNull(),
    createdBy: p
      .text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenHash: p.varchar("token_hash", { length: 64 }).notNull(),
    apiBaseUrl: p.text("api_base_url").notNull(),
    linkedAccount: jsonb(
      "linked_account",
    ).$type<DesktopEditLinkedAccountSnapshot | null>(),
    forceTakeover: p.boolean("force_takeover").notNull().default(false),
    expiresAt: timestamptz("expires_at").notNull(),
    consumedAt: timestamptz("consumed_at"),
    failedAt: timestamptz("failed_at"),
    failureReason: p.text("failure_reason", {
      enum: DESKTOP_HANDOFF_FAILURE_REASONS,
    }),
    desktopSessionId: safeUuid<"desktopEditSession">("desktop_session_id"),
    openedAt: timestamptz("opened_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.check(
      "desktop_edit_handoffs_failure_check",
      sql`(${table.failedAt} is null and ${table.failureReason} is null) or (${table.failedAt} is not null and ${table.consumedAt} is null and ${table.openedAt} is null and ${table.failureReason} is not null and ${table.failureReason} in (${sql.raw(DESKTOP_HANDOFF_FAILURE_REASONS.map((reason) => `'${reason}'`).join(", "))}))`,
    ),
    p.index("desktop_edit_handoffs_workspace_id_idx").on(table.workspaceId),
    p.index("desktop_edit_handoffs_expires_at_idx").on(table.expiresAt),
    p
      .index("desktop_edit_handoffs_workspace_created_by_idx")
      .on(table.workspaceId, table.createdBy),
    p.index("desktop_edit_handoffs_created_by_idx").on(table.createdBy),
    p.uniqueIndex("desktop_edit_handoffs_token_hash_uidx").on(table.tokenHash),
    p
      .foreignKey({
        columns: [table.desktopSessionId],
        foreignColumns: [desktopEditSessions.id],
        name: "desktop_edit_handoffs_desktop_session_fk",
      })
      .onDelete("set null"),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.propertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
      })
      .onDelete("cascade"),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [
          table.desktopSessionId,
          { kind: "owned-by-parent", parent: desktopEditSessions },
        ],
      ]),
    }),
    p
      .index("desktop_edit_handoffs_ef_desktop_session_id_idx")
      .on(table.desktopSessionId),
    p
      .index("desktop_edit_handoffs_ef_entity_id_idx")
      .on(table.workspaceId, table.entityId),
  ],
);

const FOLIO_COLLAB_ROOM_SEED_STATE_SQL_VALUES = sql.raw(
  FOLIO_COLLAB_ROOM_SEED_STATES.map((state) => `'${state}'`).join(", "),
);
const FOLIO_COLLAB_ROOM_UNSEEDED_STATE_SQL_VALUES = sql.raw(
  FOLIO_COLLAB_ROOM_UNSEEDED_STATES.map((state) => `'${state}'`).join(", "),
);

const FOLIO_COLLAB_ROOM_SNAPSHOT_STATE_SQL_VALUES = sql.raw(
  FOLIO_COLLAB_ROOM_SNAPSHOT_STATES.map((state) => `'${state}'`).join(", "),
);

export const folioCollabRooms = p.pgTable(
  "folio_collab_rooms",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"folioCollabRoom">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    propertyId: safeUuid<"property">("property_id").notNull(),
    generation: p.bigint("generation", { mode: "number" }).notNull().default(0),
    /** The last term issued to a native room authority, or zero before takeover. */
    authorityTerm: p.integer("authority_term").notNull().default(0),
    baseVersionId: safeUuid<"entityVersion">("base_version_id").notNull(),
    sourceVersionId: safeUuid<"entityVersion">("source_version_id").notNull(),
    fileName: p.varchar("file_name", { length: 256 }).notNull(),
    yjsSnapshotFileId: safeUuid<"userFile">("yjs_snapshot_file_id").notNull(),
    yjsSnapshotRevision: p
      .bigint("yjs_snapshot_revision", { mode: "number" })
      .notNull()
      .default(0),
    /** Immutable snapshot hash bound to its saved DOCX version; null for unknown historical cuts. */
    savedSnapshotCut:
      jsonb("saved_snapshot_cut").$type<FolioCollabSavedSnapshotCut>(),
    yjsSnapshotSizeBytes: p.integer("yjs_snapshot_size_bytes"),
    yjsSnapshotUpdatedAt: timestamptz("yjs_snapshot_updated_at"),
    docxCheckpointFileId: safeUuid<"userFile">(
      "docx_checkpoint_file_id",
    ).notNull(),
    docxCheckpointSha256Hex: p.varchar("docx_checkpoint_sha256_hex", {
      length: 64,
    }),
    /** Persisted snapshot hash captured with this checkpoint, before any normalization. */
    docxCheckpointSnapshotSha256Hex: p.varchar(
      "docx_checkpoint_snapshot_sha256_hex",
      {
        length: 64,
      },
    ),
    docxCheckpointSizeBytes: p.integer("docx_checkpoint_size_bytes"),
    docxCheckpointScanWarnings: jsonb("docx_checkpoint_scan_warnings").$type<
      string[] | null
    >(),
    docxCheckpointUpdatedAt: timestamptz("docx_checkpoint_updated_at"),
    /** People named in comments of this room, told once a version holds them. */
    commentMentionIntents: jsonb("comment_mention_intents").$type<
      CommentMentionIntent[]
    >(),
    seedState: p
      .text("seed_state", { enum: FOLIO_COLLAB_ROOM_SEED_STATES })
      .notNull()
      .default("empty"),
    seedClaimedBy: p.text("seed_claimed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    seedClaimedAt: timestamptz("seed_claimed_at"),
    seededAt: timestamptz("seeded_at"),
    // Set when recovery discarded known or possible unsaved changes; cleared
    // after reseeding, so the seeding client can report the recovery.
    snapshotRecoveredAt: timestamptz("snapshot_recovered_at"),
    lastActivityAt: timestamptz("last_activity_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .uniqueIndex("folio_collab_rooms_target_uidx")
      .on(table.workspaceId, table.entityId, table.propertyId),
    p
      .index("folio_collab_rooms_seed_claimed_by_idx")
      .on(table.seedClaimedBy)
      .where(sql`${table.seedClaimedBy} IS NOT NULL`),
    p
      .uniqueIndex("folio_collab_rooms_id_workspace_uidx")
      .on(table.id, table.workspaceId),
    p
      .index("folio_collab_rooms_workspace_entity_idx")
      .on(table.workspaceId, table.entityId),
    p
      .index("folio_collab_rooms_workspace_property_idx")
      .on(table.workspaceId, table.propertyId),
    p
      .index("folio_collab_rooms_workspace_activity_idx")
      .on(table.workspaceId, table.lastActivityAt),
    p
      .index("folio_collab_rooms_workspace_source_version_idx")
      .on(table.workspaceId, table.sourceVersionId),
    p.check(
      "folio_collab_rooms_generation_check",
      sql`${table.generation} >= 0`,
    ),
    p.check(
      "folio_collab_rooms_snapshot_revision_check",
      sql`${table.yjsSnapshotRevision} >= 0`,
    ),
    p.check(
      "folio_collab_rooms_snapshot_revision_seed_check",
      sql`(
        (${table.seedState} IN (${FOLIO_COLLAB_ROOM_UNSEEDED_STATE_SQL_VALUES}) AND ${table.yjsSnapshotRevision} = 0)
        OR (${table.seedState} IN (${FOLIO_COLLAB_ROOM_SNAPSHOT_STATE_SQL_VALUES}) AND ${table.yjsSnapshotRevision} > 0)
      )`,
    ),
    p.check(
      "folio_collab_rooms_seed_state_check",
      sql`${table.seedState} in (${FOLIO_COLLAB_ROOM_SEED_STATE_SQL_VALUES})`,
    ),
    p.check(
      "folio_collab_rooms_seed_fields_check",
      sql`(
        (${table.seedState} = 'empty' AND ${table.seedClaimedBy} IS NULL AND ${table.seedClaimedAt} IS NULL AND ${table.seededAt} IS NULL AND ${table.yjsSnapshotSizeBytes} IS NULL AND ${table.yjsSnapshotUpdatedAt} IS NULL)
        OR (${table.seedState} = 'claimed' AND ${table.seedClaimedBy} IS NOT NULL AND ${table.seedClaimedAt} IS NOT NULL AND ${table.seededAt} IS NULL AND ((${table.yjsSnapshotRevision} = 0 AND ${table.yjsSnapshotSizeBytes} IS NULL AND ${table.yjsSnapshotUpdatedAt} IS NULL) OR (${table.yjsSnapshotRevision} > 0 AND ${table.yjsSnapshotSizeBytes} IS NOT NULL AND ${table.yjsSnapshotUpdatedAt} IS NOT NULL)))
        OR (${table.seedState} = 'seeded' AND ${table.seedClaimedAt} IS NOT NULL AND ${table.seededAt} IS NOT NULL AND ${table.yjsSnapshotSizeBytes} IS NOT NULL AND ${table.yjsSnapshotUpdatedAt} IS NOT NULL)
      )`,
    ),
    p.check(
      "folio_collab_rooms_snapshot_size_check",
      sql`${table.yjsSnapshotSizeBytes} IS NULL OR (${table.yjsSnapshotSizeBytes} >= 0 AND ${table.yjsSnapshotSizeBytes} <= ${FOLIO_COLLAB_SNAPSHOT_MAX_BYTES})`,
    ),
    p.check(
      "folio_collab_rooms_checkpoint_size_check",
      sql`${table.docxCheckpointSizeBytes} IS NULL OR (${table.docxCheckpointSizeBytes} >= 0 AND ${table.docxCheckpointSizeBytes} <= ${FOLIO_COLLAB_CHECKPOINT_MAX_BYTES})`,
    ),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "folio_collab_rooms_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.propertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
        name: "folio_collab_rooms_property_workspace_fk",
      })
      .onDelete("cascade"),
    p.foreignKey({
      columns: [table.baseVersionId, table.entityId, table.workspaceId],
      foreignColumns: [
        entityVersions.id,
        entityVersions.entityId,
        entityVersions.workspaceId,
      ],
      name: "folio_collab_rooms_base_version_entity_workspace_fk",
    }),
    p.foreignKey({
      columns: [table.sourceVersionId, table.entityId, table.workspaceId],
      foreignColumns: [
        entityVersions.id,
        entityVersions.entityId,
        entityVersions.workspaceId,
      ],
      name: "folio_collab_rooms_source_version_entity_workspace_fk",
    }),
    ...namedWorkspacePolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [
          table.baseVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [
          table.sourceVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
      ]),
    }),
    p
      .index("folio_collab_rooms_ef_base_version_id_idx")
      .on(table.workspaceId, table.baseVersionId),
  ],
);

const folioCollabRecordsOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.folio_collab_room_records'::regclass)`;

export const folioCollabRoomRecords = p.pgTable(
  "folio_collab_room_records",
  {
    ...entityFeatureGateColumns(),
    roomId: safeUuid<"folioCollabRoom">("room_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    /** Position in the record log, including lease records. */
    seq: p.integer("seq").notNull(),
    /** Holder term under which this record was appended. */
    term: p.integer("term").notNull(),
    record: jsonb("record").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.primaryKey({
      name: "folio_collab_room_records_pkey",
      columns: [table.roomId, table.seq],
    }),
    p
      .foreignKey({
        columns: [table.roomId, table.workspaceId],
        foreignColumns: [folioCollabRooms.id, folioCollabRooms.workspaceId],
        name: "folio_collab_room_records_room_workspace_fk",
      })
      .onDelete("cascade"),
    p.check("folio_collab_room_records_seq_check", sql`${table.seq} >= 0`),
    p.check("folio_collab_room_records_term_check", sql`${table.term} > 0`),
    ...entityFeaturePolicies(
      table,
      new Map([
        [table.roomId, { kind: "owned-by-parent", parent: folioCollabRooms }],
      ]),
    ),
    p.pgPolicy("folio_collab_room_records_owner", {
      for: "all",
      to: "public",
      using: folioCollabRecordsOwner,
      withCheck: folioCollabRecordsOwner,
    }),
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: sql`${workspaceCheck} AND EXISTS (
        SELECT 1 FROM public.folio_collab_rooms AS room
        WHERE room.id = ${table.roomId} AND room.workspace_id = ${table.workspaceId}
      )`,
    }),
  ],
);

export const folioCollabRoomTokens = p.pgTable(
  "folio_collab_room_tokens",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"folioCollabRoomToken">().primaryKey(),
    roomId: safeUuid<"folioCollabRoom">("room_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sourceSessionId: p
      .text("source_session_id")
      .references(() => authSession.id, { onDelete: "cascade" }),
    tokenHash: p.varchar("token_hash", { length: 64 }).notNull(),
    generation: p.bigint("generation", { mode: "number" }).notNull(),
    permissions: jsonb("permissions")
      .$type<FolioCollabTokenPermissions>()
      .notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .index("folio_collab_room_tokens_workspace_expiry_idx")
      .on(table.workspaceId, table.expiresAt),
    p.index("folio_collab_room_tokens_room_id_idx").on(table.roomId),
    p.index("folio_collab_room_tokens_user_id_idx").on(table.userId),
    p
      .index("folio_collab_room_tokens_source_session_idx")
      .on(table.sourceSessionId)
      .where(sql`${table.sourceSessionId} IS NOT NULL`),
    p
      .uniqueIndex("folio_collab_room_tokens_token_hash_uidx")
      .on(table.tokenHash),
    p
      .foreignKey({
        columns: [table.roomId, table.workspaceId],
        foreignColumns: [folioCollabRooms.id, folioCollabRooms.workspaceId],
        name: "folio_collab_room_tokens_room_workspace_fk",
      })
      .onDelete("cascade"),
    p.check(
      "folio_collab_room_tokens_generation_check",
      sql`${table.generation} >= 0`,
    ),
    ...namedWorkspacePolicies({
      columns: table,
      references: new Map([
        [table.roomId, { kind: "owned-by-parent", parent: folioCollabRooms }],
      ]),
    }),
  ],
);

// Contribution rows are capped per room and reset after every publication;
// deleting the durable room cascades any unpublished remainder.
export const folioCollabContributions = p.pgTable(
  "folio_collab_contributions",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"folioCollabContribution">().primaryKey(),
    roomId: safeUuid<"folioCollabRoom">("room_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    sinceVersionId: safeUuid<"entityVersion">("since_version_id").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .uniqueIndex("folio_collab_contributions_room_user_uidx")
      .on(table.roomId, table.userId),
    p
      .index("folio_collab_contributions_workspace_room_idx")
      .on(table.workspaceId, table.roomId),
    p
      .foreignKey({
        columns: [table.roomId, table.workspaceId],
        foreignColumns: [folioCollabRooms.id, folioCollabRooms.workspaceId],
        name: "folio_collab_contributions_room_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.sinceVersionId, table.entityId, table.workspaceId],
        foreignColumns: [
          entityVersions.id,
          entityVersions.entityId,
          entityVersions.workspaceId,
        ],
        name: "folio_collab_contributions_version_entity_workspace_fk",
      })
      .onDelete("cascade"),
    ...namedWorkspacePolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [
          table.sinceVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.roomId, { kind: "owned-by-parent", parent: folioCollabRooms }],
      ]),
    }),
    p
      .index("folio_collab_contributions_ef_entity_id_idx")
      .on(table.workspaceId, table.entityId),
    p
      .index("folio_collab_contributions_ef_since_version_id_idx")
      .on(table.workspaceId, table.sinceVersionId),
  ],
);

// Publications are the durable idempotency ledger for immutable versions.
// Their lifetime intentionally matches the room/version history they protect.
export const folioCollabPublications = p.pgTable(
  "folio_collab_publications",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"folioCollabPublication">().primaryKey(),
    roomId: safeUuid<"folioCollabRoom">("room_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id").notNull(),
    idempotencyKey: p.varchar("idempotency_key", { length: 128 }).notNull(),
    generation: p.bigint("generation", { mode: "number" }).notNull(),
    checkpointSha256Hex: p
      .varchar("checkpoint_sha256_hex", { length: 64 })
      .notNull(),
    /** Immutable persisted snapshot bytes represented by this publication's DOCX. */
    snapshotSha256Hex: p.varchar("snapshot_sha256_hex", { length: 64 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .uniqueIndex("folio_collab_publications_idempotency_uidx")
      .on(table.idempotencyKey),
    p
      .index("folio_collab_publications_workspace_room_idx")
      .on(table.workspaceId, table.roomId),
    p.check(
      "folio_collab_publications_generation_check",
      sql`${table.generation} >= 0`,
    ),
    p
      .foreignKey({
        columns: [table.roomId, table.workspaceId],
        foreignColumns: [folioCollabRooms.id, folioCollabRooms.workspaceId],
        name: "folio_collab_publications_room_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.entityVersionId, table.entityId, table.workspaceId],
        foreignColumns: [
          entityVersions.id,
          entityVersions.entityId,
          entityVersions.workspaceId,
        ],
        name: "folio_collab_publications_version_entity_workspace_fk",
      })
      .onDelete("cascade"),
    ...namedWorkspacePolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.roomId, { kind: "owned-by-parent", parent: folioCollabRooms }],
      ]),
    }),
    p
      .index("folio_collab_publications_ef_entity_id_idx")
      .on(table.workspaceId, table.entityId),
    p
      .index("folio_collab_publications_ef_entity_version_id_idx")
      .on(table.workspaceId, table.entityVersionId),
  ],
);

/**
 * Lifecycle of a single presigned upload, from the moment the API
 * issues a PUT URL to the moment the resulting entity (or version,
 * skill, attachment...) is committed.
 *
 * - "pending":   URL issued, client may or may not have uploaded yet
 * - "scanning":  finalize handler claimed the row and is doing S3 I/O
 * - "finalized": domain rows committed; `finalizedResult` populated
 * - "rejected":  scan refused the upload; tmp deleted; terminal
 * - "failed":    transient error (S3 5xx, DB error after S3 success);
 *                claim can re-fire after `claimedAt + grace`
 */
export const PENDING_UPLOAD_STATUSES = [
  "pending",
  "scanning",
  "finalized",
  "rejected",
  "failed",
] as const;

export type PendingUploadStatus = (typeof PENDING_UPLOAD_STATUSES)[number];

const PENDING_UPLOAD_RECOVERY_POLICY = {
  pending: "not-recoverable",
  scanning: "recoverable",
  finalized: "not-recoverable",
  rejected: "not-recoverable",
  failed: "recoverable",
} as const satisfies Record<
  PendingUploadStatus,
  "not-recoverable" | "recoverable"
>;

type RecoverablePendingUploadStatus = {
  [
    TStatus in PendingUploadStatus
  ]: (typeof PENDING_UPLOAD_RECOVERY_POLICY)[TStatus] extends "recoverable"
    ? TStatus
    : never;
}[PendingUploadStatus];

const isRecoverablePendingUploadStatus = (
  status: PendingUploadStatus,
): status is RecoverablePendingUploadStatus =>
  PENDING_UPLOAD_RECOVERY_POLICY[status] === "recoverable";

export const PENDING_UPLOAD_RECOVERABLE_STATUSES =
  PENDING_UPLOAD_STATUSES.filter(isRecoverablePendingUploadStatus);

/**
 * Each upload purpose drives a different finalize transaction (entity
 * vs. version vs. skill...). The discriminator lives in its own column
 * so phase-2 surfaces (`entity_version`, `agent_skill`, `chat_attachment`)
 * can be added without a schema migration — only `purposeData` and
 * `finalizedResult` shapes change.
 */
export const PENDING_UPLOAD_PURPOSES = [
  "entity_create",
  "entity_version",
  "agent_skill",
] as const;

export type PendingUploadPurposeData =
  | {
      type: "entity_create";
      propertyId: SafeId<"property">;
      /** Set when the upload imports a file from another system. */
      importSource?: ImportDocumentSource;
      /**
       * Final object id reserved by trusted server-side writers. Persisting it
       * before S3 publication lets the bounded reconciler derive and remove a
       * final-key object left behind by a hard process death.
       */
      reservedFileId?: string;
    }
  | {
      type: "entity_version";
      expectedPropertyId?: SafeId<"property"> | undefined;
      /** Captured at presign. A reservation from before version pinning must be restarted. */
      expectedCurrentVersionId?: SafeId<"entityVersion">;
      entityId: SafeId<"entity">;
      /** Set when the upload imports a version from another system. */
      importSource?: ImportDocumentSource;
      /**
       * Final object id reserved by trusted server-side writers. Persisting it
       * before S3 publication lets the bounded reconciler derive and remove a
       * final-key object left behind by a hard process death.
       */
      reservedFileId?: string;
    }
  | {
      type: "agent_skill";
      // "team" requires admin/owner role; "private" is per-user.
      // Kept inline (not aliased to `AgentSkillScope`) because that
      // type is declared further down the file.
      scope: "team" | "private";
    };

export type PendingUploadFinalizedResult =
  | {
      type: "entity_create";
      entityId: SafeId<"entity">;
      /** UUIDv7 stored on `fields.content.id`; not a branded SafeId. */
      fileId: string;
      fileName: string;
      renamed: boolean;
    }
  | {
      type: "entity_version";
      entityId: SafeId<"entity">;
      entityVersionId: SafeId<"entityVersion">;
      versionNumber: number;
      fileId: string;
      fileName: string;
    }
  | {
      type: "agent_skill";
      skillId: SafeId<"agentSkill">;
      name: string;
      version: string;
      skippedFiles: SkippedSkillFile[];
    };

export const pendingUploads = p.pgTable(
  "pending_uploads",
  {
    id: pUuid<"pendingUpload">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    purpose: p.text("purpose", { enum: PENDING_UPLOAD_PURPOSES }).notNull(),
    purposeData: jsonb("purpose_data")
      .$type<PendingUploadPurposeData>()
      .notNull(),
    declaredName: p.varchar("declared_name", { length: 255 }).notNull(),
    declaredMime: p.varchar("declared_mime", { length: 255 }).notNull(),
    declaredSize: p.bigint("declared_size", { mode: "number" }).notNull(),
    /** hex; matches `fields.content.sha256Hex` storage shape */
    declaredSha256: p.varchar("declared_sha256", { length: 64 }).notNull(),
    status: p
      .text("status", { enum: PENDING_UPLOAD_STATUSES })
      .notNull()
      .default("pending"),
    /** Populated on success so retries return the same response shape. */
    finalizedResult: jsonb(
      "finalized_result",
    ).$type<PendingUploadFinalizedResult | null>(),
    rejectReason: p.text("reject_reason"),
    rejectionDetails: jsonb(
      "rejection_details",
    ).$type<ApiFileSecurityRejectionDetails | null>(),
    /** Set inside the claim transaction. Used to detect stuck `scanning` rows. */
    claimedAt: timestamptz("claimed_at"),
    claimedByRequestId: p.varchar("claimed_by_request_id", { length: 64 }),
    /** Finalize deadline (`uploadTimeline`); later requests only replay terminal results. */
    expiresAt: timestamptz("expires_at").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    finalizedAt: timestamptz("finalized_at"),
  },
  (table) => [
    p
      .index("pending_uploads_ws_status_created_idx")
      .on(table.workspaceId, table.status, table.createdAt),
    p
      .index("pending_uploads_org_created_idx")
      .on(table.organizationId, table.createdAt),
    p.index("pending_uploads_user_idx").on(table.userId),
    p
      .index("pending_uploads_buffer_intent_recovery_idx")
      .on(table.claimedAt, table.id)
      .where(
        sql`${table.status} IN ('scanning', 'failed')
          AND ${table.purpose} IN ('entity_create', 'entity_version')
          AND ${table.purposeData}->>'reservedFileId' IS NOT NULL`,
      ),
    p
      .foreignKey({
        name: "pending_uploads_organization_fk",
        columns: [table.organizationId],
        foreignColumns: [organization.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "pending_uploads_workspace_organization_fk",
      })
      .onDelete("cascade"),
    ...wsOrganizationPolicies("pending_uploads", { columns: table }),
  ],
);

export const BUFFER_OBJECT_CLEANUP_INTENT_STATUS = {
  ORPHANED: "orphaned",
  RECOVERING: "recovering",
  /**
   * The automatic save of an open edit that a newer save replaced. Like
   * `orphaned`, except that a legal hold does not keep its object
   * (`retainedObjects`), so nothing else may be recorded as one.
   */
  REPLACED_DRAFT: "replaced_draft",
  WRITING: "writing",
} as const;

/**
 * Durable tombstones for server-generated object writes interrupted by a
 * workspace, organization, or account deletion.
 *
 * This table has NO foreign keys, to any ancestor, including `organization`,
 * and `entities.test.ts` fails if one is added. The tombstone is the only
 * record that a reserved key may still be published: recovery must outlive the
 * owner cascade and the cleanup that interrupted the write, until the original
 * writer confirms it can no longer publish or the bounded late-write
 * quarantine completes. Matter writers reserve a finalized
 * `{org}/{workspace}/{file}` key; organization-scoped chat writers reserve
 * their `{org}/{file}` key with a null workspace. No bucket lifecycle rule
 * expires either class and no prefix sweep can rediscover one.
 *
 * Adding an ancestor reference is therefore only safe once that ancestor's
 * deletion performs its own storage teardown. Until then tenancy stays a plain
 * column that the RLS policy reads.
 */
export const bufferObjectCleanupIntents = p.pgTable(
  "buffer_object_cleanup_intents",
  {
    id: pUuid<"pendingUpload">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id"),
    // Deliberately not a foreign key: the cleanup proof must outlive its chat.
    chatThreadId: safeUuid<"chatThread">("chat_thread_id"),
    // No FK: a writer must retain settlement authority after its owning
    // workspace, thread, or organization has been removed.
    writerUserId: p
      .text("writer_user_id")
      .$type<SafeId<"user">>()
      // PostgreSQL deparses this built-in without its implicit pg_catalog
      // qualifier and with an explicit text cast; matching that canonical form
      // keeps schema parity stable.
      .default(sql`current_setting('app.user_id'::text, true)`),
    objectKey: p.text("object_key").notNull(),
    status: p
      .text({
        enum: [
          BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
          BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
          BUFFER_OBJECT_CLEANUP_INTENT_STATUS.REPLACED_DRAFT,
          BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
        ],
      })
      .notNull()
      .default(BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING),
    attemptCount: p.integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamptz("next_attempt_at").notNull().defaultNow(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => {
    const objectKeyOwner = sql`pg_catalog.split_part(${table.objectKey}, '/', 1)`;
    const currentUser = sql`(SELECT pg_catalog.current_setting('app.user_id', true))`;
    const chatObjectAccess = (keyOwnerCheck: SQL) => sql`(
      ${table.chatThreadId} IS NOT NULL
      AND ${keyOwnerCheck}
      AND EXISTS (
        SELECT 1 FROM chat_threads ct
        WHERE ct.id = ${table.chatThreadId}
          AND ct.organization_id = ${table.organizationId}
          AND ct.user_id = (SELECT pg_catalog.current_setting('app.user_id', true))
          AND (
            (${table.workspaceId} IS NULL AND ct.workspace_id IS NULL AND pg_catalog.cardinality(ct.data_workspace_ids) = 0)
            OR (${table.workspaceId} IS NOT NULL AND (ct.workspace_id = ${table.workspaceId} OR ct.data_workspace_ids @> ARRAY[${table.workspaceId}]::uuid[]))
          )
      )
    )`;
    const workspaceObjectAccess = sql`(
      ${table.chatThreadId} IS NULL
      AND ${table.workspaceId} IS NOT NULL
      AND ${workspaceCheck}
      AND ${objectKeyOwner} = ${table.organizationId}
      AND pg_catalog.split_part(${table.objectKey}, '/', 2) = ${table.workspaceId}::text
    )`;
    const ownerScopeAccess = sql`(${chatObjectAccess(sql`${objectKeyOwner} IN (${table.organizationId}, ${currentUser})`)} OR ${workspaceObjectAccess})`;
    const writerSettlementAccess = sql`${table.writerUserId} = ${currentUser}`;
    // A chat object under the organization's key is settled by its writer
    // alone; the thread's owner reaches only objects under their own key.
    const scopedAccess = sql`${organizationCheck} AND (${writerSettlementAccess} OR ${chatObjectAccess(sql`${objectKeyOwner} = ${currentUser}`)} OR ${workspaceObjectAccess})`;
    // Template writers reserve only new attempt keys beneath an existing,
    // tenant-visible template. Settlement remains exclusive to the stamped
    // writer; this does not grant another member access to its live intent.
    const templateWriteAccess = sql`(
      ${table.chatThreadId} IS NULL
      AND ${table.workspaceId} IS NULL
      AND pg_catalog.split_part(${table.objectKey}, '/', 1) = ${table.organizationId}
      AND pg_catalog.split_part(${table.objectKey}, '/', 2) = 'templates'
      AND pg_catalog.split_part(${table.objectKey}, '/', 4) ~ '^write-[0-9a-f-]{36}[.]docx$'
      AND pg_catalog.array_length(pg_catalog.string_to_array(${table.objectKey}, '/'), 1) = 4
      AND EXISTS (
        SELECT 1 FROM templates t
        WHERE t.organization_id = ${table.organizationId}
          AND t.id::text = pg_catalog.split_part(${table.objectKey}, '/', 3)
      )
    )`;
    const templateCreationAccess = sql`(
      ${table.chatThreadId} IS NULL
      AND ${table.workspaceId} IS NULL
      AND pg_catalog.split_part(${table.objectKey}, '/', 1) = ${table.organizationId}
      AND pg_catalog.split_part(${table.objectKey}, '/', 2) = 'templates'
      AND pg_catalog.split_part(${table.objectKey}, '/', 3) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.]docx$'
      AND pg_catalog.array_length(pg_catalog.string_to_array(${table.objectKey}, '/'), 1) = 3
      AND NOT EXISTS (
        SELECT 1 FROM templates t
        WHERE t.organization_id = ${table.organizationId}
          AND (t.s3_key = ${table.objectKey} OR t.id::text || '.docx' = pg_catalog.split_part(${table.objectKey}, '/', 3))
      )
    )`;
    const reportExportWriteAccess = sql`(
      ${table.chatThreadId} IS NULL
      AND ${table.workspaceId} IS NOT NULL
      AND ${workspaceCheck}
      AND pg_catalog.split_part(${table.objectKey}, '/', 1) = 'exports'
      AND pg_catalog.split_part(${table.objectKey}, '/', 2) = ${table.organizationId}
      AND pg_catalog.split_part(${table.objectKey}, '/', 3) = ${table.workspaceId}::text
      AND pg_catalog.split_part(${table.objectKey}, '/', 4) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}[.](docx|pdf)$'
      AND pg_catalog.array_length(pg_catalog.string_to_array(${table.objectKey}, '/'), 1) = 4
    )`;
    // Skill file writers reserve only fresh original keys that no stored
    // file names yet, so an intent can never claim (and later erase) another
    // file's bytes.
    const skillOriginalWriteAccess = sql`(
      ${table.chatThreadId} IS NULL
      AND ${table.workspaceId} IS NULL
      AND pg_catalog.split_part(${table.objectKey}, '/', 1) = ${table.organizationId}
      AND pg_catalog.split_part(${table.objectKey}, '/', 2) = 'agent-skills'
      AND pg_catalog.split_part(${table.objectKey}, '/', 3) = 'originals'
      AND pg_catalog.split_part(${table.objectKey}, '/', 4) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND pg_catalog.array_length(pg_catalog.string_to_array(${table.objectKey}, '/'), 1) = 4
      AND NOT EXISTS (
        SELECT 1 FROM agent_skill_resources r
        WHERE r.original_s3_key = ${table.objectKey}
      )
      AND NOT EXISTS (
        SELECT 1 FROM agent_skill_draft_files d
        WHERE d.original_s3_key = ${table.objectKey}
      )
    )`;
    // Internal library source writers reserve cleanup intents for
    // organization-scoped edition and source-file keys under `<org>/library/<editionId>/<filename>`.
    const librarySourceWriteAccess = sql`(
      ${table.chatThreadId} IS NULL
      AND ${table.workspaceId} IS NULL
      AND pg_catalog.split_part(${table.objectKey}, '/', 1) = ${table.organizationId}
      AND pg_catalog.split_part(${table.objectKey}, '/', 2) = 'library'
      AND pg_catalog.split_part(${table.objectKey}, '/', 3) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND pg_catalog.split_part(${table.objectKey}, '/', 4) <> ''
      AND pg_catalog.array_length(pg_catalog.string_to_array(${table.objectKey}, '/'), 1) = 4
    )`;

    return [
      p
        .index("buffer_object_cleanup_schedule_idx")
        .on(table.nextAttemptAt, table.id),
      p
        .index("buffer_object_cleanup_workspace_idx")
        .on(table.workspaceId, table.id),
      p
        .index("buffer_object_cleanup_organization_idx")
        .on(table.organizationId, table.id),
      p.check(
        "buffer_object_cleanup_attempt_count_nonnegative_check",
        sql`${table.attemptCount} >= 0`,
      ),
      p.check(
        "buffer_object_cleanup_status_check",
        sql`${table.status} IN (${BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED}, ${BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING}, ${BUFFER_OBJECT_CLEANUP_INTENT_STATUS.REPLACED_DRAFT}, ${BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING})`,
      ),
      // Lifecycle deletion may transfer the intent through its scoped
      // transaction. The original scoped writer may remove it only after its
      // PUT settles and exact-key cleanup succeeds. Scoped reads expose only the
      // opaque id and state needed for that lock; recovery reads stay root-only.
      p.pgPolicy("buffer_object_cleanup_insert", {
        for: "insert",
        to: stella,
        withCheck: sql`${organizationCheck} AND ${writerSettlementAccess} AND (${ownerScopeAccess} OR ${templateWriteAccess} OR ${templateCreationAccess} OR ${reportExportWriteAccess} OR ${skillOriginalWriteAccess} OR ${librarySourceWriteAccess})`,
      }),
      p.pgPolicy("buffer_object_cleanup_select", {
        for: "select",
        to: stella,
        using: scopedAccess,
      }),
      p.pgPolicy("buffer_object_cleanup_update", {
        for: "update",
        to: stella,
        using: scopedAccess,
      }),
      p.pgPolicy("buffer_object_cleanup_delete", {
        for: "delete",
        to: stella,
        using: scopedAccess,
      }),
    ];
  },
);

export const fields = p.pgTable(
  "fields",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"field">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    propertyId: safeUuid<"property">("property_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id")
      .notNull()
      .references(() => entityVersions.id, { onDelete: "cascade" }),
    fileId: safeUuid<"userFile">("file_id"),
    content: jsonb().$type<FieldContent>().notNull(),
    /** Durable terminal outcome of the latest AI run for this cell. */
    aiSettlement: jsonb("ai_settlement").$type<AiCellSettlement>(),
    /** Workflow run that currently owns this non-terminal cell. */
    ownerRunId: p.text("owner_run_id"),
    /** Batch within the workflow run that currently owns this cell. */
    ownerBatchId: p.text("owner_batch_id"),
    /** Time after which the cell owner may be reconciled. */
    deadlineAt: timestamptz("deadline_at"),
    /** Bounded automatic-retry attempt for an owned cell. */
    attempt: p.smallint("attempt"),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    // A claim is its run, batch, deadline and attempt; a cell never holds part of one.
    fieldsSetTogetherCheck({
      name: "fields_owner_fields_check",
      columns: [
        table.ownerRunId,
        table.ownerBatchId,
        table.deadlineAt,
        table.attempt,
      ],
    }),
    // Only a pending cell is owned. A pending cell may be unowned: version
    // clones copy it without its claim, and orphan recovery retries it.
    p.check(
      "fields_owner_pending_check",
      sql`${table.ownerRunId} IS NULL OR ${table.content}->>'type' = 'pending'`,
    ),
    p
      .uniqueIndex("fields_property_id_entity_version_id_key")
      .on(table.propertyId, table.entityVersionId),
    p
      .index("fields_ws_entity_version_property_idx")
      .on(table.workspaceId, table.entityVersionId, table.propertyId),
    p
      .index("fields_pending_workspace_idx")
      .on(table.workspaceId)
      .where(sql`${table.content}->>'type' = 'pending'`),
    p
      .index("fields_workspace_file_mime_entity_version_id_idx")
      .on(
        table.workspaceId,
        sql`(${table.content}->>'mimeType')`,
        table.entityVersionId,
        table.id,
      )
      .where(sql`${table.content}->>'type' = 'file'`),
    p
      .index("fields_workspace_file_sha256_idx")
      .on(
        table.workspaceId,
        sql`(${table.content}->>'sha256Hex')`,
        table.entityVersionId,
      )
      .where(sql`${table.content}->>'type' = 'file'`),
    // Bounded document-processing recovery has a global ID cursor, so its
    // partial candidate index must start with that cursor column.
    p
      .index("fields_document_processing_native_candidate_idx")
      .on(table.id, table.workspaceId, table.entityVersionId)
      .where(
        sql`${table.content}->>'type' = 'file'
          AND ${table.content}->>'encrypted' = 'false'`,
      ),
    // The `files.repairDerivatives` sweep pages by a global id cursor too, and
    // its steady state is an empty candidate set: without a partial index
    // matching its predicate, every tick would scan the table to find nothing.
    p
      .index("fields_derivative_repair_candidate_idx")
      .on(table.id)
      .where(
        sql`${table.content}->>'type' = 'file'
          AND (
            coalesce(${table.content}->'pdfDerivative'->>'status', 'pending')
              NOT IN ('ready', 'not-required')
            OR coalesce(${table.content}->'thumbnailDerivative'->>'status', 'pending')
              NOT IN ('ready', 'not-required')
          )`,
      ),
    // Find-in-table reads cells through `field_find_text`, the migration's
    // immutable projection of the text a cell displays. Partial on the
    // findable types so pending and error placeholders stay out of the GIN
    // pending list; `fields-find-text-index.test.ts` binds that list to
    // `FIELD_FIND_SUPPORT` and to the migration. No query reads it once the
    // find folds through `search_fold`.
    p
      .index("fields_find_text_trgm_idx")
      .using("gin", sql`field_find_text(${table.content}) gin_trgm_ops`)
      .where(
        sql`${table.content}->>'type' IN ('file', 'text', 'single-select', 'multi-select', 'person')`,
      ),
    p
      .foreignKey({
        columns: [table.propertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
      })
      .onDelete("cascade"),
    p.index("fields_workspace_id_idx").on(table.workspaceId),
    p.unique("fields_id_ws_unq").on(table.id, table.workspaceId),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
      ]),
    }),
    p.index("fields_ef_entity_version_id_idx").on(table.entityVersionId),
  ],
);

export const cellMetadata = p.pgTable(
  "cell_metadata",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityVersionId: safeUuid<"entityVersion">("entity_version_id")
      .notNull()
      .references(() => entityVersions.id, { onDelete: "cascade" }),
    propertyId: safeUuid<"property">("property_id").notNull(),
    metadata: jsonb().$type<CellMetadata>().notNull(),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    updatedBy: p
      .text("updated_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.primaryKey({
      columns: [table.entityVersionId, table.propertyId],
      name: "cell_metadata_entity_version_id_property_id_pk",
    }),
    p
      .foreignKey({
        columns: [table.propertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
        name: "cell_metadata_property_workspace_fk",
      })
      .onDelete("cascade"),
    p.index("cell_metadata_workspace_id_idx").on(table.workspaceId),
    p.index("cell_metadata_entity_version_id_idx").on(table.entityVersionId),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
      ]),
    }),
  ],
);

export const justifications = p.pgTable(
  "justifications",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"justification">().primaryKey(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    fieldId: safeUuid<"field">("field_id").notNull(),
    content: jsonb().$type<JustificationContent>().notNull(),
    boundingBoxes: jsonb("bounding_boxes").$type<BoundingBoxes>(),
    fileFieldIds: safeUuid<"field">("file_field_ids")
      .array()
      .notNull()
      .default([]),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p.uniqueIndex("justifications_field_id_key").on(table.fieldId),
    p
      .foreignKey({
        columns: [table.fieldId, table.workspaceId],
        foreignColumns: [fields.id, fields.workspaceId],
      })
      .onDelete("cascade"),
    p.index("justifications_workspace_id_idx").on(table.workspaceId),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.fieldId, { target: "fields", kind: "owned-content" }],
      ]),
    }),
  ],
);

/** Structural kind of a stored template. `document` templates fill into a
 *  single output document; `report` templates are the layout for a view→report
 *  export (repeating {% for %} sections). The picker filters on this so a report
 *  export never offers a plain document template and vice versa. */
export const TEMPLATE_KINDS = ["document", "report"] as const;
export type TemplateKind = (typeof TEMPLATE_KINDS)[number];
