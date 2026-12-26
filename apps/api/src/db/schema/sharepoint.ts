import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  SHAREPOINT_FILE_LINK_FAILURE,
  SHAREPOINT_FILE_LINK_MODE,
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_SYNC_CONFLICT_REASON,
  SHAREPOINT_SYNC_CONFLICT_RESOLUTION,
  SHAREPOINT_SYNC_CONFLICT_STATUS,
  SHAREPOINT_WRITE_REFUSAL,
  SHAREPOINT_WRITE_RUN_KINDS,
  SHAREPOINT_WRITE_RUN_OUTCOME,
  SHAREPOINT_WRITE_RUN_STATUS,
  type SharepointFileLinkFailure,
  type SharepointFileLinkMode,
  type SharepointFileLinkStatus,
  type SharepointSyncConflictReason,
  type SharepointSyncConflictResolution,
  type SharepointSyncConflictStatus,
  type SharepointWriteRefusalKind,
  type SharepointWriteRunKind,
  type SharepointWriteRunOutcome,
  type SharepointWriteRunStatus,
} from "@stll/api-contract/sharepoint";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureOrganizationGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import { stateFieldsCheck } from "../state-fields";
import {
  bytea,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sharepointConnectionPolicies,
  sharepointOAuthStatePolicies,
  timestamptz,
  user,
  wsOrganizationPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities, entityVersions } from "./entities";

/**
 * Lifecycle of a delegated Microsoft Graph connection. Two states, no
 * "unknown" limbo:
 *   - "connected": tokens are present and usable (subject to refresh).
 *   - "reconnect_required": a token refresh failed (e.g. the user revoked
 *     consent or the refresh token expired). The row is kept so the UI can
 *     surface a reconnect prompt; it is never silently usable.
 */
export const SHAREPOINT_CONNECTION_STATUSES = [
  "connected",
  "reconnect_required",
] as const;
export type SharepointConnectionStatus =
  (typeof SHAREPOINT_CONNECTION_STATUSES)[number];

