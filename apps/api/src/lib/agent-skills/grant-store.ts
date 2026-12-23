import { Result } from "better-result";
import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";

import { SKILL_ACCESS_ERROR } from "@stll/api-contract/skill-access";

import { member, organization, user } from "@/api/db/auth-schema";
import type { Transaction } from "@/api/db/root";
import {
  agentSkillGrants as grants,
  agentSkillResources,
  agentSkills,
  billingGuidelineFiles,
  organizationGroupMembers,
  organizationGroups,
} from "@/api/db/schema";
import {
  callerSkillTier,
  managesTeamSkills,
  mayWriteSkill,
  SKILL_ADMIN_ROLES,
} from "@/api/lib/agent-skills/skill-tier";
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
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

type Caller = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
};
type Grant = Pick<
  typeof grants.$inferSelect,
  "skillId" | "granteeType" | "granteeGroupId" | "granteeUserId" | "tier"
>;
/** One recipient on one skill, or on all of them when `skillId` is null. */
type Target = Omit<Grant, "tier">;

const missing = () =>
  new HandlerError({
    status: 404,
    code: SKILL_ACCESS_ERROR.notFound,
    message: "Skill or recipient not found",
  });

const requireAllSkillsManager = (
  memberRole: AuthorizedMemberRole,
): Result<void, HandlerError> =>
  managesTeamSkills(memberRole, "share")
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 403,
          code: SKILL_ACCESS_ERROR.forbidden,
          message:
            "Only an owner or admin of the organization manages access to all skills.",
        }),
      );

type SkillAccessRow = {
  scope: (typeof agentSkills.$inferSelect)["scope"];
};
const requireTeamSkill = <TRow extends SkillAccessRow>(
  skill: TRow | undefined,
): Result<TRow, HandlerError> => {
  if (!skill) {
    return Result.err(missing());
  }
  return skill.scope === "team"
    ? Result.ok(skill)
    : Result.err(
        new HandlerError({
          status: 400,
          code: SKILL_ACCESS_ERROR.privateSkill,
          message:
            "Only its author has a private skill. Add it to the team to share it.",
        }),
      );
};

const loadGroup = async (
  tx: Transaction,
  {
    organizationId,
    groupId,
  }: {
    organizationId: SafeId<"organization">;
    groupId: SafeId<"organizationGroup">;
  },
) =>
  (
    await tx
      .select({ id: organizationGroups.id })
      .from(organizationGroups)
      .where(
        and(
          eq(organizationGroups.organizationId, organizationId),
          eq(organizationGroups.id, groupId),
        ),
      )
      .limit(1)
  ).at(0);

type ListSkillAccessOptions = {
  cursor?: string | undefined;
  skillId?: SafeId<"agentSkill"> | undefined;
  groupId?: SafeId<"organizationGroup"> | undefined;
};

/** The scope a list reads and whether the caller may change it. */
const listedScope = async (
  tx: Transaction,
  caller: Caller,
  { skillId, groupId }: ListSkillAccessOptions,
) => {
  if (skillId !== undefined) {
    const rows = await tx
      .select({ scope: agentSkills.scope, tier: callerSkillTier })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, caller.organizationId),
          eq(agentSkills.id, skillId),
        ),
      )
      .limit(1);
    return requireTeamSkill(rows.at(0)).map((skill) => ({
      canAdmin: mayWriteSkill({
        memberRole: caller.memberRole,
        skill,
        write: "share",
      }),
      filter: or(eq(grants.skillId, skillId), isNull(grants.skillId)),
    }));
  }
  const manager = requireAllSkillsManager(caller.memberRole);
  if (Result.isError(manager)) {
    return Result.err(manager.error);
  }
  if (
    groupId === undefined ||
    !(await loadGroup(tx, { organizationId: caller.organizationId, groupId }))
  ) {
    return Result.err(missing());
  }
  const visible = tx
    .select({ id: agentSkills.id })
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.organizationId, caller.organizationId),
        eq(agentSkills.scope, "team"),
      ),
    );
  return Result.ok({
    canAdmin: true,
    // sql-perf-allow: index agent_skill_grants_org_group_idx narrows to the chosen group before the visibility check
    filter: and(
      eq(grants.granteeGroupId, groupId),
      or(isNull(grants.skillId), inArray(grants.skillId, visible)),
    ),
  });
};

