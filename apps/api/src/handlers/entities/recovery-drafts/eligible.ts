import { panic } from "better-result";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import {
  desktopEditSessions as drafts,
  entities,
  entityVersions,
  fields,
  workspaces,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { lockLiveVersionField } from "@/api/lib/files/live-version-field";
import {
  type AuthorizedMemberRole,
  hasManagementPermission,
} from "@/api/lib/permission-authorization";
import { UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";

export const canRecoverDrafts = (role: AuthorizedMemberRole) =>
  hasManagementPermission(role, {
    workspace: ["read"],
    organizationSettings: ["update"],
  });

type DraftScope = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
};

const canReadDrafts = async (
  tx: Transaction,
  { workspaceId, userId, organizationId }: DraftScope,
) => {
  const access = await holdMemberAccessOnTx(tx, {
    organizationId,
    userId,
    workspaceIds: [workspaceId],
  });
  return access.type === "held" && access.workspaceIds.includes(workspaceId);
};

// The grant and the list must agree even after a version is withdrawn or
// a file property is removed. The delivery grant locks the current file first.
const selectEligibleDrafts = (
  tx: Transaction,
  { workspaceId, entityId, userId, organizationId }: DraftScope,
  narrowedTo?: SQL,
) => {
  const base = alias(entityVersions, "draft_base");
  return tx
    .select({
      id: drafts.id,
      fieldId: fields.id,
      fileName: drafts.fileName,
      fileType: drafts.fileType,
      fileId: drafts.checkpointFileId,
      hash: drafts.checkpointSha256Hex,
      sizeBytes: drafts.checkpointSizeBytes,
      checkpointedAt: drafts.checkpointUpdatedAt,
      closedAt: drafts.closedAt,
    })
    .from(drafts)
    .innerJoin(
      workspaces,
      and(
        eq(workspaces.id, drafts.workspaceId),
        eq(workspaces.organizationId, organizationId),
      ),
    )
    .innerJoin(
      member,
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, userId),
        inArray(member.role, [...ORGANIZATION_MANAGEMENT_ROLES]),
      ),
    )
    .innerJoin(
      entities,
      and(
        eq(entities.id, drafts.entityId),
        eq(entities.workspaceId, workspaceId),
      ),
    )
    .innerJoin(
      base,
      and(
        eq(base.id, drafts.baseVersionId),
        eq(base.entityId, entities.id),
        eq(base.workspaceId, workspaceId),
        isNull(base.deletedAt),
      ),
    )
    .innerJoin(
      entityVersions,
      and(
        eq(entityVersions.id, entities.currentVersionId),
        eq(entityVersions.entityId, entities.id),
        eq(entityVersions.workspaceId, workspaceId),
        isNull(entityVersions.deletedAt),
      ),
    )
    .innerJoin(
      fields,
      and(
        eq(fields.entityVersionId, entityVersions.id),
        eq(fields.workspaceId, workspaceId),
        eq(fields.propertyId, drafts.propertyId),
        sql`${fields.content}->>'type' = 'file'`,
      ),
    )
    .where(
      and(
        eq(drafts.workspaceId, workspaceId),
        eq(drafts.entityId, entityId),
        eq(drafts.status, "revoked"),
        isNull(drafts.finalizedVersionId),
        isNotNull(drafts.checkpointUpdatedAt),
        isNotNull(drafts.checkpointSha256Hex),
        isNotNull(drafts.checkpointSizeBytes),
        narrowedTo,
        sql`${drafts.closedAt} > statement_timestamp() - (${UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS} * interval '1 millisecond')`,
      ),
    );
};

type DraftRow = Awaited<ReturnType<typeof selectEligibleDrafts>>[number];

const presentDraft = ({
  checkpointedAt,
  closedAt,
  hash,
  sizeBytes,
  ...row
}: DraftRow) => {
  if (!checkpointedAt || !closedAt || !hash || sizeBytes === null) {
    return panic("Incomplete recovery draft");
  }
  return {
    ...row,
    hash,
    sizeBytes,
    checkpointedAt: checkpointedAt.toISOString(),
    expiresAt: new Date(
      closedAt.getTime() + UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS,
    ).toISOString(),
  };
};

/** The most recent drafts the list shows. */
const LISTED_DRAFTS_MAX = 50;

export const listEligibleDrafts = async (
  tx: Transaction,
  scope: DraftScope,
) => {
  if (!(await canReadDrafts(tx, scope))) {
    return [];
  }
  const rows = await selectEligibleDrafts(tx, scope)
    .orderBy(desc(drafts.closedAt), desc(drafts.id))
    .limit(LISTED_DRAFTS_MAX);
  return rows.map(presentDraft);
};

type EligibleDraftOptions = DraftScope & {
  sessionId: SafeId<"desktopEditSession">;
  /** The current file a delivery is granted against, which it locks. */
  grantFieldId?: SafeId<"field">;
};

export const readEligibleDraft = async (
  tx: Transaction,
  { sessionId, grantFieldId, ...scope }: EligibleDraftOptions,
) => {
  if (!(await canReadDrafts(tx, scope))) {
    return undefined;
  }
  if (
    grantFieldId !== undefined &&
    !(await lockLiveVersionField(tx, grantFieldId, scope.workspaceId))
  ) {
    return undefined;
  }
  const rows = await selectEligibleDrafts(
    tx,
    scope,
    and(
      eq(drafts.id, sessionId),
      grantFieldId === undefined ? undefined : eq(fields.id, grantFieldId),
    ),
  ).limit(1);
  return rows.map(presentDraft).at(0);
};
