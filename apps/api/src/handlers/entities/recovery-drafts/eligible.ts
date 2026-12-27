import { panic } from "better-result";
import { and, desc, eq, inArray, or } from "drizzle-orm";

import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import { member } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import {
  desktopEditSessions as drafts,
  entityVersions,
  workspaces,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import {
  recoveryDraftExpiresAt,
  retainedRecoveryDraft,
} from "@/api/lib/entities/retained-drafts";
import {
  type AuthorizedMemberRole,
  hasManagementPermission,
} from "@/api/lib/permission-authorization";

/** Whether the role recovers the drafts of others, not only its own. */
export const canRecoverDrafts = (role: AuthorizedMemberRole) =>
  hasManagementPermission(role, {
    workspace: ["read"],
    organizationSettings: ["update"],
  });

type DraftScope = {
  workspaceId: SafeId<"workspace">;
  /** One document's drafts; without it the matter's, deleted documents too. */
  entityId?: SafeId<"entity">;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  sessionId?: SafeId<"desktopEditSession">;
};

/**
 * The kept drafts this person may recover now: their own, and as an
 * administrator everybody's. Both need access to the matter at this moment,
 * held until the transaction ends, so the grant and the list agree.
 */
export const eligibleDrafts = async (
  tx: Transaction,
  { workspaceId, entityId, sessionId, userId, organizationId }: DraftScope,
) => {
  const access = await holdMemberAccessOnTx(tx, {
    organizationId,
    userId,
    workspaceIds: [workspaceId],
  });
  if (access.type !== "held" || !access.workspaceIds.includes(workspaceId)) {
    return [];
  }
  const rows = await tx
    .select({
      id: drafts.id,
      fileName: drafts.fileName,
      fileType: drafts.fileType,
      fileId: drafts.checkpointFileId,
      hash: drafts.checkpointSha256Hex,
      sizeBytes: drafts.checkpointSizeBytes,
      checkpointedAt: drafts.checkpointUpdatedAt,
      closedAt: drafts.closedAt,
      /** Null once the document is deleted. */
      startedFromVersion: entityVersions.versionNumber,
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
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    )
    .leftJoin(
      entityVersions,
      and(
        eq(entityVersions.id, drafts.baseVersionId),
        eq(entityVersions.workspaceId, workspaceId),
      ),
    )
    .where(
      and(
        eq(drafts.workspaceId, workspaceId),
        entityId === undefined ? undefined : eq(drafts.entityId, entityId),
        sessionId === undefined ? undefined : eq(drafts.id, sessionId),
        or(
          eq(drafts.createdBy, userId),
          inArray(member.role, [...ORGANIZATION_MANAGEMENT_ROLES]),
        ),
        retainedRecoveryDraft(),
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
      expiresAt: recoveryDraftExpiresAt(closedAt).toISOString(),
    };
  });
};

type EligibleDraft = Awaited<ReturnType<typeof eligibleDrafts>>[number];

/** What a list tells of a draft; where its file is stored stays inside. */
export const recoveryDraftView = ({
  id,
  fileName,
  checkpointedAt,
  sizeBytes,
  expiresAt,
  startedFromVersion,
}: EligibleDraft) => ({
  id,
  fileName,
  checkpointedAt,
  sizeBytes,
  expiresAt,
  startedFromVersion,
});