/** The grants on a skill with those on all skills, or the ones of a group. */
export const listSkillAccess = async (
  tx: Transaction,
  caller: Caller,
  options: ListSkillAccessOptions,
) => {
  const { cursor } = options;
  const parts = cursor === undefined ? null : decodePaginationCursor(cursor);
  const after = parts?.at(0);
  if (
    cursor !== undefined &&
    (parts?.length !== 1 ||
      typeof after !== "string" ||
      !after ||
      after.includes("\0"))
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: SKILL_ACCESS_ERROR.invalidCursor,
        message: "Invalid cursor. Restart the list without a cursor.",
      }),
    );
  }
  const scope = await listedScope(tx, caller, options);
  if (Result.isError(scope)) {
    return Result.err(scope.error);
  }
  const { canAdmin, filter } = scope.value;
  const limit = normalizeTenantPageLimit(200);
  // The target is unique, also for grants on all skills with a null skill ID.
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
        eq(grants.organizationId, caller.organizationId),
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
  return Result.ok({
    canAdmin,
    grants: page.items.map(({ key: _key, ...row }) => row),
    nextCursor: page.nextCursor,
  });
};

const sameTarget = (
  organizationId: SafeId<"organization">,
  { skillId, granteeType, granteeGroupId, granteeUserId }: Target,
) =>
  and(
    eq(grants.organizationId, organizationId),
    eq(grants.granteeType, granteeType),
    skillId === null ? isNull(grants.skillId) : eq(grants.skillId, skillId),
    granteeGroupId === null
      ? isNull(grants.granteeGroupId)
      : eq(grants.granteeGroupId, granteeGroupId),
    granteeUserId === null
      ? isNull(grants.granteeUserId)
      : eq(grants.granteeUserId, granteeUserId),
  );

/**
 * The tier the target holds now, once the caller may change it. A change of
 * one skill's grants holds the skill's row, so two administrators cannot each
 * take the other's away.
 */
const authorizeChange = async (
  tx: Transaction,
  caller: Caller,
  target: Target,
): Promise<Result<Grant["tier"] | null, HandlerError>> => {
  const { organizationId, memberRole } = caller;
  if (target.skillId === null) {
    const manager = requireAllSkillsManager(memberRole);
    if (Result.isError(manager)) {
      return Result.err(manager.error);
    }
  } else {
    // Unlocked first: a row lock reaches only skills the caller may edit, and
    // somebody who only reads this one is told so.
    const [seen] = await tx
      .select({ scope: agentSkills.scope, tier: callerSkillTier })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, organizationId),
          eq(agentSkills.id, target.skillId),
        ),
      )
      .limit(1);
    const skill = requireTeamSkill(seen);
    if (Result.isError(skill)) {
      return Result.err(skill.error);
    }
    if (!mayWriteSkill({ memberRole, skill: skill.value, write: "share" })) {
      return Result.err(
        new HandlerError({
          status: 403,
          code: SKILL_ACCESS_ERROR.forbidden,
          message:
            "Only somebody who administers this skill changes who has access. Ask one of them, or an owner or admin of the organization.",
        }),
      );
    }
    const locked = await withAggregateRowQuery({
      aggregate: "agentSkill",
      id: { id: target.skillId, organizationId },
      tx,
      mode: "update",
      select: (lockTx) =>
        lockTx
          .select({
            id: agentSkills.id,
            organizationId: agentSkills.organizationId,
            scope: agentSkills.scope,
            tier: callerSkillTier,
          })
          .from(agentSkills),
    });
    const current = locked.rows.at(0);
    if (
      !current ||
      !mayWriteSkill({ memberRole, skill: current, write: "share" })
    ) {
      return Result.err(missing());
    }
  }
  if (
    target.granteeGroupId !== null &&
    !(await loadGroup(tx, { organizationId, groupId: target.granteeGroupId }))
  ) {
    return Result.err(missing());
  }
  if (target.granteeUserId !== null) {
    const [recipient] = await tx
      .select({ id: member.id })
      .from(member)
      .where(
        and(
          eq(member.organizationId, organizationId),
          eq(member.userId, target.granteeUserId),
        ),
      )
      .limit(1);
    if (!recipient) {
      return Result.err(missing());
    }
  }
  const [held] = await tx
    .select({ tier: grants.tier })
    .from(grants)
    .where(sameTarget(organizationId, target))
    .limit(1);
  return Result.ok(held?.tier ?? null);
};

