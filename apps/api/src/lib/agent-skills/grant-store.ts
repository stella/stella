import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { abortTransaction } from "@/api/db/safe-db";
import {
  agentSkillGrants as grants,
  agentSkills,
  organizationGroups,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import {
  type AuthorizedMemberRole,
  hasManagementPermission,
} from "@/api/lib/permission-authorization";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

import { skillTier, visibleSkillTier } from "./skill-tier";

type Caller = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
};
type Grant = Pick<
  typeof grants.$inferSelect,
  "skillId" | "granteeType" | "granteeGroupId" | "granteeUserId" | "tier"
>;
type Target = Omit<Grant, "tier">;
const missing = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Skill or recipient not found",
  });
const forbidden = () =>
  new HandlerError({
    status: 403,
    message: "Skill administration permission required",
  });
const manager = ({ memberRole }: Caller) =>
  hasManagementPermission(memberRole, { agentSkill: ["update", "delete"] });

const skillAdmin = async (
  tx: Transaction,
  caller: Caller,
  id: SafeId<"agentSkill">,
) => {
  const [skill] = await tx
    .select({
      scope: agentSkills.scope,
      userId: agentSkills.userId,
      boundClientId: agentSkills.boundClientId,
      boundWorkspaceId: agentSkills.boundWorkspaceId,
      databaseTier: visibleSkillTier,
    })
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.organizationId, caller.organizationId),
        eq(agentSkills.id, id),
        eq(agentSkills.scope, "team"),
      ),
    )
    .limit(1);
  if (!skill) {
    abortTransaction(missing());
  }
  return skillTier({ ...caller, skill }) === "admin";
};

const requireGroup = async (
  tx: Transaction,
  caller: Caller,
  id: SafeId<"organizationGroup">,
) => {
  const [group] = await tx
    .select({ id: organizationGroups.id })
    .from(organizationGroups)
    .where(
      and(
        eq(organizationGroups.organizationId, caller.organizationId),
        eq(organizationGroups.id, id),
      ),
    )
    .limit(1);
  if (!group) {
    abortTransaction(missing());
  }
};

export const listSkillAccess = async (
  tx: Transaction,
  caller: Caller,
  {
    skillId,
    groupId,
    cursor,
  }: {
    cursor?: string | undefined;
    skillId?: SafeId<"agentSkill"> | undefined;
    groupId?: SafeId<"organizationGroup"> | undefined;
  },
) => {
  const org = eq(grants.organizationId, caller.organizationId);
  let canAdmin;
  let filter;
  if (skillId !== undefined) {
    canAdmin = await skillAdmin(tx, caller, skillId);
    filter = or(eq(grants.skillId, skillId), isNull(grants.skillId));
  } else {
    if (!manager(caller)) {
      abortTransaction(forbidden());
    }
    if (groupId === undefined) {
      abortTransaction(missing());
    }
    await requireGroup(tx, caller, groupId);
    canAdmin = true;
    const visible = tx
      .select({ id: agentSkills.id })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, caller.organizationId),
          eq(agentSkills.scope, "team"),
        ),
      );
    // sql-perf-allow: index agent_skill_grants_org_group_idx narrows to the chosen group before the visibility check
    filter = and(
      eq(grants.granteeGroupId, groupId),
      or(isNull(grants.skillId), inArray(grants.skillId, visible)),
    );
  }
  const limit = normalizeTenantPageLimit(200);
  const parts = cursor === undefined ? null : decodePaginationCursor(cursor);
  const after = parts?.at(0);
  if (
    cursor !== undefined &&
    (parts?.length !== 1 ||
      typeof after !== "string" ||
      !after ||
      after.includes("\0"))
  ) {
    abortTransaction(
      new HandlerError({
        status: 400,
        code: "invalid_cursor",
        message: "Restart the grant list without a cursor.",
      }),
    );
  }
  // The target tuple is unique even for inherited grants with a null skill id.
  const key = sql<string>`json_build_array(${grants.skillId},${grants.granteeType},${grants.granteeGroupId},${grants.granteeUserId})::text COLLATE "C"`;
  const rows = await tx
    .select({
      key,
      granteeName: sql<string | null>`case ${grants.granteeType}
        when 'group' then ${organizationGroups.name}
        when 'user' then ${user.name}
        else ${organization.name} end`,
      skillName: agentSkills.name,
      skillId: grants.skillId,
      granteeType: grants.granteeType,
      granteeGroupId: grants.granteeGroupId,
      granteeUserId: grants.granteeUserId,
      tier: grants.tier,
    })
    .from(grants)
    .innerJoin(organization, eq(organization.id, grants.organizationId))
    .leftJoin(
      organizationGroups,
      and(
        eq(organizationGroups.id, grants.granteeGroupId),
        eq(organizationGroups.organizationId, grants.organizationId),
      ),
    )
    .leftJoin(
      member,
      and(
        eq(member.organizationId, grants.organizationId),
        eq(member.userId, grants.granteeUserId),
      ),
    )
    .leftJoin(user, eq(user.id, member.userId))
    .leftJoin(
      agentSkills,
      and(
        eq(agentSkills.organizationId, grants.organizationId),
        eq(agentSkills.id, grants.skillId),
      ),
    )
    .where(
      and(
        org,
        filter,
        typeof after === "string" ? sql`${key} > ${after}` : undefined,
      ),
    )
    .orderBy(key)
    .limit(limit + 1);
  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (row) => encodePaginationCursor([row.key]),
  });
  return {
    canAdmin,
    grants: page.items.map(({ key: _key, ...row }) => row),
    nextCursor: page.nextCursor,
  };
};

