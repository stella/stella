import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { FolioCollabSnapshotLoadResponse } from "@stll/api-contract/folio-collab";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  WORKSPACE_STATUS,
  workspaceAcceptsWrites,
} from "@stll/api-contract/workspace-status";
import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";
import { roles } from "@stll/permissions";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import { member, user } from "@/api/db/auth-schema";
import { allOf } from "@/api/db/predicates";
import type { Transaction } from "@/api/db/root";
import { rootDb } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import { abortableTx, safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { FolioCollabTokenPermissions } from "@/api/db/schema";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  desktopEditSessions,
  entities,
  entityVersions,
  folioCollabContributions,
  folioCollabRoomRecords,
  folioCollabRooms,
  folioCollabRoomTokens,
  workspaces,
} from "@/api/db/schema";
import { onMatter } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import { captureError } from "@/api/lib/analytics/capture";
import { createBackgroundAuditRecorder } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@/api/lib/audit-log.constants";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  cleanupObjectAfterWriter,
  lockActiveWorkspaceForBufferIntent,
  lockObjectCleanupIntentsForWriter,
  lockOrganizationObjectIntentsForWriter,
  OBJECT_WRITE_RECOVERY_DELAY_MS,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import {
  withAggregateFolioCollabRoomBatch,
  withAggregateLock,
  withAggregateRowQuery,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { FOLIO_COLLAB_SEED_TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionScopedCount } from "@/api/lib/db/transitions";
import { isDeploymentFeatureEnabled } from "@/api/lib/deployment-feature";
import { liveDesktopEditSessionPredicates } from "@/api/lib/desktop-edit-session-predicates";
import { createOpaqueToken } from "@/api/lib/entities/opaque-tokens";
import {
  lockDocxEditTarget,
  readVersionDocxTarget,
} from "@/api/lib/entity-versions/desktop-edit-session-utils";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import {
  decideFolioSnapshotRecoveryState,
  FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME,
  loadPersistedFolioSnapshot,
} from "@/api/lib/files/folio-collab-snapshot-loader";
import { retireFolioCollabSnapshot } from "@/api/lib/files/folio-collab-snapshot-retirement";
import { writeOrganizationFile } from "@/api/lib/files/organization-file-usage";
import type { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { createFileKey } from "@/api/lib/files/utils";
import { FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE } from "@/api/lib/folio-collab-mime";
import {
  FOLIO_COLLAB_CONTRIBUTOR_MAX_COUNT,
  FOLIO_COLLAB_ROOM_ACTIVITY_TIMEOUT_MS,
  FOLIO_COLLAB_SNAPSHOT_MAX_BASE64_LENGTH,
  FOLIO_COLLAB_SNAPSHOT_MAX_BYTES,
  FOLIO_COLLAB_TOKEN_TTL_MS,
} from "@/api/lib/folio-collab-room-contract";
import { LIMITS } from "@/api/lib/limits";
import { isMemberRole } from "@/api/lib/member-roles";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { createRootScopedDb } from "@/api/lib/root-scoped-db";
import {
  readBucketObjectBoundedIfPresent,
  readS3ObjectIfPresent,
  S3_OBJECT_WRITE_CERTAINTY,
  writeS3ObjectWithRetry,
} from "@/api/lib/s3";
import type { S3ObjectWriteCertainty } from "@/api/lib/s3";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { isSyntheticPrincipal } from "@/api/lib/synthetic-principal/constants";
import { requireSessionCredentialAuthority } from "@/api/lib/synthetic-principal/credential-policy";
import type { SyntheticSessionAuthorityReader } from "@/api/lib/synthetic-principal/session-authority";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

const FOLIO_COLLAB_TOKEN_CLEANUP_BATCH_SIZE = 100;
const FOLIO_COLLAB_SNAPSHOT_CLEANUP_GRACE_MS = 60_000;
const SAVED_ROOM_READ_FAILURE_SINK = failureSink({
  event: "folio_collab.saved_room_read",
  expected: [],
});
const FOLIO_COLLAB_S3_DELETE_TIMEOUT_MS = 10_000;

export {
  FOLIO_COLLAB_SNAPSHOT_MAX_BASE64_LENGTH,
  FOLIO_COLLAB_SNAPSHOT_MAX_BYTES,
  FOLIO_COLLAB_TOKEN_TTL_MS,
  FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
};

const hashFolioCollabToken = (token: string) => hashSha256Hex(token);

export const computeFolioCollabTokenExpiresAt = (now = new Date()) =>
  new Date(now.getTime() + FOLIO_COLLAB_TOKEN_TTL_MS);

type FolioCollabStoredRoomFile = {
  fileId: SafeId<"userFile">;
  mimeType: typeof DOCX_MIME_TYPE | typeof FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE;
};

export const collectFolioCollabStoredRoomFiles = ({
  docxCheckpointFileId,
  docxCheckpointUpdatedAt,
  yjsSnapshotFileId,
  yjsSnapshotUpdatedAt,
}: {
  docxCheckpointFileId: SafeId<"userFile">;
  docxCheckpointUpdatedAt: Date | null;
  yjsSnapshotFileId: SafeId<"userFile">;
  yjsSnapshotUpdatedAt: Date | null;
}) => {
  const storedFiles: FolioCollabStoredRoomFile[] = [];

  if (yjsSnapshotUpdatedAt !== null) {
    storedFiles.push({
      fileId: yjsSnapshotFileId,
      mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
    });
  }

  if (docxCheckpointUpdatedAt !== null) {
    storedFiles.push({
      fileId: docxCheckpointFileId,
      mimeType: DOCX_MIME_TYPE,
    });
  }

  return storedFiles;
};

export type AuthorizedFolioCollabRoom = {
  canEdit: boolean;
  entityId: SafeId<"entity">;
  fileName: string;
  generation: number;
  organizationId: SafeId<"organization">;
  propertyId: SafeId<"property">;
  roomId: SafeId<"folioCollabRoom">;
  scopedDb: ScopedDb;
  tokenExpiresAt: Date;
  sourceSessionExpiresAt: Date | null;
  tokenId: SafeId<"folioCollabRoomToken">;
  userId: SafeId<"user">;
  userName: string;
  workspaceId: SafeId<"workspace">;
};

export type FolioCollabSnapshotTarget = Pick<
  AuthorizedFolioCollabRoom,
  "organizationId" | "roomId" | "scopedDb" | "workspaceId"
>;

type FolioCollabSnapshotStoreAuthority =
  { type: "collab-service" } | { type: "participant"; userId: SafeId<"user"> };

type FolioCollabTokenIssueDb = {
  execute: (query: SQL) => Promise<unknown>;
  insert: (table: typeof folioCollabRoomTokens) => {
    values: (
      row: typeof folioCollabRoomTokens.$inferInsert,
    ) => PromiseLike<unknown>;
  };
};

type IssueFolioCollabTokenOptions = {
  sourceSessionId: string | null;
  readSessionAuthority: SyntheticSessionAuthorityReader;
  generation: number;
  permissions: FolioCollabTokenPermissions;
  roomId: SafeId<"folioCollabRoom">;
  tx: FolioCollabTokenIssueDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

type FolioCollabTokenCleanupDb = {
  execute: (query: SQL) => Promise<unknown>;
};

export const cleanupExpiredFolioCollabRoomTokens = async ({
  db,
  workspaceId,
}: {
  db: FolioCollabTokenCleanupDb;
  workspaceId: SafeId<"workspace">;
}) => {
  await db.execute(sql`
    DELETE FROM ${folioCollabRoomTokens}
    WHERE ${folioCollabRoomTokens.id} IN (
      SELECT ${folioCollabRoomTokens.id}
      FROM ${folioCollabRoomTokens}
      WHERE ${folioCollabRoomTokens.workspaceId} = ${workspaceId}
        AND ${folioCollabRoomTokens.expiresAt} < CURRENT_TIMESTAMP
      ORDER BY ${folioCollabRoomTokens.expiresAt}, ${folioCollabRoomTokens.id}
      LIMIT ${FOLIO_COLLAB_TOKEN_CLEANUP_BATCH_SIZE}
    )
  `);
};

export const issueFolioCollabToken = async ({
  sourceSessionId,
  readSessionAuthority,
  generation,
  permissions,
  roomId,
  tx,
  userId,
  workspaceId,
}: IssueFolioCollabTokenOptions) => {
  const token = createOpaqueToken();
  const now = new Date();
  const authority = isSyntheticPrincipal({ userId })
    ? requireSessionCredentialAuthority(
        await readSessionAuthority({
          sessionId: sourceSessionId,
          userId,
          now,
        }),
      )
    : null;
  const tokenExpiresAt = authority
    ? new Date(
        Math.min(
          computeFolioCollabTokenExpiresAt(now).getTime(),
          authority.expiresAt.getTime(),
        ),
      )
    : computeFolioCollabTokenExpiresAt(now);
  await cleanupExpiredFolioCollabRoomTokens({ db: tx, workspaceId });
  await tx.insert(folioCollabRoomTokens).values({
    expiresAt: tokenExpiresAt,
    sourceSessionId: authority?.sessionId ?? null,
    generation,
    id: createSafeId<"folioCollabRoomToken">(),
    permissions,
    roomId,
    tokenHash: hashFolioCollabToken(token),
    userId,
    workspaceId,
  });

  return { token, tokenExpiresAt };
};

export const recordFolioCollabContribution = async ({
  lockedRoom,
  recordedAt = new Date(),
  roomId,
  tx,
  userId,
  workspaceId,
}: {
  lockedRoom?: {
    baseVersionId: SafeId<"entityVersion">;
    entityId: SafeId<"entity">;
  };
  recordedAt?: Date;
  roomId: SafeId<"folioCollabRoom">;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
}) => {
  const room =
    lockedRoom ??
    (
      await tx
        .select({
          baseVersionId: folioCollabRooms.baseVersionId,
          entityId: folioCollabRooms.entityId,
        })
        .from(folioCollabRooms)
        .where(
          and(
            eq(folioCollabRooms.id, roomId),
            eq(folioCollabRooms.workspaceId, workspaceId),
          ),
        )
        .limit(1)
        .for("update")
    ).at(0);
  if (!room) {
    return false;
  }

  const refreshed = await tx
    .update(folioCollabContributions)
    .set({ updatedAt: recordedAt })
    .where(
      and(
        eq(folioCollabContributions.roomId, roomId),
        eq(folioCollabContributions.userId, userId),
      ),
    )
    .returning({ id: folioCollabContributions.id });
  if (refreshed.at(0)) {
    return true;
  }

  const contributionCount = await tx.$count(
    folioCollabContributions,
    and(
      eq(folioCollabContributions.roomId, roomId),
      eq(folioCollabContributions.workspaceId, workspaceId),
    ),
  );
  if (contributionCount >= FOLIO_COLLAB_CONTRIBUTOR_MAX_COUNT) {
    return false;
  }

  await tx
    .insert(folioCollabContributions)
    .values({
      entityId: room.entityId,
      id: createSafeId<"folioCollabContribution">(),
      roomId,
      sinceVersionId: room.baseVersionId,
      userId,
      workspaceId,
    })
    .onConflictDoNothing({
      target: [
        folioCollabContributions.roomId,
        folioCollabContributions.userId,
      ],
    });
  return true;
};

export const refreshFolioCollabToken = async ({
  tokenId,
  sourceSessionExpiresAt,
  tx,
}: {
  tokenId: SafeId<"folioCollabRoomToken">;
  sourceSessionExpiresAt: Date | null;
  tx: Transaction;
}) => {
  const nextExpiry = computeFolioCollabTokenExpiresAt();
  const tokenExpiresAt = sourceSessionExpiresAt
    ? new Date(Math.min(nextExpiry.getTime(), sourceSessionExpiresAt.getTime()))
    : nextExpiry;
  if (tokenExpiresAt <= new Date()) {
    return null;
  }
  const refreshed = await tx
    .update(folioCollabRoomTokens)
    .set({ expiresAt: tokenExpiresAt })
    .where(eq(folioCollabRoomTokens.id, tokenId))
    .returning({ id: folioCollabRoomTokens.id });

  if (!refreshed.at(0)) {
    return null;
  }

  return { tokenExpiresAt };
};

export type FolioCollabRoomAuthorizationResult =
  | { status: "authorized"; value: AuthorizedFolioCollabRoom }
  | { status: "generation-conflict" }
  | { status: "missing" }
  | { status: "token-expired" }
  | { status: "workspace-access-revoked" };

type FolioCollabRoomDecisionInput = {
  actualGeneration: number;
  expiresAt: Date;
  now: Date;
  organizationRole: string | null;
  tokenCanEdit: boolean;
  tokenGeneration: number;
  /** The database access rule's answer for the token's user. */
  reachesMatter: boolean;
  workspaceStatus: (typeof workspaces.$inferSelect)["status"];
};

export const canUseFolioCollabWorkspace = ({
  organizationRole,
  reachesMatter,
}: Pick<FolioCollabRoomDecisionInput, "organizationRole" | "reachesMatter">) =>
  reachesMatter && organizationRole !== null && isMemberRole(organizationRole);

const decideFolioCollabRoomAuthorization = ({
  actualGeneration,
  expiresAt,
  now,
  organizationRole,
  tokenCanEdit,
  tokenGeneration,
  reachesMatter,
  workspaceStatus,
}: FolioCollabRoomDecisionInput):
  | { status: "authorized"; canEdit: boolean }
  | { status: "generation-conflict" }
  | { status: "token-expired" }
  | { status: "workspace-access-revoked" } => {
  if (expiresAt.getTime() <= now.getTime()) {
    return { status: "token-expired" };
  }

  if (tokenGeneration !== actualGeneration) {
    return { status: "generation-conflict" };
  }

  if (!workspaceAcceptsWrites(workspaceStatus)) {
    return { status: "workspace-access-revoked" };
  }

  const role = organizationRole;
  const canUseWorkspace = canUseFolioCollabWorkspace({
    organizationRole: role,
    reachesMatter,
  });
  if (role === null || !isMemberRole(role) || !canUseWorkspace) {
    return { status: "workspace-access-revoked" };
  }

  const canEdit =
    tokenCanEdit && roles[role].authorize({ entity: ["update"] }).success;
  return { status: "authorized", canEdit };
};

export const authorizeFolioCollabRoom = async ({
  roomId,
  token,
  db = rootDb,
  createScopedDb = createRootScopedDb,
  readSessionAuthority,
}: {
  db?: Pick<typeof rootDb, "select">;
  createScopedDb?: typeof createRootScopedDb;
  readSessionAuthority: SyntheticSessionAuthorityReader;
  roomId: SafeId<"folioCollabRoom">;
  token: string;
}): Promise<FolioCollabRoomAuthorizationResult> => {
  const tokenHash = hashFolioCollabToken(token);

  // The token hash is the only trusted lookup key before its tenant is known.
  // This owner-level read derives one workspace, then every subsequent room
  // operation uses the scoped database capability returned below.
  const rows = await db
    .select({
      entityId: folioCollabRooms.entityId,
      expiresAt: folioCollabRoomTokens.expiresAt,
      fileName: folioCollabRooms.fileName,
      generation: folioCollabRooms.generation,
      organizationId: workspaces.organizationId,
      organizationRole: member.role,
      permissions: folioCollabRoomTokens.permissions,
      propertyId: folioCollabRooms.propertyId,
      sourceSessionId: folioCollabRoomTokens.sourceSessionId,
      tokenId: folioCollabRoomTokens.id,
      tokenGeneration: folioCollabRoomTokens.generation,
      userId: folioCollabRoomTokens.userId,
      userName: user.name,
      workspaceId: folioCollabRooms.workspaceId,
      reachesMatter: memberReachesMatterSql(
        {
          organizationId: workspaces.organizationId,
          userId: folioCollabRoomTokens.userId,
        },
        folioCollabRooms.workspaceId,
      ),
      workspaceStatus: workspaces.status,
    })
    .from(folioCollabRoomTokens)
    .innerJoin(
      folioCollabRooms,
      and(
        eq(folioCollabRoomTokens.roomId, folioCollabRooms.id),
        eq(folioCollabRoomTokens.workspaceId, folioCollabRooms.workspaceId),
      ),
    )
    .innerJoin(workspaces, eq(folioCollabRooms.workspaceId, workspaces.id))
    .innerJoin(user, eq(user.id, folioCollabRoomTokens.userId))
    .leftJoin(
      member,
      and(
        eq(member.userId, folioCollabRoomTokens.userId),
        eq(member.organizationId, workspaces.organizationId),
      ),
    )
    .where(
      and(
        eq(folioCollabRoomTokens.roomId, roomId),
        eq(folioCollabRoomTokens.tokenHash, tokenHash),
      ),
    )
    .limit(1);

  const row = rows.at(0);
  if (!row) {
    return { status: "missing" };
  }

  const synthetic = isSyntheticPrincipal({ userId: row.userId });
  const authority = synthetic
    ? await readSessionAuthority({
        sessionId: row.sourceSessionId,
        userId: row.userId,
      })
    : null;
  if (synthetic && !authority) {
    return { status: "token-expired" };
  }
  const tokenExpiresAt = authority
    ? new Date(Math.min(row.expiresAt.getTime(), authority.expiresAt.getTime()))
    : row.expiresAt;
  const decision = decideFolioCollabRoomAuthorization({
    actualGeneration: row.generation,
    expiresAt: tokenExpiresAt,
    now: new Date(),
    organizationRole: row.organizationRole,
    tokenCanEdit: row.permissions.canEdit,
    tokenGeneration: row.tokenGeneration,
    reachesMatter: row.reachesMatter,
    workspaceStatus: row.workspaceStatus,
  });
  if (decision.status !== "authorized") {
    return decision;
  }

  return {
    status: "authorized",
    value: {
      canEdit: decision.canEdit,
      entityId: row.entityId,
      fileName: row.fileName,
      generation: row.generation,
      organizationId: row.organizationId,
      propertyId: row.propertyId,
      roomId,
      scopedDb: createScopedDb({
        organizationId: row.organizationId,
        userId: brandPersistedUserId(row.userId),
        workspaceIds: [row.workspaceId],
      }),
      tokenExpiresAt,
      sourceSessionExpiresAt: authority?.expiresAt ?? null,
      tokenId: row.tokenId,
      userId: brandPersistedUserId(row.userId),
      userName: row.userName,
      workspaceId: row.workspaceId,
    },
  };
};

type TouchFolioCollabRoomResult =
  | { status: "active"; activeAt: Date }
  | { status: "desktop-conflict" }
  | { status: "room-missing" }
  | { status: "workspace-inactive" };

export const folioCollabSeedClaimLeaseOnHeartbeat = ({
  touchedAt,
  userId,
}: {
  touchedAt: Date;
  userId: SafeId<"user">;
}) => sql`CASE
  WHEN ${folioCollabRooms.seedState} = 'claimed'
    AND ${folioCollabRooms.seedClaimedBy} = ${userId}
  THEN ${touchedAt}
  ELSE ${folioCollabRooms.seedClaimedAt}
END`;

export const touchFolioCollabRoom = async (
  value: AuthorizedFolioCollabRoom,
): Promise<TouchFolioCollabRoomResult> => {
  const touchedAt = new Date();
  return await value.scopedDb(async (tx) => {
    const { rows: workspaceRows } = await withAggregateRowQuery({
      aggregate: "workspace",
      id: { id: value.workspaceId, organizationId: value.organizationId },
      mode: "update",
      tx,
      select: (lockTx) =>
        lockTx
          .select({
            id: workspaces.id,
            organizationId: workspaces.organizationId,
            status: workspaces.status,
          })
          .from(workspaces),
    });
    if (!workspaceAcceptsWrites(workspaceRows.at(0)?.status)) {
      return {
        status: "workspace-inactive",
      } satisfies TouchFolioCollabRoomResult;
    }

    await lockDocxEditTarget({
      entityId: value.entityId,
      propertyId: value.propertyId,
      tx,
      workspaceId: value.workspaceId,
    });

    const desktopSessions = await tx
      .select({ id: desktopEditSessions.id })
      .from(desktopEditSessions)
      .where(
        allOf([
          eq(desktopEditSessions.entityId, value.entityId),
          eq(desktopEditSessions.propertyId, value.propertyId),
          eq(desktopEditSessions.workspaceId, value.workspaceId),
          ...liveDesktopEditSessionPredicates(touchedAt),
        ]),
      )
      .limit(1);
    if (desktopSessions.at(0)) {
      return {
        status: "desktop-conflict",
      } satisfies TouchFolioCollabRoomResult;
    }

    const updated = await tx
      .update(folioCollabRooms)
      .set({
        lastActivityAt: touchedAt,
        seedClaimedAt: folioCollabSeedClaimLeaseOnHeartbeat({
          touchedAt,
          userId: value.userId,
        }),
      })
      .where(
        and(
          eq(folioCollabRooms.id, value.roomId),
          eq(folioCollabRooms.workspaceId, value.workspaceId),
        ),
      )
      .returning({
        baseVersionId: folioCollabRooms.baseVersionId,
        entityId: folioCollabRooms.entityId,
        id: folioCollabRooms.id,
      });

    const updatedRoom = updated.at(0);
    if (!updatedRoom) {
      return { status: "room-missing" } satisfies TouchFolioCollabRoomResult;
    }
    // Only a participant who may edit contributes to the published version.
    // The UPDATE above already holds the row lock on `folio_collab_rooms`.
    if (value.canEdit) {
      await recordFolioCollabContribution({
        lockedRoom: {
          baseVersionId: updatedRoom.baseVersionId,
          entityId: updatedRoom.entityId,
        },
        recordedAt: touchedAt,
        roomId: value.roomId,
        tx,
        userId: value.userId,
        workspaceId: value.workspaceId,
      });
    }
    return {
      status: "active",
      activeAt: touchedAt,
    } satisfies TouchFolioCollabRoomResult;
  });
};

type LoadedFolioCollabSnapshot = Extract<
  FolioCollabSnapshotLoadResponse,
  { loadOutcome: typeof FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME.loaded }
>;

/** A room's stored state, before the service load adds the room's seed. */
type FolioCollabStoredSnapshot =
  | Exclude<FolioCollabSnapshotLoadResponse, LoadedFolioCollabSnapshot>
  | Omit<LoadedFolioCollabSnapshot, "seedDocxBase64">;

type FolioCollabStoredSnapshotBytes =
  | Exclude<FolioCollabSnapshotLoadResponse, LoadedFolioCollabSnapshot>
  | (Omit<LoadedFolioCollabSnapshot, "seedDocxBase64" | "snapshotBase64"> & {
      snapshotBytes: Uint8Array | null;
    });

type FolioCollabSnapshotBytesLoadResult = Result<
  {
    snapshot: FolioCollabStoredSnapshotBytes;
    rawSnapshotSha256Hex: string | null;
  } | null,
  HandlerError
>;

type FolioCollabSnapshotLoadResult = Result<
  {
    snapshot: FolioCollabStoredSnapshot;
    rawSnapshotSha256Hex: string | null;
  } | null,
  HandlerError
>;

type SnapshotRecoveryPointer = Pick<
  typeof folioCollabRooms.$inferSelect,
  | "baseVersionId"
  | "generation"
  | "seededAt"
  | "savedSnapshotCut"
  | "sourceVersionId"
  | "docxCheckpointFileId"
  | "docxCheckpointUpdatedAt"
  | "yjsSnapshotFileId"
  | "yjsSnapshotRevision"
  | "yjsSnapshotUpdatedAt"
> & { savedVersionCreatedAt: Date };

type RecoverRefusedFolioSnapshotOptions = {
  value: FolioCollabSnapshotTarget;
  snapshotPointer: SnapshotRecoveryPointer;
  snapshotSha256Hex: string;
};

const recoverRefusedFolioSnapshot = async ({
  value,
  snapshotPointer,
  snapshotSha256Hex,
}: RecoverRefusedFolioSnapshotOptions) => {
  const recovered = await value.scopedDb(async (tx) => {
    await withAggregateLock({
      aggregate: "workspace",
      id: { id: value.workspaceId, organizationId: value.organizationId },
      mode: "update",
      tx,
    });
    const generation = snapshotPointer.generation + 1;
    const changed = await transitionScopedCount({
      tx,
      spec: FOLIO_COLLAB_SEED_TRANSITIONS,
      where:
        and(
          eq(folioCollabRooms.id, value.roomId),
          eq(folioCollabRooms.workspaceId, value.workspaceId),
          eq(folioCollabRooms.generation, snapshotPointer.generation),
          // A native record log is bound to this source version for its lifetime.
          eq(folioCollabRooms.authorityTerm, 0),
          eq(folioCollabRooms.baseVersionId, snapshotPointer.baseVersionId),
          eq(
            folioCollabRooms.docxCheckpointFileId,
            snapshotPointer.docxCheckpointFileId,
          ),
          snapshotPointer.savedSnapshotCut === null
            ? isNull(folioCollabRooms.savedSnapshotCut)
            : eq(
                folioCollabRooms.savedSnapshotCut,
                snapshotPointer.savedSnapshotCut,
              ),
          eq(
            folioCollabRooms.yjsSnapshotFileId,
            snapshotPointer.yjsSnapshotFileId,
          ),
          eq(
            folioCollabRooms.yjsSnapshotRevision,
            snapshotPointer.yjsSnapshotRevision,
          ),
          sql`EXISTS (
            SELECT 1
            FROM ${workspaces}
            WHERE ${workspaces.id} = ${value.workspaceId}
              AND ${workspaces.organizationId} = ${value.organizationId}
              AND ${workspaces.status} = 'active'
          )`,
        ) ?? panic("Snapshot recovery requires a room predicate"),
      options: {
        from: ["empty", "claimed", "seeded"],
        to: "empty",
        set: {
          generation,
          updatedAt: new Date(),
          seedClaimedAt: null,
          seedClaimedBy: null,
          seededAt: null,
          sourceVersionId: snapshotPointer.baseVersionId,
          docxCheckpointFileId: createSafeId<"userFile">(),
          docxCheckpointSha256Hex: null,
          docxCheckpointSnapshotSha256Hex: null,
          docxCheckpointSizeBytes: null,
          docxCheckpointScanWarnings: null,
          docxCheckpointUpdatedAt: null,
          ...retireFolioCollabSnapshot({
            snapshotFileId: createSafeId<"userFile">(),
            now: new Date(),
            state: decideFolioSnapshotRecoveryState({
              snapshotSha256Hex,
              savedSnapshotCut: snapshotPointer.savedSnapshotCut,
              savedVersionId: snapshotPointer.baseVersionId,
              snapshotUpdatedAt: snapshotPointer.yjsSnapshotUpdatedAt,
              savedVersionCreatedAt: snapshotPointer.savedVersionCreatedAt,
              seededAt: snapshotPointer.seededAt,
              historicalBaseline:
                snapshotPointer.sourceVersionId ===
                snapshotPointer.baseVersionId
                  ? "initial-seed"
                  : "publication",
            }),
          }),
        },
      },
      recordTransitionAuditEvent: async (auditTx) => {
        const retiredKeys = [
          createFileKey({
            fileId: snapshotPointer.yjsSnapshotFileId,
            mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
            organizationId: value.organizationId,
            workspaceId: value.workspaceId,
          }),
        ];
        if (snapshotPointer.docxCheckpointUpdatedAt !== null) {
          retiredKeys.push(
            createFileKey({
              fileId: snapshotPointer.docxCheckpointFileId,
              mimeType: DOCX_MIME_TYPE,
              organizationId: value.organizationId,
              workspaceId: value.workspaceId,
            }),
          );
        }
        await auditTx.insert(bufferObjectCleanupIntents).values(
          retiredKeys.map((objectKey) => ({
            id: createSafeId<"pendingUpload">(),
            nextAttemptAt: new Date(
              Temporal.Now.instant().epochMilliseconds +
                FOLIO_COLLAB_SNAPSHOT_CLEANUP_GRACE_MS,
            ),
            objectKey,
            organizationId: value.organizationId,
            status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
            workspaceId: value.workspaceId,
          })),
        );
        const actor = TENANT_SYSTEM_ACTOR.folioCollaborationRecovery;
        const recordAuditEvent = createBackgroundAuditRecorder({
          organizationId: value.organizationId,
          workspaceId: value.workspaceId,
          userId: actor,
          execution: {
            performer: {
              type: "service",
              id: actor,
              name: "Collaboration recovery",
            },
            trigger: { type: "system", source: actor },
          },
        });
        await recordAuditEvent(auditTx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.FOLIO_COLLAB_ROOM,
          resourceId: value.roomId,
          changes: {
            generation: {
              old: snapshotPointer.generation,
              new: generation,
            },
          },
          metadata: {
            kind: "snapshot-rematerialization",
            snapshotRevision: snapshotPointer.yjsSnapshotRevision,
          },
        });
      },
    });
    if (changed === 0) {
      return null;
    }
    return { generation };
  });
  if (recovered !== null) {
    return {
      status: "reset",
      generation: recovered.generation,
      resetGeneration: snapshotPointer.generation,
    } as const;
  }
  return { status: "replaced" } as const;
};

/** The pointer a room move compares against: what was read is still there. */
export type SavedFolioCollabRoom = Pick<
  typeof folioCollabRooms.$inferSelect,
  | "id"
  | "propertyId"
  | "fileName"
  | "generation"
  | "baseVersionId"
  | "docxCheckpointFileId"
  | "docxCheckpointUpdatedAt"
  | "yjsSnapshotFileId"
  | "yjsSnapshotRevision"
  | "yjsSnapshotUpdatedAt"
>;

type ReadSavedFolioCollabRoomOptions = {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  signal?: AbortSignal | undefined;
};

/**
 * The file's collaboration room when everything it holds is saved in the
 * version it edits, so a version written outside it can move it on without
 * losing a change; null when there is no such room or the read was
 * aborted. Read before that write and outside its transaction, because the
 * room's state is a stored object.
 */
const readSavedFolioCollabRoom = async ({
  safeDb,
  organizationId,
  workspaceId,
  entityId,
  propertyId,
  signal,
}: ReadSavedFolioCollabRoomOptions): Promise<
  Result<SavedFolioCollabRoom | null, SafeDbError>
> => {
  const rooms = await safeDb(
    async (tx) =>
      await tx
        .select({
          id: folioCollabRooms.id,
          propertyId: folioCollabRooms.propertyId,
          fileName: folioCollabRooms.fileName,
          generation: folioCollabRooms.generation,
          baseVersionId: folioCollabRooms.baseVersionId,
          sourceVersionId: folioCollabRooms.sourceVersionId,
          savedSnapshotCut: folioCollabRooms.savedSnapshotCut,
          seededAt: folioCollabRooms.seededAt,
          savedVersionCreatedAt: entityVersions.createdAt,
          docxCheckpointFileId: folioCollabRooms.docxCheckpointFileId,
          docxCheckpointUpdatedAt: folioCollabRooms.docxCheckpointUpdatedAt,
          yjsSnapshotFileId: folioCollabRooms.yjsSnapshotFileId,
          yjsSnapshotRevision: folioCollabRooms.yjsSnapshotRevision,
          yjsSnapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
        })
        .from(folioCollabRooms)
        .innerJoin(
          entityVersions,
          and(
            eq(entityVersions.id, folioCollabRooms.baseVersionId),
            eq(entityVersions.workspaceId, folioCollabRooms.workspaceId),
          ),
        )
        .where(
          and(
            eq(folioCollabRooms.workspaceId, workspaceId),
            eq(folioCollabRooms.entityId, entityId),
            eq(folioCollabRooms.propertyId, propertyId),
            // A native record log stays bound to its source version.
            eq(folioCollabRooms.authorityTerm, 0),
          ),
        )
        .limit(1),
  );
  if (Result.isError(rooms)) {
    return Result.err(rooms.error);
  }
  const room = rooms.value.at(0);
  if (room === undefined) {
    return Result.ok(null);
  }
  const {
    sourceVersionId,
    savedSnapshotCut,
    seededAt,
    savedVersionCreatedAt,
    ...pointer
  } = room;
  // Nothing stored beyond the version the room was seeded from.
  if (room.yjsSnapshotUpdatedAt === null) {
    return Result.ok(pointer);
  }
  const snapshot = await Result.tryPromise({
    try: async () =>
      await readBucketObjectBoundedIfPresent({
        bucket: envBase.S3_BUCKET,
        key: createFileKey({
          fileId: room.yjsSnapshotFileId,
          mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
          organizationId,
          workspaceId,
        }),
        maxBytes: FOLIO_COLLAB_SNAPSHOT_MAX_BYTES,
        signal: AbortSignal.any([
          AbortSignal.timeout(10_000),
          ...(signal === undefined ? [] : [signal]),
        ]),
      }),
    catch: (cause) => cause,
  });
  // The caller stopped: it writes nothing, so there is nothing to move.
  if (signal?.aborted) {
    return Result.ok(null);
  }
  if (Result.isError(snapshot)) {
    // The room keeps its version, as if it held unsaved changes.
    observeFailure(snapshot.error, {
      sink: SAVED_ROOM_READ_FAILURE_SINK,
      ctx: { organizationId, workspaceId, entityId },
    });
    return Result.ok(null);
  }
  // A snapshot replaced since the read cannot be told saved.
  if (snapshot.value === null) {
    return Result.ok(null);
  }
  const state = decideFolioSnapshotRecoveryState({
    savedSnapshotCut,
    savedVersionId: room.baseVersionId,
    snapshotSha256Hex: hashSha256Hex(snapshot.value),
    snapshotUpdatedAt: room.yjsSnapshotUpdatedAt,
    savedVersionCreatedAt,
    seededAt,
    historicalBaseline:
      sourceVersionId === room.baseVersionId ? "initial-seed" : "publication",
  });
  return Result.ok(state === "saved" ? pointer : null);
};

type DocumentRoomsScope = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
};

const selectDocumentRooms = async (
  tx: Transaction,
  { workspaceId, entityId }: DocumentRoomsScope,
) => {
  const query = tx
    .select({
      id: folioCollabRooms.id,
      propertyId: folioCollabRooms.propertyId,
      generation: folioCollabRooms.generation,
      baseVersionId: folioCollabRooms.baseVersionId,
      fileName: folioCollabRooms.fileName,
      docxCheckpointFileId: folioCollabRooms.docxCheckpointFileId,
      docxCheckpointUpdatedAt: folioCollabRooms.docxCheckpointUpdatedAt,
      yjsSnapshotFileId: folioCollabRooms.yjsSnapshotFileId,
      yjsSnapshotRevision: folioCollabRooms.yjsSnapshotRevision,
      yjsSnapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
      native: sql<boolean>`${folioCollabRooms.authorityTerm} > 0`,
      // A lease only reserves ids; every other record is a change.
      recorded: sql<boolean>`EXISTS (SELECT 1 FROM ${folioCollabRoomRecords} WHERE ${folioCollabRoomRecords.roomId} = ${folioCollabRooms.id} AND ${folioCollabRoomRecords.record}->>'type' IS DISTINCT FROM 'leased')`,
      // Someone who has only joined claimed the room and stored nothing yet.
      active: sql<boolean>`COALESCE(GREATEST(${folioCollabRooms.lastActivityAt}, ${folioCollabRooms.seedClaimedAt}) > now() - (${FOLIO_COLLAB_ROOM_ACTIVITY_TIMEOUT_MS} * interval '1 millisecond'), false)`,
    })
    .from(folioCollabRooms)
    .where(
      and(
        eq(folioCollabRooms.workspaceId, workspaceId),
        eq(folioCollabRooms.entityId, entityId),
      ),
    )
    .orderBy(asc(folioCollabRooms.propertyId));
  // A document has at most one room per column.
  const read = await readBounded(query, LIMITS.propertiesCount);
  return read.type === "overflow"
    ? panic("A document has more shared edits than a matter has columns")
    : read.rows;
};

type DocumentRoom = Awaited<ReturnType<typeof selectDocumentRooms>>[number];

/** Every saved room of a document, read before the write that moves them. */
export const readSavedFolioCollabRooms = async ({
  safeDb: callerDb,
  organizationId,
  workspaceId,
  entityId,
  signal,
}: Omit<ReadSavedFolioCollabRoomOptions, "propertyId">): Promise<
  Result<SavedFolioCollabRoom[], SafeDbError>
> => {
  const safeDb = onMatter(callerDb, workspaceId);
  const rooms = await safeDb(
    async (tx) => await selectDocumentRooms(tx, { workspaceId, entityId }),
  );
  if (Result.isError(rooms)) {
    return Result.err(rooms.error);
  }
  const saved: SavedFolioCollabRoom[] = [];
  for (const { propertyId } of rooms.value) {
    // db-await-in-loop: at most one room per file column, each compared with its own stored snapshot, which is held in memory one at a time
    const room = await readSavedFolioCollabRoom({
      safeDb,
      organizationId,
      workspaceId,
      entityId,
      propertyId,
      signal,
    });
    if (Result.isError(room)) {
      return Result.err(room.error);
    }
    if (room.value !== null) {
      saved.push(room.value);
    }
  }
  return Result.ok(saved);
};

/**
 * The document's rooms, locked so that none stores or publishes until the
 * caller's transaction ends. The caller holds the matter's key, which keeps
 * new editors out, and locks the document only after this. The edit locks
 * come first, in the order a version's withdrawal takes them. A caller that
 * replaces one named file passes its column: that edit lock is taken in the
 * same order, whether or not the file has a room.
 */
export const lockDocumentFolioCollabRooms = async (
  tx: Transaction,
  {
    filePropertyId,
    ...scope
  }: DocumentRoomsScope & {
    filePropertyId?: SafeId<"property"> | undefined;
  },
): Promise<DocumentRoom[]> => {
  const rooms = await selectDocumentRooms(tx, scope);
  const locked = new Set(rooms.map(({ propertyId }) => propertyId));
  if (filePropertyId !== undefined) {
    locked.add(filePropertyId);
  }
  for (const propertyId of [...locked].toSorted(compareCodeUnit)) {
    // db-await-in-loop: ordered advisory-lock acquisition; a single statement guarantees no evaluation order
    await lockDocxEditTarget({ ...scope, propertyId, tx });
  }
  if (rooms.length === 0) {
    return [];
  }
  await withAggregateFolioCollabRoomBatch({
    tx,
    ids: rooms.map(({ id }) => ({ id, workspaceId: scope.workspaceId })),
    mode: "update",
  });
  return await selectDocumentRooms(tx, scope);
};

/** The room as it was read saved, if nothing was stored in it since. */
const findUnchangedSavedRoom = (
  saved: readonly SavedFolioCollabRoom[],
  room: DocumentRoom,
) =>
  saved.find(
    (read) =>
      read.id === room.id &&
      read.generation === room.generation &&
      read.baseVersionId === room.baseVersionId &&
      read.docxCheckpointFileId === room.docxCheckpointFileId &&
      read.yjsSnapshotFileId === room.yjsSnapshotFileId &&
      read.yjsSnapshotRevision === room.yjsSnapshotRevision,
  );

type DocumentsScope = {
  workspaceId: SafeId<"workspace">;
  entityIds: readonly SafeId<"entity">[];
};

/** The documents among these that have a room, with their current version. */
const selectDocumentsWithRooms = async (
  tx: Transaction,
  { workspaceId, entityIds }: DocumentsScope,
) =>
  await tx
    .select({
      id: entities.id,
      name: entities.name,
      currentVersionId: entities.currentVersionId,
    })
    .from(entities)
    .where(
      and(
        eq(entities.workspaceId, workspaceId),
        inArray(entities.id, [...entityIds]),
        exists(
          tx
            .select({ id: folioCollabRooms.id })
            .from(folioCollabRooms)
            .where(
              and(
                eq(folioCollabRooms.entityId, entities.id),
                eq(folioCollabRooms.workspaceId, workspaceId),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(entities.id))
    .limit(entityIds.length);

type ReadSavedRoomsOfDocumentsOptions = DocumentsScope & {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
};

/** `readSavedFolioCollabRooms` for every one of these documents. */
export const readSavedFolioCollabRoomsOfDocuments = async ({
  safeDb: callerDb,
  organizationId,
  workspaceId,
  entityIds,
}: ReadSavedRoomsOfDocumentsOptions): Promise<
  Result<SavedFolioCollabRoom[], SafeDbError>
> => {
  const safeDb = onMatter(callerDb, workspaceId);
  const documents = await safeDb(
    async (tx) =>
      await selectDocumentsWithRooms(tx, { workspaceId, entityIds }),
  );
  if (Result.isError(documents)) {
    return Result.err(documents.error);
  }
  const saved: SavedFolioCollabRoom[] = [];
  for (const { id } of documents.value) {
    // db-await-in-loop: only documents edited together, whose stored states are held in memory one at a time
    const rooms = await readSavedFolioCollabRooms({
      safeDb,
      organizationId,
      workspaceId,
      entityId: id,
    });
    if (Result.isError(rooms)) {
      return Result.err(rooms.error);
    }
    pushEach(saved, rooms.value);
  }
  return Result.ok(saved);
};

/**
 * Schedule the removal of what the rooms of these documents stored. Call it in
 * the transaction that removes the documents, once no room can store more: the
 * rows go with the documents and nothing else names the files.
 */
export const scheduleFolioCollabRoomFileCleanup = async (
  tx: Transaction,
  {
    organizationId,
    ...scope
  }: DocumentsScope & { organizationId: SafeId<"organization"> },
): Promise<void> => {
  const { workspaceId } = scope;
  const rooms: DocumentRoom[] = [];
  for (const { id } of await selectDocumentsWithRooms(tx, scope)) {
    // db-await-in-loop: only documents edited together
    const stored = await selectDocumentRooms(tx, { workspaceId, entityId: id });
    pushEach(rooms, stored);
  }
  const nextAttemptAt = new Date(
    Temporal.Now.instant().epochMilliseconds +
      FOLIO_COLLAB_SNAPSHOT_CLEANUP_GRACE_MS,
  );
  const intents = rooms.flatMap((room) =>
    collectFolioCollabStoredRoomFiles(room).map(({ fileId, mimeType }) => ({
      id: createSafeId<"pendingUpload">(),
      nextAttemptAt,
      objectKey: createFileKey({
        fileId,
        mimeType,
        organizationId,
        workspaceId,
      }),
      organizationId,
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
      workspaceId,
    })),
  );
  if (intents.length === 0) {
    return;
  }
  // audit: skip - the audited removal of the documents owns their stored files.
  await tx.insert(bufferObjectCleanupIntents).values(intents);
};

/** Why the rooms of a document keep it from being removed. */
export type FolioCollabRoomHold = {
  /**
   * `editing`: someone is in the room. `unsaved`: it holds text of the current
   * version that a member can still save. `stranded`: its text belongs to an
   * earlier version or to a record log, so no version can take it.
   */
  type: "editing" | "unsaved" | "stranded";
  entityId: SafeId<"entity">;
  documentName: string;
  roomId: SafeId<"folioCollabRoom">;
};

/**
 * The first room that holds text in no version, or that someone is in. Rooms
 * read as saved before the transaction count as saved only while unchanged.
 */
export const readFolioCollabRoomHold = async (
  tx: Transaction,
  {
    saved,
    ...scope
  }: DocumentsScope & { saved: readonly SavedFolioCollabRoom[] },
): Promise<FolioCollabRoomHold | null> => {
  const holds: FolioCollabRoomHold[] = [];
  for (const document of await selectDocumentsWithRooms(tx, scope)) {
    // db-await-in-loop: only documents edited together
    const rooms = await selectDocumentRooms(tx, {
      workspaceId: scope.workspaceId,
      entityId: document.id,
    });
    for (const room of rooms) {
      const hold = {
        entityId: document.id,
        documentName: document.name,
        roomId: room.id,
      };
      if (room.active) {
        return { ...hold, type: "editing" };
      }
      const holdsText = room.native
        ? room.recorded || room.yjsSnapshotUpdatedAt !== null
        : room.yjsSnapshotUpdatedAt !== null &&
          findUnchangedSavedRoom(saved, room) === undefined;
      if (holdsText) {
        holds.push({
          ...hold,
          type:
            room.native || room.baseVersionId !== document.currentVersionId
              ? "stranded"
              : "unsaved",
        });
      }
    }
  }
  return holds.at(0) ?? null;
};

type DecideFolioCollabRoomsOnReplaceOptions = {
  rooms: readonly DocumentRoom[];
  saved: readonly SavedFolioCollabRoom[];
  currentVersionId: SafeId<"entityVersion"> | null;
};

export type FolioCollabRoomsOnReplace =
  | { type: "editing" }
  | { type: "unsaved" }
  | { type: "replaceable"; move: SavedFolioCollabRoom[] };

/**
 * What a version written outside the document's rooms does to them. A room on
 * the current version blocks it while someone edits there or it holds text
 * that is in no version; a saved idle room moves on. A room already left
 * behind an earlier version cannot publish either way, so it blocks nothing.
 */
export const decideFolioCollabRoomsOnReplace = ({
  rooms,
  saved,
  currentVersionId,
}: DecideFolioCollabRoomsOnReplaceOptions): FolioCollabRoomsOnReplace => {
  const move: SavedFolioCollabRoom[] = [];
  for (const room of rooms) {
    const blocks = room.baseVersionId === currentVersionId;
    if (room.active) {
      if (blocks) {
        return { type: "editing" };
      }
      continue;
    }
    // A native record log stays bound to its source version.
    if (room.native) {
      continue;
    }
    // Nothing stored beyond the version the room was seeded from.
    if (room.yjsSnapshotUpdatedAt === null) {
      move.push(room);
      continue;
    }
    const unchanged = findUnchangedSavedRoom(saved, room);
    if (unchanged) {
      move.push(unchanged);
    } else if (blocks) {
      return { type: "unsaved" };
    }
  }
  return { type: "replaceable", move };
};

/**
 * What a version written now would do to the document's rooms, for a writer
 * whose earlier steps cannot be taken back or cost a download. The version
 * writer decides again under its locks.
 */
export const readFolioCollabRoomsOnReplace = async ({
  currentVersionId,
  ...scope
}: Omit<ReadSavedFolioCollabRoomOptions, "propertyId"> & {
  currentVersionId: SafeId<"entityVersion">;
}): Promise<Result<FolioCollabRoomsOnReplace, SafeDbError>> => {
  const saved = await readSavedFolioCollabRooms(scope);
  if (Result.isError(saved)) {
    return Result.err(saved.error);
  }
  const rooms = await onMatter(
    scope.safeDb,
    scope.workspaceId,
  )(async (tx) => await selectDocumentRooms(tx, scope));
  return rooms.map((current) =>
    decideFolioCollabRoomsOnReplace({
      rooms: current,
      saved: saved.value,
      currentVersionId,
    }),
  );
};

type MoveSavedFolioCollabRoomOptions = {
  tx: Transaction;
  room: SavedFolioCollabRoom;
  versionId: SafeId<"entityVersion">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  recordAuditEvent: AuditRecorder;
};

/**
 * Moves a saved room onto a version written outside it, inside that
 * version's transaction: the next editor seeds the room from that version,
 * under that version's file name, and its next publish follows it. A room
 * that stored state or published since it was read stays as it is; its
 * next publish is refused as base changed, with its checkpoint kept. So
 * does a room whose new version holds no Word file to seed from. Returns
 * whether the room moved.
 */
const moveSavedFolioCollabRoom = async ({
  tx,
  room,
  versionId,
  organizationId,
  workspaceId,
  recordAuditEvent,
}: MoveSavedFolioCollabRoomOptions): Promise<boolean> => {
  const seed = await readVersionDocxTarget({
    entityVersionId: versionId,
    propertyId: room.propertyId,
    tx,
    workspaceId,
  });
  if (seed === null) {
    return false;
  }
  const generation = room.generation + 1;
  const now = new Date();
  const changed = await transitionScopedCount({
    tx,
    spec: FOLIO_COLLAB_SEED_TRANSITIONS,
    where:
      and(
        eq(folioCollabRooms.id, room.id),
        eq(folioCollabRooms.workspaceId, workspaceId),
        eq(folioCollabRooms.generation, room.generation),
        eq(folioCollabRooms.authorityTerm, 0),
        eq(folioCollabRooms.baseVersionId, room.baseVersionId),
        eq(folioCollabRooms.docxCheckpointFileId, room.docxCheckpointFileId),
        eq(folioCollabRooms.yjsSnapshotFileId, room.yjsSnapshotFileId),
        eq(folioCollabRooms.yjsSnapshotRevision, room.yjsSnapshotRevision),
      ) ?? panic("A room move requires a room predicate"),
    options: {
      from: ["empty", "claimed", "seeded"],
      to: "empty",
      set: {
        generation,
        updatedAt: now,
        seedClaimedAt: null,
        seedClaimedBy: null,
        seededAt: null,
        baseVersionId: versionId,
        sourceVersionId: versionId,
        fileName: seed.fileName,
        docxCheckpointFileId: createSafeId<"userFile">(),
        docxCheckpointSha256Hex: null,
        docxCheckpointSnapshotSha256Hex: null,
        docxCheckpointSizeBytes: null,
        docxCheckpointScanWarnings: null,
        docxCheckpointUpdatedAt: null,
        ...retireFolioCollabSnapshot({
          snapshotFileId: createSafeId<"userFile">(),
          now,
          state: "saved",
        }),
      },
    },
    recordTransitionAuditEvent: async (auditTx) => {
      const retiredKeys = [
        ...(room.yjsSnapshotUpdatedAt === null
          ? []
          : [
              createFileKey({
                fileId: room.yjsSnapshotFileId,
                mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
                organizationId,
                workspaceId,
              }),
            ]),
        ...(room.docxCheckpointUpdatedAt === null
          ? []
          : [
              createFileKey({
                fileId: room.docxCheckpointFileId,
                mimeType: DOCX_MIME_TYPE,
                organizationId,
                workspaceId,
              }),
            ]),
      ];
      if (retiredKeys.length > 0) {
        await auditTx.insert(bufferObjectCleanupIntents).values(
          retiredKeys.map((objectKey) => ({
            id: createSafeId<"pendingUpload">(),
            nextAttemptAt: new Date(
              Temporal.Now.instant().epochMilliseconds +
                FOLIO_COLLAB_SNAPSHOT_CLEANUP_GRACE_MS,
            ),
            objectKey,
            organizationId,
            status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
            workspaceId,
          })),
        );
      }
      await recordAuditEvent(auditTx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.FOLIO_COLLAB_ROOM,
        resourceId: room.id,
        changes: {
          generation: { old: room.generation, new: generation },
          baseVersionId: { old: room.baseVersionId, new: versionId },
          fileName: { old: room.fileName, new: seed.fileName },
        },
        metadata: { kind: "base-replaced" },
      });
    },
  });
  return changed > 0;
};

/**
 * Moves the rooms `decideFolioCollabRoomsOnReplace` found saved and idle.
 * Called once the version's file has its final name (`keepDocumentName`),
 * which the rooms take over.
 */
export const moveSavedFolioCollabRooms = async ({
  rooms,
  ...move
}: Omit<MoveSavedFolioCollabRoomOptions, "room"> & {
  rooms: readonly SavedFolioCollabRoom[];
}): Promise<void> => {
  for (const room of rooms) {
    // db-await-in-loop: one room per file of the document, each a guarded transition with its own audit event
    await moveSavedFolioCollabRoom({ ...move, room });
  }
};

export const loadFolioCollabSnapshotBytes = async (
  value: FolioCollabSnapshotTarget,
  readObject = readS3ObjectIfPresent,
): Promise<FolioCollabSnapshotBytesLoadResult> => {
  const readPointer = async () => {
    const rooms = await value.scopedDb(async (tx) =>
      tx
        .select({
          baseVersionId: folioCollabRooms.baseVersionId,
          generation: folioCollabRooms.generation,
          savedVersionCreatedAt: entityVersions.createdAt,
          sourceVersionId: folioCollabRooms.sourceVersionId,
          docxCheckpointFileId: folioCollabRooms.docxCheckpointFileId,
          docxCheckpointUpdatedAt: folioCollabRooms.docxCheckpointUpdatedAt,
          savedSnapshotCut: folioCollabRooms.savedSnapshotCut,
          seededAt: folioCollabRooms.seededAt,
          yjsSnapshotFileId: folioCollabRooms.yjsSnapshotFileId,
          yjsSnapshotRevision: folioCollabRooms.yjsSnapshotRevision,
          yjsSnapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
        })
        .from(folioCollabRooms)
        .innerJoin(
          workspaces,
          and(
            eq(workspaces.id, folioCollabRooms.workspaceId),
            eq(workspaces.organizationId, value.organizationId),
            eq(workspaces.status, WORKSPACE_STATUS.active),
          ),
        )
        .innerJoin(
          entityVersions,
          and(
            eq(entityVersions.id, folioCollabRooms.baseVersionId),
            eq(entityVersions.workspaceId, folioCollabRooms.workspaceId),
          ),
        )
        .where(
          and(
            eq(folioCollabRooms.id, value.roomId),
            eq(folioCollabRooms.workspaceId, value.workspaceId),
          ),
        )
        .limit(1),
    );
    return rooms.at(0) ?? null;
  };

  const loadCurrentSnapshot = async (
    attempt: "initial" | "replacement",
  ): Promise<FolioCollabSnapshotBytesLoadResult> => {
    let room = await readPointer();
    if (!room) {
      return Result.ok(null);
    }
    if (!room.yjsSnapshotUpdatedAt) {
      return Result.ok({
        snapshot: {
          generation: room.generation,
          loadOutcome: FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME.loaded,
          snapshotBytes: null,
          snapshotRevision: room.yjsSnapshotRevision,
        },
        rawSnapshotSha256Hex: null,
      });
    }

    const readSnapshot = async (fileId: SafeId<"userFile">) =>
      await readObject(
        createFileKey({
          fileId,
          mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
          organizationId: value.organizationId,
          workspaceId: value.workspaceId,
        }),
        AbortSignal.timeout(10_000),
      );

    let buffer = await readSnapshot(room.yjsSnapshotFileId);
    if (buffer === null) {
      const previousFileId = room.yjsSnapshotFileId;
      room = await readPointer();
      if (!room) {
        return Result.ok(null);
      }
      if (!room.yjsSnapshotUpdatedAt) {
        return Result.ok({
          snapshot: {
            generation: room.generation,
            loadOutcome: FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME.loaded,
            snapshotBytes: null,
            snapshotRevision: room.yjsSnapshotRevision,
          },
          rawSnapshotSha256Hex: null,
        });
      }
      if (room.yjsSnapshotFileId === previousFileId) {
        return panic("Current collaboration snapshot object is missing");
      }
      buffer = await readSnapshot(room.yjsSnapshotFileId);
      if (buffer === null) {
        return panic("Replacement collaboration snapshot object is missing");
      }
    }

    const snapshotPointer = room;
    const snapshotBytes = new Uint8Array(buffer);
    const loadedResult = await loadPersistedFolioSnapshot({
      snapshotBytes,
      onRefused: async () =>
        await recoverRefusedFolioSnapshot({
          value,
          snapshotPointer,
          snapshotSha256Hex: hashSha256Hex(snapshotBytes),
        }),
    });

    if (Result.isError(loadedResult)) {
      return Result.err(
        new HandlerError({
          status: 500,
          message: "Collaborative snapshot could not be loaded.",
          cause: loadedResult.error,
        }),
      );
    }
    const loaded = loadedResult.value;
    switch (loaded.outcome) {
      case FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME.loaded:
        return Result.ok({
          snapshot: {
            generation: room.generation,
            loadOutcome: loaded.outcome,
            snapshotBytes: loaded.snapshotBytes,
            snapshotRevision: room.yjsSnapshotRevision,
          },
          rawSnapshotSha256Hex: hashSha256Hex(snapshotBytes),
        });
      case FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME.rematerializeFromDocx:
        return Result.ok({
          snapshot: {
            generation: loaded.generation,
            resetGeneration: loaded.resetGeneration,
            loadOutcome: loaded.outcome,
            snapshotBase64: null,
            snapshotRevision: 0,
          },
          rawSnapshotSha256Hex: null,
        });
      case "reload-current": {
        if (attempt === "initial") {
          return await loadCurrentSnapshot("replacement");
        }
        const error = new HandlerError({
          status: 503,
          code: "folio_collab_snapshot_recovery_conflict",
          retryable: true,
          message: "Collaborative snapshot changed during recovery.",
        });
        return Result.err(error);
      }
      default: {
        loaded satisfies never;
        return panic("Unhandled snapshot load outcome");
      }
    }
  };
  return await loadCurrentSnapshot("initial");
};

export const loadFolioCollabSnapshot = async (
  value: FolioCollabSnapshotTarget,
  readObject = readS3ObjectIfPresent,
): Promise<FolioCollabSnapshotLoadResult> => {
  const result = await loadFolioCollabSnapshotBytes(value, readObject);
  if (Result.isError(result)) {
    return result;
  }
  if (result.value === null) {
    return Result.ok(null);
  }
  const { snapshot, rawSnapshotSha256Hex } = result.value;
  if (snapshot.loadOutcome === FOLIO_COLLAB_SNAPSHOT_LOAD_OUTCOME.loaded) {
    return Result.ok({
      snapshot: {
        generation: snapshot.generation,
        loadOutcome: snapshot.loadOutcome,
        snapshotBase64: snapshot.snapshotBytes?.toBase64() ?? null,
        snapshotRevision: snapshot.snapshotRevision,
      },
      rawSnapshotSha256Hex,
    });
  }
  return Result.ok({ snapshot, rawSnapshotSha256Hex });
};

/** The DOCX a room's generation was seeded from, or why there is none. */
type FolioCollabSeedDocxRead =
  | { status: "read"; docx: Uint8Array }
  /** The room moved to another generation, or is gone. */
  | { status: "generationChanged" }
  /** The source version, or its file, is gone. */
  | { status: "unavailable" };

/**
 * The DOCX a room was seeded from, which its authority reads revision 0
 * from. Every generation of a room keeps its source version, and only a new
 * generation changes it, so the seed is read only while the room still holds
 * `generation`: a seed and a snapshot are then of the same generation.
 */
export const readFolioCollabSeedDocx = async (
  value: FolioCollabSnapshotTarget,
  generation: number,
  readObject = readS3ObjectIfPresent,
): Promise<FolioCollabSeedDocxRead> => {
  const source = await value.scopedDb(async (tx) => {
    const rooms = await tx
      .select({
        propertyId: folioCollabRooms.propertyId,
        sourceVersionId: folioCollabRooms.sourceVersionId,
      })
      .from(folioCollabRooms)
      .where(
        and(
          eq(folioCollabRooms.id, value.roomId),
          eq(folioCollabRooms.workspaceId, value.workspaceId),
          eq(folioCollabRooms.generation, generation),
        ),
      )
      .limit(1);
    const room = rooms.at(0);
    if (!room) {
      return { status: "generationChanged" } as const;
    }
    const key = await readFolioCollabSeedDocxKey({ room, tx, value });
    return key === null
      ? ({ status: "unavailable" } as const)
      : ({ status: "found", key } as const);
  });
  if (source.status !== "found") {
    return source;
  }
  const buffer = await readObject(source.key, AbortSignal.timeout(10_000));
  return buffer === null
    ? { status: "unavailable" }
    : { status: "read", docx: new Uint8Array(buffer) };
};

export const readFolioCollabSeedDocxKey = async ({
  room,
  tx,
  value,
}: {
  room: Pick<
    typeof folioCollabRooms.$inferSelect,
    "propertyId" | "sourceVersionId"
  >;
  tx: Transaction;
  value: FolioCollabSnapshotTarget;
}) => {
  const file = await readVersionDocxTarget({
    entityVersionId: room.sourceVersionId,
    propertyId: room.propertyId,
    tx,
    workspaceId: value.workspaceId,
  });
  return file === null
    ? null
    : createFileKey({
        fileId: file.id,
        mimeType: DOCX_MIME_TYPE,
        organizationId: value.organizationId,
        workspaceId: value.workspaceId,
      });
};

export type StoreFolioCollabSnapshotResult =
  | {
      status: "stored";
      snapshotRevision: number;
      storedAt: Date;
      sizeBytes: number;
    }
  | { status: "generation-conflict"; actualGeneration: number }
  | { status: "snapshot-revision-conflict"; actualSnapshotRevision: number }
  | { status: "room-missing" }
  | { status: "seed-owner-conflict" }
  | { status: "workspace-inactive" };

type SnapshotStoreDecisionInput = {
  actualGeneration: number;
  authority: FolioCollabSnapshotStoreAuthority;
  expectedGeneration: number;
  expectedSnapshotRevision: number;
  actualSnapshotRevision: number;
  seedClaimedBy: string | null;
  seedState: "claimed" | "empty" | "seeded";
};

export const decideFolioCollabSnapshotStore = ({
  actualGeneration,
  actualSnapshotRevision,
  authority,
  expectedGeneration,
  expectedSnapshotRevision,
  seedClaimedBy,
  seedState,
}: SnapshotStoreDecisionInput):
  | { status: "accepted" }
  | { status: "generation-conflict"; actualGeneration: number }
  | { status: "snapshot-revision-conflict"; actualSnapshotRevision: number }
  | { status: "seed-owner-conflict" } => {
  if (actualGeneration !== expectedGeneration) {
    return { status: "generation-conflict", actualGeneration };
  }
  if (actualSnapshotRevision !== expectedSnapshotRevision) {
    return { status: "snapshot-revision-conflict", actualSnapshotRevision };
  }
  if (seedState === "empty") {
    return { status: "seed-owner-conflict" };
  }
  if (
    seedState === "claimed" &&
    authority.type === "participant" &&
    seedClaimedBy !== authority.userId
  ) {
    return { status: "seed-owner-conflict" };
  }
  return { status: "accepted" };
};

class FolioCollabSnapshotStoreError extends TaggedError(
  "FolioCollabSnapshotStoreError",
)<{
  message: string;
  cause: unknown;
}> {}

const snapshotStoreFailure = (cause: unknown) =>
  new FolioCollabSnapshotStoreError({
    message: "Collaborative snapshot could not be stored.",
    cause,
  });

export const storeFolioCollabSnapshot = async ({
  authority,
  expectedGeneration,
  expectedSnapshotRevision,
  snapshotBytes,
  value,
}: {
  authority: FolioCollabSnapshotStoreAuthority;
  expectedGeneration: number;
  expectedSnapshotRevision: number;
  snapshotBytes: Uint8Array;
  value: FolioCollabSnapshotTarget;
}): Promise<
  Result<
    StoreFolioCollabSnapshotResult,
    FolioCollabSnapshotStoreError | OrganizationFileUsageError
  >
> => {
  const nextSnapshotFileId = createSafeId<"userFile">();
  const nextCleanupIntentId = createSafeId<"pendingUpload">();
  const nextKey = createFileKey({
    fileId: nextSnapshotFileId,
    mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
    organizationId: value.organizationId,
    workspaceId: value.workspaceId,
  });
  const reserved = await Result.tryPromise({
    try: async () =>
      await value.scopedDb(async (tx) => {
        await lockOrganizationObjectIntentsForWriter(tx, value.organizationId);
        await lockActiveWorkspaceForBufferIntent({
          tx,
          workspaceId: value.workspaceId,
          mode: "share",
        });
        // Reserve cleanup ownership before the object can exist. A process crash
        // after PUT therefore leaves a durable exact-key tombstone for recovery.
        await tx.insert(bufferObjectCleanupIntents).values({
          id: nextCleanupIntentId,
          nextAttemptAt: new Date(
            Temporal.Now.instant().epochMilliseconds +
              OBJECT_WRITE_RECOVERY_DELAY_MS,
          ),
          objectKey: nextKey,
          organizationId: value.organizationId,
          status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
          workspaceId: value.workspaceId,
        });
      }),
    catch: snapshotStoreFailure,
  });
  if (Result.isError(reserved)) {
    return Result.err(reserved.error);
  }
  // Keeps the object when the room already points to it.
  const discardNewObject = async (
    writeCertainty: S3ObjectWriteCertainty,
  ): Promise<void> => {
    const cleanup = await cleanupObjectAfterWriter({
      deleteObject: async () => {
        const deleted = Result.flatten(
          await Result.tryPromise({
            try: async () =>
              await deleteOrganizationFileWithSignal(
                nextKey,
                AbortSignal.timeout(FOLIO_COLLAB_S3_DELETE_TIMEOUT_MS),
              ),
            catch: (cause) => cause,
          }),
        );
        if (Result.isError(deleted)) {
          captureError(
            deleted.error,
            handlerErrorContext("lib.discardNewObject.cleanup_error", {
              roomId: value.roomId,
              storageKey: nextKey,
            }),
          );
        }
        return Result.isOk(deleted);
      },
      intentId: nextCleanupIntentId,
      safeDb: safeDbFromScoped(value.scopedDb),
      writeState: writeCertainty,
    });
    if (Result.isError(cleanup)) {
      captureError(
        cleanup.error,
        handlerErrorContext("lib.discardNewObject", {
          roomId: value.roomId,
          storageKey: nextKey,
        }),
      );
    }
  };
  const written = Result.flatten(
    await Result.tryPromise({
      try: async () => {
        if (!isDeploymentFeatureEnabled("FEATURE_FILE_USAGE_LIMITS")) {
          return Result.ok(
            await writeS3ObjectWithRetry(
              {
                contentType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
                data: snapshotBytes,
                key: nextKey,
              },
              { type: "cleanup-intent", intent: nextCleanupIntentId },
            ),
          );
        }
        return await writeOrganizationFile({
          organizationId: value.organizationId,
          objectKey: nextKey,
          sizeBytes: snapshotBytes.byteLength,
          content: snapshotBytes,
          write: async ({ content, objectKey }) =>
            await writeS3ObjectWithRetry(
              {
                contentType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
                data: content,
                key: objectKey,
              },
              { type: "cleanup-intent", intent: nextCleanupIntentId },
            ),
        });
      },
      catch: snapshotStoreFailure,
    }),
  );
  if (Result.isError(written)) {
    await discardNewObject(S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN);
    return Result.err(written.error);
  }
  const writeCertainty = written.value;

  const storedAt = new Date();
  const transactionResult = await Result.tryPromise({
    try: async () =>
      await value.scopedDb(async (tx) => {
        const { rows: workspaceRows } = await withAggregateRowQuery({
          aggregate: "workspace",
          id: { id: value.workspaceId, organizationId: value.organizationId },
          mode: "update",
          tx,
          select: (lockTx) =>
            lockTx
              .select({
                id: workspaces.id,
                organizationId: workspaces.organizationId,
                status: workspaces.status,
              })
              .from(workspaces),
        });
        if (!workspaceAcceptsWrites(workspaceRows.at(0)?.status)) {
          return { status: "workspace-inactive" } as const;
        }

        const { rows: rooms } = await withAggregateRowQuery({
          aggregate: "folioCollabRoom",
          id: { id: value.roomId, workspaceId: value.workspaceId },
          mode: "update",
          tx,
          select: (lockTx) =>
            lockTx
              .select({
                id: folioCollabRooms.id,
                workspaceId: folioCollabRooms.workspaceId,
                generation: folioCollabRooms.generation,
                baseVersionId: folioCollabRooms.baseVersionId,
                seedClaimedBy: folioCollabRooms.seedClaimedBy,
                savedSnapshotCut: folioCollabRooms.savedSnapshotCut,
                seedState: folioCollabRooms.seedState,
                yjsSnapshotFileId: folioCollabRooms.yjsSnapshotFileId,
                yjsSnapshotRevision: folioCollabRooms.yjsSnapshotRevision,
                yjsSnapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
              })
              .from(folioCollabRooms),
        });

        const room = rooms.at(0);
        if (!room) {
          return { status: "room-missing" } as const;
        }
        const decision = decideFolioCollabSnapshotStore({
          actualGeneration: room.generation,
          actualSnapshotRevision: room.yjsSnapshotRevision,
          authority,
          expectedGeneration,
          expectedSnapshotRevision,
          seedClaimedBy: room.seedClaimedBy,
          seedState: room.seedState,
        });
        if (decision.status !== "accepted") {
          return decision;
        }
        await lockObjectCleanupIntentsForWriter(tx, [nextCleanupIntentId]);

        let seedTransition: Pick<
          typeof folioCollabRooms.$inferInsert,
          "seedState" | "seededAt"
        >;
        if (room.seedState !== "claimed") {
          seedTransition = { seedState: "seeded" };
        } else if (room.savedSnapshotCut?.versionId === room.baseVersionId) {
          seedTransition = { seedState: "seeded", seededAt: storedAt };
        } else {
          seedTransition = { seedState: "claimed", seededAt: null };
        }
        const updated = await tx
          .update(folioCollabRooms)
          .set({
            lastActivityAt: storedAt,
            snapshotRecoveredAt: null,
            yjsSnapshotFileId: nextSnapshotFileId,
            yjsSnapshotRevision: room.yjsSnapshotRevision + 1,
            yjsSnapshotSizeBytes: snapshotBytes.byteLength,
            yjsSnapshotUpdatedAt: storedAt,
            ...seedTransition,
          })
          .where(
            and(
              eq(folioCollabRooms.id, value.roomId),
              eq(folioCollabRooms.workspaceId, value.workspaceId),
              eq(folioCollabRooms.generation, expectedGeneration),
              eq(
                folioCollabRooms.yjsSnapshotRevision,
                expectedSnapshotRevision,
              ),
            ),
          )
          .returning({
            snapshotRevision: folioCollabRooms.yjsSnapshotRevision,
          });

        const updatedRoom = updated.at(0);
        if (!updatedRoom) {
          if (room.generation !== expectedGeneration) {
            return {
              status: "generation-conflict",
              actualGeneration: room.generation,
            } satisfies StoreFolioCollabSnapshotResult;
          }
          return {
            status: "snapshot-revision-conflict",
            actualSnapshotRevision: room.yjsSnapshotRevision,
          } satisfies StoreFolioCollabSnapshotResult;
        }

        if (room.yjsSnapshotUpdatedAt !== null) {
          const previousKey = createFileKey({
            fileId: room.yjsSnapshotFileId,
            mimeType: FOLIO_COLLAB_YJS_UPDATE_MIME_TYPE,
            organizationId: value.organizationId,
            workspaceId: value.workspaceId,
          });
          // audit: skip; this is bounded storage-cleanup bookkeeping for an
          // immutable snapshot superseded by the room update in this transaction.
          await tx.insert(bufferObjectCleanupIntents).values({
            id: createSafeId<"pendingUpload">(),
            nextAttemptAt: new Date(
              storedAt.getTime() + FOLIO_COLLAB_SNAPSHOT_CLEANUP_GRACE_MS,
            ),
            objectKey: previousKey,
            organizationId: value.organizationId,
            status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
            workspaceId: value.workspaceId,
          });
        }

        // The room pointer now owns this immutable object. Retire the crash
        // recovery tombstone in the same transaction that published it.
        await retirePublishedObjectCleanupIntentsInTransaction({
          intentIds: [nextCleanupIntentId],
          tx,
        });

        return {
          snapshotRevision: updatedRoom.snapshotRevision,
          status: "stored",
        } as const;
      }),
    catch: snapshotStoreFailure,
  });

  if (Result.isError(transactionResult)) {
    await discardNewObject(writeCertainty);
    return Result.err(transactionResult.error);
  }

  const result = transactionResult.value;

  if (result.status !== "stored") {
    await discardNewObject(writeCertainty);
    return Result.ok(result);
  }

  return Result.ok({
    status: "stored",
    snapshotRevision: result.snapshotRevision,
    storedAt,
    sizeBytes: snapshotBytes.byteLength,
  });
};

type AcknowledgeFolioCollabSeedOptions = {
  snapshotSha256Hex: string;
  value: AuthorizedFolioCollabRoom;
};

/** Records only the immutable pre-edit seed cut captured by the seed claimant. */
export const acknowledgeFolioCollabSeed = async ({
  snapshotSha256Hex,
  value,
}: AcknowledgeFolioCollabSeedOptions) => {
  if (!value.canEdit) {
    return Result.ok({ status: "access-revoked" } as const);
  }
  return await abortableTx(safeDbFromScoped(value.scopedDb), async (tx) => {
    await withAggregateLock({
      aggregate: "workspace",
      id: { id: value.workspaceId, organizationId: value.organizationId },
      mode: "update",
      tx,
    });
    const { rows: rooms } = await withAggregateRowQuery({
      aggregate: "folioCollabRoom",
      id: { id: value.roomId, workspaceId: value.workspaceId },
      mode: "update",
      tx,
      lockConfig: { of: folioCollabRooms },
      select: (lockTx) =>
        lockTx
          .select({
            id: folioCollabRooms.id,
            workspaceId: folioCollabRooms.workspaceId,
            generation: folioCollabRooms.generation,
            baseVersionId: folioCollabRooms.baseVersionId,
            savedSnapshotCut: folioCollabRooms.savedSnapshotCut,
            seedClaimedBy: folioCollabRooms.seedClaimedBy,
            seedState: folioCollabRooms.seedState,
            snapshotUpdatedAt: folioCollabRooms.yjsSnapshotUpdatedAt,
            workspaceStatus: workspaces.status,
          })
          .from(folioCollabRooms)
          .innerJoin(
            workspaces,
            eq(workspaces.id, folioCollabRooms.workspaceId),
          ),
    });
    const room = rooms.at(0);
    if (!room || !workspaceAcceptsWrites(room.workspaceStatus)) {
      return { status: "access-revoked" } as const;
    }
    if (
      room.generation !== value.generation ||
      room.seedState === "empty" ||
      room.seedClaimedBy !== value.userId
    ) {
      return { status: "seed-changed" } as const;
    }
    if (room.savedSnapshotCut !== null) {
      return room.savedSnapshotCut.versionId === room.baseVersionId &&
        room.savedSnapshotCut.sha256Hex === snapshotSha256Hex
        ? ({ status: "acknowledged" } as const)
        : ({ status: "seed-changed" } as const);
    }
    if (room.seedState !== "claimed") {
      return { status: "seed-changed" } as const;
    }
    const recordAuditEvent = createBackgroundAuditRecorder({
      organizationId: value.organizationId,
      workspaceId: value.workspaceId,
      userId: value.userId,
      execution: {
        performer: { type: "user", id: value.userId },
        trigger: { type: "direct" },
      },
    });
    const savedSnapshotCut = {
      versionId: room.baseVersionId,
      sha256Hex: snapshotSha256Hex,
    };
    const where =
      and(
        eq(folioCollabRooms.id, value.roomId),
        eq(folioCollabRooms.workspaceId, value.workspaceId),
        eq(folioCollabRooms.generation, value.generation),
      ) ?? panic("Seed receipt requires a room predicate");
    const receiptAuditEvent = {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.FOLIO_COLLAB_ROOM,
      resourceId: value.roomId,
      changes: {
        savedSnapshotCut: { old: null, new: savedSnapshotCut },
      },
    };
    if (room.snapshotUpdatedAt === null) {
      await tx.update(folioCollabRooms).set({ savedSnapshotCut }).where(where);
      await recordAuditEvent(tx, receiptAuditEvent);
    } else {
      await transitionScopedCount({
        tx,
        spec: FOLIO_COLLAB_SEED_TRANSITIONS,
        where,
        options: {
          from: ["claimed"],
          to: "seeded",
          set: { savedSnapshotCut, seededAt: new Date() },
        },
        recordTransitionAuditEvent: async (auditTx) => {
          await recordAuditEvent(auditTx, receiptAuditEvent);
        },
      });
    }
    return { status: "acknowledged" } as const;
  });
};