/**
 * Whether somebody other than the target still administers the skill by a
 * grant. Owners and admins of the organization always do without one, so this
 * keeps a member from handing them a skill by mistake.
 */
const anotherAdminRemains = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  target: Target & { skillId: SafeId<"agentSkill"> },
) => {
  const mayAdminister = (candidate: typeof member) =>
    inArray(candidate.role, SKILL_ADMIN_ROLES);
  // sql-perf-allow: index agent_skill_grants_org_skill_idx narrows to one skill's grants; each probe seeks a member or group key
  const [other] = await tx
    .select({ tier: grants.tier })
    .from(grants)
    .where(
      and(
        eq(grants.organizationId, organizationId),
        or(eq(grants.skillId, target.skillId), isNull(grants.skillId)),
        eq(grants.tier, "admin"),
        sql`NOT (${sameTarget(organizationId, target)})`,
        or(
          eq(grants.granteeType, "organization"),
          exists(
            tx
              .select({ id: member.id })
              .from(member)
              .where(
                and(
                  eq(member.organizationId, grants.organizationId),
                  eq(member.userId, grants.granteeUserId),
                  mayAdminister(member),
                ),
              ),
          ),
          exists(
            tx
              .select({ id: member.id })
              .from(organizationGroupMembers)
              .innerJoin(
                member,
                and(
                  eq(
                    member.organizationId,
                    organizationGroupMembers.organizationId,
                  ),
                  eq(member.userId, organizationGroupMembers.userId),
                ),
              )
              .where(
                and(
                  eq(
                    organizationGroupMembers.organizationId,
                    grants.organizationId,
                  ),
                  eq(organizationGroupMembers.groupId, grants.granteeGroupId),
                  mayAdminister(member),
                ),
              ),
          ),
        ),
      ),
    )
    .limit(1);
  return other !== undefined;
};

type LastAdminOptions = {
  caller: Caller;
  target: Target;
  held: Grant["tier"] | null;
  next: Grant["tier"] | null;
};

const refuseLosingLastAdmin = async (
  tx: Transaction,
  { caller, target, held, next }: LastAdminOptions,
): Promise<Result<void, HandlerError>> => {
  const { skillId } = target;
  if (
    held !== "admin" ||
    next === "admin" ||
    skillId === null ||
    managesTeamSkills(caller.memberRole, "share") ||
    (await anotherAdminRemains(tx, caller.organizationId, {
      ...target,
      skillId,
    }))
  ) {
    return Result.ok(undefined);
  }
  return Result.err(
    new HandlerError({
      status: 409,
      code: SKILL_ACCESS_ERROR.lastAdmin,
      message:
        "This is the last grant that administers the skill. Give Admin to somebody else first, or ask an owner or admin of the organization.",
    }),
  );
};

/** An organization-wide grant on this skill alone, or on all of them. */
const everyoneHas = (
  tx: Transaction,
  skillId: typeof agentSkillResources.skillId,
) =>
  exists(
    tx
      .select({ tier: grants.tier })
      .from(grants)
      .where(
        and(
          eq(grants.organizationId, billingGuidelineFiles.organizationId),
          eq(grants.granteeType, "organization"),
          eq(grants.skillId, skillId),
        ),
      ),
  );

/**
 * Everyone who records time drafts by the billing guideline, whoever they
 * are, so the skill that holds it stays open to the whole organization.
 */