const authorize = async (tx: Transaction, caller: Caller, target: Target) => {
  const allowed =
    target.skillId === null
      ? manager(caller)
      : await skillAdmin(tx, caller, target.skillId);
  if (!allowed) {
    abortTransaction(forbidden());
  }
  if (target.granteeGroupId !== null) {
    await requireGroup(tx, caller, target.granteeGroupId);
  }
  if (target.granteeUserId !== null) {
    const [recipient] = await tx
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, caller.organizationId),
          eq(member.userId, target.granteeUserId),
        ),
      )
      .limit(1);
    if (!recipient) {
      abortTransaction(missing());
    }
  }
};

type GrantWriter = Caller & { recordAuditEvent: AuditRecorder };

const skillAccessAudit = (
  organizationId: SafeId<"organization">,
  grant: Target | Grant,
): AuditEvent => ({
  action: AUDIT_ACTION.UPDATE,
  resourceType:
    grant.skillId === null
      ? AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS
      : AUDIT_RESOURCE_TYPE.AGENT_SKILL,
  resourceId: grant.skillId ?? organizationId,
  metadata: {
    field: "skillAccess",
    change: "tier" in grant ? "set" : "remove",
    granteeType: grant.granteeType,
    granteeGroupId: grant.granteeGroupId,
    granteeUserId: grant.granteeUserId,
    ...("tier" in grant ? { tier: grant.tier } : {}),
  },
});

export const setSkillAccess = async (
  tx: Transaction,
  caller: GrantWriter,
  grant: Grant,
) => {
  await authorize(tx, caller, grant);
  await tx
    .insert(grants)
    .values({
      ...grant,
      organizationId: caller.organizationId,
      createdBy: caller.userId,
    })
    .onConflictDoUpdate({
      target: [
        grants.organizationId,
        grants.skillId,
        grants.granteeType,
        grants.granteeGroupId,
        grants.granteeUserId,
      ],
      set: { tier: grant.tier },
    });
  await caller.recordAuditEvent(
    tx,
    skillAccessAudit(caller.organizationId, grant),
  );
  return { success: true };
};
export const removeSkillAccess = async (
  tx: Transaction,
  caller: GrantWriter,
  target: Target,
) => {
  await authorize(tx, caller, target);
  const [removed] = await tx
    .delete(grants)
    .where(
      and(
        eq(grants.organizationId, caller.organizationId),
        eq(grants.granteeType, target.granteeType),
        target.skillId === null
          ? isNull(grants.skillId)
          : eq(grants.skillId, target.skillId),
        target.granteeGroupId === null
          ? isNull(grants.granteeGroupId)
          : eq(grants.granteeGroupId, target.granteeGroupId),
        target.granteeUserId === null
          ? isNull(grants.granteeUserId)
          : eq(grants.granteeUserId, target.granteeUserId),
      ),
    )
    .returning({ skillId: grants.skillId });
  if (removed) {
    await caller.recordAuditEvent(
      tx,
      skillAccessAudit(caller.organizationId, target),
    );
  }
  return { success: true };
};