// Per user+org delegated Graph connection. Tokens are encrypted at rest with
// the same per-org AES-256-GCM envelope the MCP connection tokens use. There
// is no service account: every stored token is the user's own delegated
// grant, so Microsoft enforces the ACLs on every downstream read.
export const sharepointConnections = p.pgTable(
  "sharepoint_connections",
  {
    id: pUuid<"sharepointConnection">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessTokenEncrypted: bytea("access_token_encrypted").notNull(),
    accessTokenIv: bytea("access_token_iv").notNull(),
    refreshTokenEncrypted: bytea("refresh_token_encrypted"),
    refreshTokenIv: bytea("refresh_token_iv"),
    tokenType: p.varchar("token_type", { length: 40 }),
    /** Space-delimited scopes Microsoft actually granted. */
    scope: p.text("scope"),
    /** Display-only Microsoft account identifier (userPrincipalName). */
    accountLabel: p.text("account_label"),
    expiresAt: timestamptz("expires_at"),
    status: p
      .text("status", { enum: SHAREPOINT_CONNECTION_STATUSES })
      .notNull()
      .$type<SharepointConnectionStatus>(),
    lastUsedAt: timestamptz("last_used_at"),
    /**
     * Until when the background check leaves this member's synced links
     * alone: Graph answered their last check with `Retry-After`.
     */
    linkChecksResumeAt: timestamptz("link_checks_resume_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    p
      .uniqueIndex("sharepoint_connections_org_user_uidx")
      .on(table.organizationId, table.userId),
    p
      .index("sharepoint_connections_org_user_status_idx")
      .on(table.organizationId, table.userId, table.status),
    // A usable connection names the scopes Microsoft granted; capabilities
    // are derived from them. Rows written before this rule carry no scope
    // and read as reconnect-required, so the constraint is added NOT VALID.
    stateFieldsCheck({
      name: "sharepoint_connections_state_fields_check",
      state: table.status,
      rules: {
        connected: { required: [table.scope] },
        reconnect_required: {},
      },
    }),
    ...sharepointConnectionPolicies(),
  ],
);

// Short-lived per-request OAuth state consumed by the callback. PKCE verifier
// and the exact redirect URI are pinned here so the callback re-derives them
// from server state, never from the request.
export const sharepointOAuthState = p.pgTable(
  "sharepoint_oauth_state",
  {
    state: p.varchar({ length: 128 }).primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    codeVerifier: p.text("code_verifier").notNull(),
    redirectUri: p.text("redirect_uri").notNull(),
    /** Exact server-authorized scopes for this consent attempt. */
    requestedScope: p.text("requested_scope"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.index("sharepoint_oauth_state_created_idx").on(table.createdAt),
    p
      .index("sharepoint_oauth_state_org_user_idx")
      .on(table.organizationId, table.userId),
    ...sharepointOAuthStatePolicies(),
  ],
);

const SHAREPOINT_FILE_LINK_MODES = [
  SHAREPOINT_FILE_LINK_MODE.snapshot,
  SHAREPOINT_FILE_LINK_MODE.synced,
] as const;
const SHAREPOINT_FILE_LINK_STATUSES = [
  SHAREPOINT_FILE_LINK_STATUS.inSync,
  SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
  SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable,
  SHAREPOINT_FILE_LINK_STATUS.accessLost,
  SHAREPOINT_FILE_LINK_STATUS.pullFailed,
  SHAREPOINT_FILE_LINK_STATUS.pushBlocked,
  SHAREPOINT_FILE_LINK_STATUS.pushRefused,
] as const;
const SHAREPOINT_FILE_LINK_FAILURES = [
  SHAREPOINT_FILE_LINK_FAILURE.notAFile,
  SHAREPOINT_FILE_LINK_FAILURE.fileTooLarge,
  SHAREPOINT_FILE_LINK_FAILURE.fileRejected,
  SHAREPOINT_FILE_LINK_FAILURE.fileUnreadable,
  SHAREPOINT_FILE_LINK_FAILURE.documentUnavailable,
] as const;

// The scheduled check claims due links of every organization as the table
// owner, before it opens each member's scoped transaction.
const sharepointFileLinksOwner = sql.raw(
  `current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.sharepoint_file_links'::regclass)`,
);

// The reconcile sweep reads and closes runs of every organization as the
// table owner; a run's worker acts in its member's scoped transaction.
const sharepointWriteRunsOwner = sql.raw(
  `current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.sharepoint_write_runs'::regclass)`,
);

// One matter document imported from one SharePoint drive item: which item it
// is, and the remote version the document last took from it. The import
// writes the row in the transaction that writes the document or version, so
// a link never names a version that did not commit. The content hash decides
// whether a re-import changes anything; the ETag is provenance, because it
// also changes on a rename or a metadata edit.
export const sharepointFileLinks = p.pgTable(
  "sharepoint_file_links",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"sharepointFileLink">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    /** Microsoft Graph id of the drive (document library or OneDrive). */
    driveId: p.text("drive_id").notNull(),
    /** Microsoft Graph id of the file within its drive. */
    itemId: p.text("item_id").notNull(),
    /** Address of the file in SharePoint when it was last copied. */
    webUrl: p.text("web_url").notNull(),
    /** Graph ETag of the file when its bytes were last copied. */
    remoteEtag: p.text("remote_etag").notNull(),
    /** SHA-256 (lowercase hex) of the bytes last copied from SharePoint. */
    remoteContentHash: p
      .varchar("remote_content_hash", { length: 64 })
      .notNull(),
    /**
     * The document version that holds those bytes. Null once that version is
     * gone; a tombstoned version stays named here.
     */
    syncedVersionId: safeUuid<"entityVersion">("synced_version_id").references(
      () => entityVersions.id,
      { onDelete: "set null" },
    ),
    /** Member whose import created the link. */
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    /** Graph cTag of the file when its bytes were last copied; it changes
     *  only with the content. Null when Graph did not report one. */
    remoteCtag: p.text("remote_ctag"),
    mode: p
      .text("mode", { enum: SHAREPOINT_FILE_LINK_MODES })
      .notNull()
      .default(SHAREPOINT_FILE_LINK_MODE.snapshot)
      .$type<SharepointFileLinkMode>(),
    /**
     * Member whose connection checks a synced link. Null on a snapshot link,
     * and on a synced link whose member's account was deleted: nobody checks
     * it until another member takes it over.
     */
    syncUserId: p
      .text("sync_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    /** When a synced link is next due for a check. */
    nextCheckAt: timestamptz("next_check_at"),
    status: p
      .text("status", { enum: SHAREPOINT_FILE_LINK_STATUSES })
      .notNull()
      .default(SHAREPOINT_FILE_LINK_STATUS.inSync)
      .$type<SharepointFileLinkStatus>(),
    /**
     * `remote_ahead` and `pull_failed`: the ETag of the newer file, and when
     * it was seen.
     */
    seenEtag: p.text("seen_etag"),
    seenAt: timestamptz("seen_at"),
    /** `remote_unavailable` and `access_lost`: when the check found it. */
    observedAt: timestamptz("observed_at"),
    /** `pull_failed`: why the newer file could not become a version. */
    failureCode: p
      .text("failure_code", { enum: SHAREPOINT_FILE_LINK_FAILURES })
      .$type<SharepointFileLinkFailure>(),
    /**
     * Advances with every write of the link's remote record, so a check
     * that read an older record cannot overwrite a newer one.
     */
    generation: p.integer("generation").notNull().default(0),
    /**
     * Checks in a row that could not read or record the link, or found its
     * member unable to check it; each one waits longer for the next. Reset
     * by a check that reads it.
     */
    checkFailures: p.integer("check_failures").notNull().default(0),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    // One link per document, and one document per item in a matter.
    p.uniqueIndex("sharepoint_file_links_entity_uidx").on(table.entityId),
    p
      .uniqueIndex("sharepoint_file_links_item_uidx")
      .on(table.workspaceId, table.driveId, table.itemId),
    p
      .index("sharepoint_file_links_workspace_organization_idx")
      .on(table.workspaceId, table.organizationId),
    p
      .index("sharepoint_file_links_synced_version_idx")
      .on(table.syncedVersionId),
    // The background check walks the members who check synced links and
    // claims each one's oldest due links, so no backlog delays another's.
    p
      .index("sharepoint_file_links_sync_member_due_idx")
      .on(table.organizationId, table.syncUserId, table.nextCheckAt, table.id)
      .where(sql`${table.mode} = 'synced' AND ${table.syncUserId} IS NOT NULL`),
    p.index("sharepoint_file_links_sync_user_idx").on(table.syncUserId),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "sharepoint_file_links_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "sharepoint_file_links_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p.check(
      "sharepoint_file_links_remote_content_hash_check",
      sql`${table.remoteContentHash} ~ '^[0-9a-f]{64}$'`,
    ),
    p.check(
      "sharepoint_file_links_mode_check",
      sql`${table.mode} IN (${sql.join(
        SHAREPOINT_FILE_LINK_MODES.map((mode) => sql`${mode}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "sharepoint_file_links_status_check",
      sql`${table.status} IN (${sql.join(
        SHAREPOINT_FILE_LINK_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})`,
    ),
    // Nothing checks a snapshot link, so it carries no schedule and stays in
    // sync with the bytes it copied.
    stateFieldsCheck({
      name: "sharepoint_file_links_mode_fields_check",
      state: table.mode,
      rules: {
        snapshot: { absent: [table.syncUserId, table.nextCheckAt] },
        synced: { required: [table.nextCheckAt] },
      },
    }),
    p.check(
      "sharepoint_file_links_snapshot_status_check",
      sql`${table.mode} = 'synced' OR ${table.status} = 'in_sync'`,
    ),
    p.check(
      "sharepoint_file_links_failure_code_check",
      sql`${table.failureCode} IN (${sql.join(
        SHAREPOINT_FILE_LINK_FAILURES.map((code) => sql`${code}`),
        sql`, `,
      )})`,
    ),
    stateFieldsCheck({
      name: "sharepoint_file_links_status_fields_check",
      state: table.status,
      rules: {
        in_sync: {
          absent: [
            table.seenEtag,
            table.seenAt,
            table.observedAt,
            table.failureCode,
          ],
        },
        remote_ahead: {
          required: [table.seenEtag, table.seenAt],
          absent: [table.observedAt, table.failureCode],
        },
        remote_unavailable: {
          required: [table.observedAt],
          absent: [table.seenEtag, table.seenAt, table.failureCode],
        },
        access_lost: {
          required: [table.observedAt],
          absent: [table.seenEtag, table.seenAt, table.failureCode],
        },
        pull_failed: {
          required: [table.seenEtag, table.seenAt, table.failureCode],
          absent: [table.observedAt],
        },
        push_blocked: {
          absent: [
            table.seenEtag,
            table.seenAt,
            table.observedAt,
            table.failureCode,
          ],
        },
        push_refused: {
          absent: [
            table.seenEtag,
            table.seenAt,
            table.observedAt,
            table.failureCode,
          ],
        },
      },
    }),
    p.pgPolicy("sharepoint_file_links_owner", {
      for: "all",
      to: "public",
      using: sharepointFileLinksOwner,
      withCheck: sharepointFileLinksOwner,
    }),
    ...wsOrganizationPolicies("sharepoint_file_links", {
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [
          table.syncedVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
      ]),
    }),
  ],
);

/** Where one write of a document version to its SharePoint file stands. */
export const SHAREPOINT_PUSH_ATTEMPT_STATUS = {
  /** Recorded before the upload; the upload may or may not have landed. */
  started: "started",
  /** SharePoint holds the version's bytes. */
  committed: "committed",
  /** No write of the version was confirmed; `errorCode` says why. */
  refused: "refused",
} as const;
export type SharepointPushAttemptStatus =
  (typeof SHAREPOINT_PUSH_ATTEMPT_STATUS)[keyof typeof SHAREPOINT_PUSH_ATTEMPT_STATUS];
const SHAREPOINT_PUSH_ATTEMPT_STATUSES = [
  SHAREPOINT_PUSH_ATTEMPT_STATUS.started,
  SHAREPOINT_PUSH_ATTEMPT_STATUS.committed,
  SHAREPOINT_PUSH_ATTEMPT_STATUS.refused,
] as const;
/** What one attempt writes. */
export const SHAREPOINT_PUSH_ATTEMPT_KIND = {
  /** A version replaces the content of the document's linked file. */
  update: "update",
  /** The document becomes a new file in a folder, and is linked to it. */
  create: "create",
} as const;
export type SharepointPushAttemptKind =
  (typeof SHAREPOINT_PUSH_ATTEMPT_KIND)[keyof typeof SHAREPOINT_PUSH_ATTEMPT_KIND];
const SHAREPOINT_PUSH_ATTEMPT_KINDS = [
  SHAREPOINT_PUSH_ATTEMPT_KIND.update,
  SHAREPOINT_PUSH_ATTEMPT_KIND.create,
] as const;
const SHAREPOINT_WRITE_REFUSALS = [
  SHAREPOINT_WRITE_REFUSAL.remoteChanged,
  SHAREPOINT_WRITE_REFUSAL.remoteLocked,
  SHAREPOINT_WRITE_REFUSAL.remoteUnavailable,
  SHAREPOINT_WRITE_REFUSAL.accessDenied,
  SHAREPOINT_WRITE_REFUSAL.quotaExceeded,
  SHAREPOINT_WRITE_REFUSAL.reconnectRequired,
  SHAREPOINT_WRITE_REFUSAL.throttled,
  SHAREPOINT_WRITE_REFUSAL.upstream,
  SHAREPOINT_WRITE_REFUSAL.nameTaken,
] as const;

// One write of one document version to SharePoint: to its linked file
// (`update`), or to a new file the document is then linked to (`create`). The
// row commits before the upload starts, so a crash between the upload and the
// link write leaves a record the next write resolves.
export const sharepointPushAttempts = p.pgTable(
  "sharepoint_push_attempts",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    ...entityFeatureOrganizationGateColumns(),
    id: pUuid<"sharepointPushAttempt">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    kind: p
      .text("kind", { enum: SHAREPOINT_PUSH_ATTEMPT_KINDS })
      .notNull()
      .default(SHAREPOINT_PUSH_ATTEMPT_KIND.update)
      .$type<SharepointPushAttemptKind>(),
    /** `update`: the link whose file is written. */
    linkId: safeUuid<"sharepointFileLink">("link_id").references(
      () => sharepointFileLinks.id,
      { onDelete: "cascade" },
    ),
    /** The document version being written. */
    entityVersionId: safeUuid<"entityVersion">("entity_version_id").notNull(),
    /** `update`: the file's ETag the write was conditioned on (`if-match`). */
    baseEtag: p.text("base_etag"),
    /** `create`: the document saved as a new file. */
    entityId: safeUuid<"entity">("entity_id"),
    /** `create`: Microsoft Graph id of the drive the new file goes to. */
    driveId: p.text("drive_id"),
    /** `create`: Microsoft Graph id of the folder the new file goes to. */
    parentItemId: p.text("parent_item_id"),
    /** `create`: the new file's name in that folder. */
    fileName: p.text("file_name"),
    /** `create`: SHA-256 (lowercase hex) of the bytes sent. */
    contentHash: p.varchar("content_hash", { length: 64 }),
    status: p
      .text("status", { enum: SHAREPOINT_PUSH_ATTEMPT_STATUSES })
      .notNull()
      .default(SHAREPOINT_PUSH_ATTEMPT_STATUS.started)
      .$type<SharepointPushAttemptStatus>(),
    /** Member whose Microsoft grant performs the write. */
    actorUserId: p
      .text("actor_user_id")
      .references(() => user.id, { onDelete: "set null" }),
    /** `committed`: the file's ETag after the write. */
    pushedEtag: p.text("pushed_etag"),
    /** `committed`: the file's cTag after the write, when Graph reports one. */
    pushedCtag: p.text("pushed_ctag"),
    /** `refused`: why the write was refused or could not be confirmed. */
    errorCode: p
      .text("error_code", { enum: SHAREPOINT_WRITE_REFUSALS })
      .$type<SharepointWriteRefusalKind>(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    // A version is written to its file once; a retry resumes this row.
    p
      .uniqueIndex("sharepoint_push_attempts_link_version_uidx")
      .on(table.linkId, table.entityVersionId),
    p
      .index("sharepoint_push_attempts_workspace_organization_idx")
      .on(table.workspaceId, table.organizationId),
    p
      .index("sharepoint_push_attempts_entity_version_idx")
      .on(table.entityVersionId),
    p.index("sharepoint_push_attempts_actor_user_idx").on(table.actorUserId),
    p
      .index("sharepoint_push_attempts_workspace_entity_idx")
      .on(table.workspaceId, table.entityId),
    // One new file per document is uploading at a time.
    p
      .uniqueIndex("sharepoint_push_attempts_started_create_uidx")
      .on(table.workspaceId, table.entityId)
      .where(sql`${table.kind} = 'create' AND ${table.status} = 'started'`),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "sharepoint_push_attempts_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "sharepoint_push_attempts_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.entityVersionId],
        foreignColumns: [entityVersions.id],
        name: "sharepoint_push_attempts_entity_version_fk",
      })
      .onDelete("cascade"),
    p.check(
      "sharepoint_push_attempts_status_check",
      sql`${table.status} IN (${sql.join(
        SHAREPOINT_PUSH_ATTEMPT_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "sharepoint_push_attempts_error_code_check",
      sql`${table.errorCode} IN (${sql.join(
        SHAREPOINT_WRITE_REFUSALS.map((code) => sql`${code}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "sharepoint_push_attempts_kind_check",
      sql`${table.kind} IN (${sql.join(
        SHAREPOINT_PUSH_ATTEMPT_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "sharepoint_push_attempts_content_hash_check",
      sql`${table.contentHash} ~ '^[0-9a-f]{64}$'`,
    ),
    // A create names no link: the link is written once the file exists.
    stateFieldsCheck({
      name: "sharepoint_push_attempts_kind_fields_check",
      state: table.kind,
      rules: {
        update: {
          required: [table.linkId, table.baseEtag],
          absent: [
            table.entityId,
            table.driveId,
            table.parentItemId,
            table.fileName,
            table.contentHash,
          ],
        },
        create: {
          required: [
            table.entityId,
            table.driveId,
            table.parentItemId,
            table.fileName,
            table.contentHash,
          ],
          absent: [table.linkId, table.baseEtag],
        },
      },
    }),
    stateFieldsCheck({
      name: "sharepoint_push_attempts_status_fields_check",
      state: table.status,
      rules: {
        started: {
          absent: [table.pushedEtag, table.pushedCtag, table.errorCode],
        },
        committed: {
          required: [table.pushedEtag],
          absent: [table.errorCode],
        },
        refused: {
          required: [table.errorCode],
          absent: [table.pushedEtag, table.pushedCtag],
        },
      },
    }),
    ...wsOrganizationPolicies("sharepoint_push_attempts", {
      columns: table,
      references: new Map([
        [
          table.linkId,
          { kind: "owned-by-parent", parent: sharepointFileLinks },
        ],
        [
          table.entityVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);

const SHAREPOINT_WRITE_RUN_STATUSES = [
  SHAREPOINT_WRITE_RUN_STATUS.queued,
  SHAREPOINT_WRITE_RUN_STATUS.running,
  SHAREPOINT_WRITE_RUN_STATUS.completed,
  SHAREPOINT_WRITE_RUN_STATUS.refused,
  SHAREPOINT_WRITE_RUN_STATUS.unknown,
] as const;

const SHAREPOINT_WRITE_RUN_OUTCOMES = [
  SHAREPOINT_WRITE_RUN_OUTCOME.created,
  SHAREPOINT_WRITE_RUN_OUTCOME.pushed,
  SHAREPOINT_WRITE_RUN_OUTCOME.inSync,
  SHAREPOINT_WRITE_RUN_OUTCOME.superseded,
] as const;

// One write of a document to SharePoint that a member started and a worker
// carries out: the member reads here how it ended. It runs at most once. The
// uploads it makes are `sharepoint_push_attempts`.
export const sharepointWriteRuns = p.pgTable(
  "sharepoint_write_runs",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"sharepointWriteRun">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    /**
     * The version that was current when the member asked, and the only one the
     * run sends. No foreign key: the run records what was asked for, and one
     * whose version was deleted meanwhile is refused when it starts.
     */
    entityVersionId: safeUuid<"entityVersion">("entity_version_id").notNull(),
    kind: p
      .text("kind", { enum: SHAREPOINT_WRITE_RUN_KINDS })
      .notNull()
      .$type<SharepointWriteRunKind>(),
    /** `create`: Microsoft Graph id of the drive the new file goes to. */
    driveId: p.text("drive_id"),
    /** `create`: Microsoft Graph id of the folder the new file goes to. */
    parentItemId: p.text("parent_item_id"),
    /** `create`: a file whose folder the new file goes to, wherever it is then. */
    siblingItemId: p.text("sibling_item_id"),
    /** `create`: the new file's name. */
    fileName: p.text("file_name"),
    /** `create`: the member confirmed who can read the file in the matter. */
    accessWarningConfirmed: p
      .boolean("access_warning_confirmed")
      .notNull()
      .default(false),
    /** Member whose Microsoft grant performs the write. */
    requestedBy: p
      .text("requested_by")
      .references(() => user.id, { onDelete: "set null" }),
    status: p
      .text("status", { enum: SHAREPOINT_WRITE_RUN_STATUSES })
      .notNull()
      .default(SHAREPOINT_WRITE_RUN_STATUS.queued)
      .$type<SharepointWriteRunStatus>(),
    /** `completed`: what the write did. */
    outcome: p
      .text("outcome", { enum: SHAREPOINT_WRITE_RUN_OUTCOMES })
      .$type<SharepointWriteRunOutcome>(),
    /** `refused`: the refusal as a request would have answered it. */
    errorHttpCode: p.integer("error_http_code"),
    errorCode: p.varchar("error_code", { length: 128 }),
    errorMessage: p.varchar("error_message", { length: 1000 }),
    errorHint: p.varchar("error_hint", { length: 1000 }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    startedAt: timestamptz("started_at"),
    /** Renewed while a worker carries the run out; a stale one lost it. */
    heartbeatAt: timestamptz("heartbeat_at"),
    finishedAt: timestamptz("finished_at"),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .index("sharepoint_write_runs_workspace_organization_idx")
      .on(table.workspaceId, table.organizationId),
    p
      .index("sharepoint_write_runs_entity_workspace_idx")
      .on(table.entityId, table.workspaceId),
    p.index("sharepoint_write_runs_requested_by_idx").on(table.requestedBy),
    // The reconciler's walk over runs still waiting for a worker.
    p
      .index("sharepoint_write_runs_queued_idx")
      .on(table.createdAt, table.id)
      .where(sql`${table.status} = 'queued'`),
    // The reconciler's read of runs that outlived their worker.
    p
      .index("sharepoint_write_runs_running_idx")
      .on(table.heartbeatAt, table.id)
      .where(sql`${table.status} = 'running'`),
    // The reconciler's read of ended runs past their retention.
    p
      .index("sharepoint_write_runs_finished_idx")
      .on(table.finishedAt, table.id)
      .where(sql`${table.finishedAt} IS NOT NULL`),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "sharepoint_write_runs_workspace_organization_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "sharepoint_write_runs_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p.check(
      "sharepoint_write_runs_kind_check",
      sql`${table.kind} IN (${sql.join(
        SHAREPOINT_WRITE_RUN_KINDS.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "sharepoint_write_runs_status_check",
      sql`${table.status} IN (${sql.join(
        SHAREPOINT_WRITE_RUN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "sharepoint_write_runs_outcome_check",
      sql`${table.outcome} IN (${sql.join(
        SHAREPOINT_WRITE_RUN_OUTCOMES.map((outcome) => sql`${outcome}`),
        sql`, `,
      )})`,
    ),
    stateFieldsCheck({
      name: "sharepoint_write_runs_kind_fields_check",
      state: table.kind,
      rules: {
        create: { required: [table.driveId, table.fileName] },
        update: {
          absent: [
            table.driveId,
            table.parentItemId,
            table.siblingItemId,
            table.fileName,
          ],
        },
      },
    }),
    p.check(
      "sharepoint_write_runs_destination_check",
      sql`${table.kind} <> 'create' OR pg_catalog.num_nonnulls(${table.parentItemId}, ${table.siblingItemId}) = 1`,
    ),
    stateFieldsCheck({
      name: "sharepoint_write_runs_status_fields_check",
      state: table.status,
      rules: {
        queued: {
          absent: [
            table.startedAt,
            table.heartbeatAt,
            table.finishedAt,
            table.outcome,
            table.errorHttpCode,
            table.errorCode,
            table.errorMessage,
            table.errorHint,
          ],
        },
        running: {
          required: [table.startedAt, table.heartbeatAt],
          absent: [
            table.finishedAt,
            table.outcome,
            table.errorHttpCode,
            table.errorCode,
            table.errorMessage,
            table.errorHint,
          ],
        },
        completed: {
          required: [table.startedAt, table.finishedAt, table.outcome],
          absent: [
            table.errorHttpCode,
            table.errorCode,
            table.errorMessage,
            table.errorHint,
          ],
        },
        refused: {
          required: [table.finishedAt, table.errorHttpCode, table.errorMessage],
          absent: [table.outcome],
        },
        unknown: {
          required: [table.startedAt, table.finishedAt],
          absent: [
            table.outcome,
            table.errorHttpCode,
            table.errorCode,
            table.errorMessage,
            table.errorHint,
          ],
        },
      },
    }),
    p.pgPolicy("sharepoint_write_runs_owner", {
      for: "all",
      to: "public",
      using: sharepointWriteRunsOwner,
      withCheck: sharepointWriteRunsOwner,
    }),
    ...wsOrganizationPolicies("sharepoint_write_runs", {
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);

const SHAREPOINT_SYNC_CONFLICT_REASONS = [
  SHAREPOINT_SYNC_CONFLICT_REASON.remoteChanged,
  SHAREPOINT_SYNC_CONFLICT_REASON.remoteLocked,
] as const;
const SHAREPOINT_SYNC_CONFLICT_STATUSES = [
  SHAREPOINT_SYNC_CONFLICT_STATUS.open,
  SHAREPOINT_SYNC_CONFLICT_STATUS.resolved,
] as const;
const SHAREPOINT_SYNC_CONFLICT_RESOLUTIONS = [
  SHAREPOINT_SYNC_CONFLICT_RESOLUTION.compared,
  SHAREPOINT_SYNC_CONFLICT_RESOLUTION.keptBoth,
  SHAREPOINT_SYNC_CONFLICT_RESOLUTION.dismissed,
  SHAREPOINT_SYNC_CONFLICT_RESOLUTION.pushed,
] as const;

// A document version SharePoint did not take, kept for a person's decision:
// the file changed there first (SharePoint's version then replaces it as the
// current version, and both stay in the history), or it was locked. A pull
// that lands on a version never written to SharePoint records one too.
export const sharepointSyncConflicts = p.pgTable(
  "sharepoint_sync_conflicts",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    ...entityFeatureOrganizationGateColumns(),
    id: pUuid<"sharepointSyncConflict">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    linkId: safeUuid<"sharepointFileLink">("link_id")
      .notNull()
      .references(() => sharepointFileLinks.id, { onDelete: "cascade" }),
    entityId: safeUuid<"entity">("entity_id").notNull(),
    /** The version SharePoint did not take, or that a pull landed on. */
    localVersionId: safeUuid<"entityVersion">("local_version_id").notNull(),
    /**
     * The version holding SharePoint's file that replaced the local one as
     * current. Null until it is pulled; never set on a locked file.
     */
    remoteVersionId: safeUuid<"entityVersion">("remote_version_id"),
    /**
     * The member whose push SharePoint refused; null when a pull found the
     * version never pushed. Account deletion keeps the anonymised user row,
     * so a deleted member's conflicts still name it.
     */
    userId: p
      .text("user_id")
      .references(() => user.id, { onDelete: "set null" }),
    reason: p
      .text("reason", { enum: SHAREPOINT_SYNC_CONFLICT_REASONS })
      .notNull()
      .$type<SharepointSyncConflictReason>(),
    status: p
      .text("status", { enum: SHAREPOINT_SYNC_CONFLICT_STATUSES })
      .notNull()
      .default(SHAREPOINT_SYNC_CONFLICT_STATUS.open)
      .$type<SharepointSyncConflictStatus>(),
    /** `resolved`: how the conflict was closed. */
    resolution: p
      .text("resolution", { enum: SHAREPOINT_SYNC_CONFLICT_RESOLUTIONS })
      .$type<SharepointSyncConflictResolution>(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at")
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    // One open conflict per link and local version: a refusal or pull that
    // meets the same version again updates it.
    p
      .uniqueIndex("sharepoint_sync_conflicts_open_link_version_uidx")
      .on(table.linkId, table.localVersionId)
      .where(sql`${table.status} = 'open'`),
    p
      .index("sharepoint_sync_conflicts_link_status_idx")
      .on(table.linkId, table.status),
    // The document's conflict list, newest first, pages in this order.
    p
      .index("sharepoint_sync_conflicts_workspace_entity_status_idx")
      .on(
        table.workspaceId,
        table.entityId,
        table.status,
        table.createdAt,
        table.id,
      ),
    p
      .index("sharepoint_sync_conflicts_workspace_organization_idx")
      .on(table.workspaceId, table.organizationId),
    p
      .index("sharepoint_sync_conflicts_local_version_idx")
      .on(table.localVersionId),
    p
      .index("sharepoint_sync_conflicts_remote_version_idx")
      .on(table.remoteVersionId),
    p.index("sharepoint_sync_conflicts_user_idx").on(table.userId),
    p
      .foreignKey({
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
        name: "sharepoint_sync_conflicts_entity_workspace_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "sharepoint_sync_conflicts_workspace_organization_fk",
      })
      .onDelete("cascade"),
    // A conflict between versions that no longer exist has nothing to decide.
    p
      .foreignKey({
        columns: [table.localVersionId],
        foreignColumns: [entityVersions.id],
        name: "sharepoint_sync_conflicts_local_version_fk",
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        columns: [table.remoteVersionId],
        foreignColumns: [entityVersions.id],
        name: "sharepoint_sync_conflicts_remote_version_fk",
      })
      .onDelete("cascade"),
    p.check(
      "sharepoint_sync_conflicts_reason_check",
      sql`${table.reason} IN (${sql.join(
        SHAREPOINT_SYNC_CONFLICT_REASONS.map((reason) => sql`${reason}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "sharepoint_sync_conflicts_status_check",
      sql`${table.status} IN (${sql.join(
        SHAREPOINT_SYNC_CONFLICT_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "sharepoint_sync_conflicts_resolution_check",
      sql`${table.resolution} IN (${sql.join(
        SHAREPOINT_SYNC_CONFLICT_RESOLUTIONS.map(
          (resolution) => sql`${resolution}`,
        ),
        sql`, `,
      )})`,
    ),
    stateFieldsCheck({
      name: "sharepoint_sync_conflicts_status_fields_check",
      state: table.status,
      rules: {
        open: { absent: [table.resolution] },
        resolved: { required: [table.resolution] },
      },
    }),
    // A locked file was not changed, so nothing was pulled over the version.
    stateFieldsCheck({
      name: "sharepoint_sync_conflicts_reason_fields_check",
      state: table.reason,
      rules: {
        remote_changed: {},
        remote_locked: { absent: [table.remoteVersionId] },
      },
    }),
    ...wsOrganizationPolicies("sharepoint_sync_conflicts", {
      columns: table,
      references: new Map([
        [
          table.linkId,
          { kind: "owned-by-parent", parent: sharepointFileLinks },
        ],
        [table.entityId, { target: "entities", kind: "owned-content" }],
        [
          table.localVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
        [
          table.remoteVersionId,
          { target: "entity_versions", kind: "owned-content" },
        ],
      ]),
    }),
  ],
);
