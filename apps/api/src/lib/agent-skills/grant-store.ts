import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { abortTransaction } from "@/api/db/safe-db";
import {
  agentSkillGrants as grants,
  agentSkills,
  organizationGroups,
  type SkillReviewPolicy,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
  type AuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  withAggregateLock,
  withAggregateRowQuery,
} from "@/api/lib/db/aggregate-lock";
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

const skillAccess = async (
  tx: Transaction,
  caller: Caller,
  id: SafeId<"agentSkill">,
) => {
  const [skill] = await tx
    .select({
      scope: agentSkills.scope,
      reviewPolicy: agentSkills.reviewPolicy,
      updatedAt: agentSkills.updatedAt,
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
  return {
    canAdmin: skillTier({ ...caller, skill }) === "admin",
    reviewPolicy: skill.reviewPolicy,
    updatedAt: skill.updatedAt,
  };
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
  let reviewPolicy: SkillReviewPolicy | null = null;
  let filter;
  if (skillId !== undefined) {
    ({ canAdmin, reviewPolicy } = await skillAccess(tx, caller, skillId));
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
    reviewPolicy,
    grants: page.items.map(({ key: _key, ...row }) => row),
    nextCursor: page.nextCursor,
  };
};

const authorize = async (tx: Transaction, caller: Caller, target: Target) => {
  const allowed =
    target.skillId === null
      ? manager(caller)
      : (await skillAccess(tx, caller, target.skillId)).canAdmin;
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

export const lockSkillAccess = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
) => {
  await withAggregateLock({
    aggregate: "skillReviewPolicyCapacity",
    id: { organizationId },
    tx,
  });
};

type PolicyChange = {
  skillId: SafeId<"agentSkill">;
  reviewPolicy: SkillReviewPolicy;
};

// Check before the mutation so a self-removing admin is still authorized.
// The organization lock covers this check, the write and the audit record.
const requireReviewAdmins = async (
  tx: Transaction,
  change: "enable" | "grant" | "group",
  { skillId, granteeGroupId, granteeUserId }: Omit<Target, "granteeType">,
) => {
  const [result] = await tx.select({ allowed: sql<boolean>`decision.allowed` })
    .from(sql`public.skill_review_change_allowed(
      ${change}, ${skillId}::uuid, ${granteeGroupId}::uuid, ${granteeUserId}
    ) AS decision(allowed)`);
  if (!result?.allowed) {
    abortTransaction(
      new HandlerError({
        status: 409,
        code:
          change === "enable"
            ? "skill_review_needs_admins"
            : "skill_review_keep_admins",
        message:
          change === "enable"
            ? "In Access, add another administrator directly or through a group before enabling second administrator approval."
            : "Add another skill admin or switch to direct review before removing this access.",
      }),
    );
  }
};

export const guardSkillGroupRemoval = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  groupId: SafeId<"organizationGroup">,
  userId: Target["granteeUserId"],
) => {
  await lockSkillAccess(tx, organizationId);
  await requireReviewAdmins(tx, "group", {
    skillId: null,
    granteeGroupId: groupId,
    granteeUserId: userId,
  });
};

const setReviewPolicy = async (
  tx: Transaction,
  caller: GrantWriter,
  { skillId, reviewPolicy }: PolicyChange,
) => {
  const lock = await withAggregateRowQuery({
    aggregate: "agentSkill",
    id: { id: skillId, organizationId: caller.organizationId },
    tx,
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          id: agentSkills.id,
          organizationId: agentSkills.organizationId,
          scope: agentSkills.scope,
          reviewPolicy: agentSkills.reviewPolicy,
          updatedAt: agentSkills.updatedAt,
          userId: agentSkills.userId,
          boundClientId: agentSkills.boundClientId,
          boundWorkspaceId: agentSkills.boundWorkspaceId,
          databaseTier: visibleSkillTier,
        })
        .from(agentSkills),
  });
  const current = lock.rows.at(0);
  if (!current || current.scope !== "team") {
    abortTransaction(missing());
  }
  if (skillTier({ ...caller, skill: current }) !== "admin") {
    abortTransaction(forbidden());
  }
  if (current.reviewPolicy === reviewPolicy) {
    return {
      success: true,
      previousUpdatedAt: current.updatedAt,
      updatedAt: current.updatedAt,
    };
  }
  if (reviewPolicy === "second_admin") {
    await requireReviewAdmins(tx, "enable", {
      skillId,
      granteeGroupId: null,
      granteeUserId: null,
    });
  }
  const [changed] = await tx
    .update(agentSkills)
    .set({ reviewPolicy, updatedBy: caller.userId })
    .where(
      and(
        eq(agentSkills.organizationId, caller.organizationId),
        eq(agentSkills.id, skillId),
        eq(agentSkills.scope, "team"),
      ),
    )
    .returning({ updatedAt: agentSkills.updatedAt });
  if (!changed) {
    abortTransaction(missing());
  }
  await caller.recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
    resourceId: skillId,
    changes: { reviewPolicy: { old: current.reviewPolicy, new: reviewPolicy } },
  });
  return {
    success: true,
    previousUpdatedAt: current.updatedAt,
    updatedAt: changed.updatedAt,
  };
};

export const setSkillAccess = async (
  tx: Transaction,
  caller: GrantWriter,
  grant: Grant | PolicyChange,
) => {
  await lockSkillAccess(tx, caller.organizationId);
  if ("reviewPolicy" in grant) {
    return await setReviewPolicy(tx, caller, grant);
  }
  await authorize(tx, caller, grant);
  if (grant.tier !== "admin") {
    await requireReviewAdmins(tx, "grant", grant);
  }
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
  return { success: true, previousUpdatedAt: null, updatedAt: null };
};
export const removeSkillAccess = async (
  tx: Transaction,
  caller: GrantWriter,
  target: Target,
) => {
  await lockSkillAccess(tx, caller.organizationId);
  await authorize(tx, caller, target);
  await requireReviewAdmins(tx, "grant", target);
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
