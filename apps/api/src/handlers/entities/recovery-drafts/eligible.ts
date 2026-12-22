import { panic } from "better-result";
import { and, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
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
  sessionId?: SafeId<"desktopEditSession">;
};

// The grant and the list must agree even after a version is withdrawn or
// a file property is removed. The delivery grant locks the current file first.
export const eligibleDrafts = async (
  tx: Transaction,
  { workspaceId, entityId, sessionId, userId, organizationId }: DraftScope,
  grantFieldId?: SafeId<"field">,
) => {
  const access = await holdMemberAccessOnTx(tx, {
    organizationId,
    userId,
    workspaceIds: [workspaceId],
  });
  if (access.type !== "held" || !access.workspaceIds.includes(workspaceId)) {
    return [];
  }
  if (
    grantFieldId !== undefined &&
    !(await lockLiveVersionField(tx, grantFieldId, workspaceId))
  ) {
    return [];
  }
  const base = alias(entityVersions, "draft_base");
  const rows = await tx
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
        sessionId === undefined ? undefined : eq(drafts.id, sessionId),
        eq(drafts.status, "revoked"),
        isNull(drafts.finalizedVersionId),
        isNotNull(drafts.checkpointUpdatedAt),
        isNotNull(drafts.checkpointSha256Hex),
        isNotNull(drafts.checkpointSizeBytes),
        grantFieldId === undefined ? undefined : eq(fields.id, grantFieldId),
        sql`${drafts.closedAt} > statement_timestamp() - (${UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS} * interval '1 millisecond')`,
      ),
    )
    .orderBy(desc(drafts.closedAt), desc(drafts.id))
    .limit(sessionId === undefined ? 50 : 1);
  return rows.map(({ checkpointedAt, closedAt, hash, sizeBytes, ...row }) => {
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
  });
};