const refuseRestrictingGuideline = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  { skillId, granteeType }: Target,
): Promise<Result<void, HandlerError>> => {
  if (granteeType !== "organization") {
    return Result.ok(undefined);
  }
  if (skillId !== null) {
    const [allSkills] = await tx
      .select({ tier: grants.tier })
      .from(grants)
      .where(
        sameTarget(organizationId, {
          skillId: null,
          granteeType,
          granteeGroupId: null,
          granteeUserId: null,
        }),
      )
      .limit(1);
    if (allSkills) {
      return Result.ok(undefined);
    }
  }
  // Left joined: a guideline in a skill the caller cannot open still counts.
  const [guideline] = await tx
    .select({ path: agentSkillResources.path, skillName: agentSkills.name })
    .from(billingGuidelineFiles)
    .leftJoin(
      agentSkillResources,
      and(
        eq(agentSkillResources.id, billingGuidelineFiles.resourceId),
        eq(
          agentSkillResources.organizationId,
          billingGuidelineFiles.organizationId,
        ),
      ),
    )
    .leftJoin(agentSkills, eq(agentSkills.id, agentSkillResources.skillId))
    .where(
      and(
        eq(billingGuidelineFiles.organizationId, organizationId),
        skillId === null
          ? sql`NOT ${everyoneHas(tx, agentSkillResources.skillId)}`
          : eq(agentSkillResources.skillId, skillId),
      ),
    )
    .limit(1);
  if (!guideline) {
    return Result.ok(undefined);
  }
  const { path, skillName } = guideline;
  const held =
    path === null || skillName === null
      ? "A skill you cannot open holds a billing guideline"
      : `"${path}" in the skill "${skillName}" is a billing guideline`;
  return Result.err(
    new HandlerError({
      status: 409,
      code: SKILL_ACCESS_ERROR.billingGuideline,
      message: `${held}, so everyone in the organization needs access. First choose other files under AI billing drafts in the organization settings.`,
    }),
  );
};

type GrantWriter = Caller & { recordAuditEvent: AuditRecorder };

type ChangeAuditOptions = {
  target: Target;
  held: Grant["tier"] | null;
  next: Grant["tier"] | null;
};

const changeAudit = (
  organizationId: SafeId<"organization">,
  { target, held, next }: ChangeAuditOptions,
): AuditEvent => {
  const { skillId, granteeType, granteeGroupId, granteeUserId } = target;
  return {
    action: AUDIT_ACTION.UPDATE,
    ...(skillId === null
      ? {
          resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
          resourceId: organizationId,
        }
      : {
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
          resourceId: skillId,
        }),
    changes: { skillAccess: { old: held, new: next } },
    metadata: { granteeType, granteeGroupId, granteeUserId },
  };
};

/** Gives the target this tier. Repeating it changes and records nothing. */
export const setSkillAccess = async (
  tx: Transaction,
  caller: GrantWriter,
  { tier, ...target }: Grant,
): Promise<Result<void, HandlerError>> => {
  const { organizationId, recordAuditEvent, userId } = caller;
  const authorized = await authorizeChange(tx, caller, target);
  if (Result.isError(authorized)) {
    return Result.err(authorized.error);
  }
  const held = authorized.value;
  if (held === tier) {
    return Result.ok(undefined);
  }
  const kept = await refuseLosingLastAdmin(tx, {
    caller,
    target,
    held,
    next: tier,
  });
  if (Result.isError(kept)) {
    return kept;
  }
  await tx
    .insert(grants)
    .values({ ...target, tier, organizationId, createdBy: userId })
    .onConflictDoUpdate({
      target: [
        grants.organizationId,
        grants.skillId,
        grants.granteeType,
        grants.granteeGroupId,
        grants.granteeUserId,
      ],
      set: { tier },
    });
  await recordAuditEvent(
    tx,
    changeAudit(organizationId, { target, held, next: tier }),
  );
  return Result.ok(undefined);
};

/** Takes the target's grant away. Repeating it changes and records nothing. */
export const removeSkillAccess = async (
  tx: Transaction,
  caller: GrantWriter,
  target: Target,
): Promise<Result<void, HandlerError>> => {
  const { organizationId, recordAuditEvent } = caller;
  if (target.granteeType === "organization") {
    // Choosing a guideline holds the same lock and checks who has its skill.
    await withAggregateLock({
      aggregate: "billingDraftSettings",
      id: { organizationId },
      tx,
    });
  }
  const authorized = await authorizeChange(tx, caller, target);
  if (Result.isError(authorized)) {
    return Result.err(authorized.error);
  }
  const held = authorized.value;
  if (held === null) {
    return Result.ok(undefined);
  }
  const kept = await refuseLosingLastAdmin(tx, {
    caller,
    target,
    held,
    next: null,
  });
  if (Result.isError(kept)) {
    return kept;
  }
  const open = await refuseRestrictingGuideline(tx, organizationId, target);
  if (Result.isError(open)) {
    return open;
  }
  await tx.delete(grants).where(sameTarget(organizationId, target));
  await recordAuditEvent(
    tx,
    changeAudit(organizationId, { target, held, next: null }),
  );
  return Result.ok(undefined);
};
