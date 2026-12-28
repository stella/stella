import { Result } from "better-result";
import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";

import {
  reducesSkillAccess,
  SKILL_ACCESS_ERROR,
} from "@stll/api-contract/skill-access";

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
import { shareRefusal } from "@/api/lib/agent-skills/share-files";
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
  sharing?: boolean | undefined;
  cursor?: string | undefined;
  skillId?: SafeId<"agentSkill"> | undefined;
  groupId?: SafeId<"organizationGroup"> | undefined;
};

/** The scope a list reads and whether the caller may change it. */
const listedScope = async (
  tx: Transaction,
  caller: Caller,
  { skillId, groupId, sharing }: ListSkillAccessOptions,
) => {
  if (skillId !== undefined) {
    const rows = await tx
      .select({
        scope: agentSkills.scope,
        tier: callerSkillTier,
        userId: agentSkills.userId,
      })
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.organizationId, caller.organizationId),
          eq(agentSkills.id, skillId),
        ),
      )
      .limit(1);
    const selected = rows.at(0);
    if (
      sharing &&
      selected?.scope === "private" &&
      selected.userId === caller.userId &&
      mayWriteSkill({
        memberRole: caller.memberRole,
        skill: selected,
        write: "share",
      })
    ) {
      return Result.ok({ canAdmin: true, filter: isNull(grants.skillId) });
    }
    return requireTeamSkill(selected).map((skill) => ({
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
 * Whether the caller may change this skill's grants, read without a lock: a
 * row lock reaches only skills the caller may edit, and somebody who only
 * reads this one is told so.
 */
const requireSkillAdmin = async (
  tx: Transaction,
  { organizationId, memberRole }: Caller,
  skillId: SafeId<"agentSkill">,
): Promise<Result<void, HandlerError>> => {
  const [seen] = await tx
    .select({ scope: agentSkills.scope, tier: callerSkillTier })
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.organizationId, organizationId),
        eq(agentSkills.id, skillId),
      ),
    )
    .limit(1);
  const skill = requireTeamSkill(seen);
  if (Result.isError(skill)) {
    return Result.err(skill.error);
  }
  return mayWriteSkill({ memberRole, skill: skill.value, write: "share" })
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 403,
          code: SKILL_ACCESS_ERROR.forbidden,
          message:
            "Only somebody who administers this skill changes who has access. Ask one of them, or an owner or admin of the organization.",
        }),
      );
};

const recipientKey = ({
  granteeType,
  granteeGroupId,
  granteeUserId,
}: Omit<Target, "skillId">) =>
  JSON.stringify([granteeType, granteeGroupId, granteeUserId]);

const matchesTargets = (
  organizationId: Caller["organizationId"],
  targets: Target[],
) =>
  targets.length
    ? sql`(${sql.join(
        targets.map((target) => sql`(${sameTarget(organizationId, target)})`),
        sql` OR `,
      )})`
    : sql`false`;
/** Validate the bounded recipient set and read direct tiers under the skill lock. */
const loadHeldTiers = async (
  tx: Transaction,
  organizationId: Caller["organizationId"],
  targets: Target[],
) => {
  const users = targets.flatMap((t) =>
    t.granteeUserId ? [t.granteeUserId] : [],
  );
  const groups = targets.flatMap((t) =>
    t.granteeGroupId ? [t.granteeGroupId] : [],
  );
  if (
    users.length &&
    (
      await tx
        .select({ id: member.userId })
        .from(member)
        .where(
          and(
            eq(member.organizationId, organizationId),
            inArray(member.userId, users),
          ),
        )
    ).length !== users.length
  ) {
    return Result.err(missing());
  }
  if (
    groups.length &&
    (
      await tx
        .select({ id: organizationGroups.id })
        .from(organizationGroups)
        .where(
          and(
            eq(organizationGroups.organizationId, organizationId),
            inArray(organizationGroups.id, groups),
          ),
        )
    ).length !== groups.length
  ) {
    return Result.err(missing());
  }
  const held = await tx
    .select({
      granteeType: grants.granteeType,
      granteeGroupId: grants.granteeGroupId,
      granteeUserId: grants.granteeUserId,
      tier: grants.tier,
    })
    .from(grants)
    .where(matchesTargets(organizationId, targets));
  return Result.ok(new Map(held.map((row) => [recipientKey(row), row.tier])));
};

/**
 * Whether somebody other than the target still administers the skill by a
 * grant. Owners and admins of the organization always do without one, so this
 * keeps a member from handing them a skill by mistake.
 */
const anotherAdminRemains = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  skillId: SafeId<"agentSkill">,
  reductions: Target[],
) => {
  const [other] = await tx
    .select({ tier: grants.tier })
    .from(grants)
    .where(
      and(
        eq(grants.organizationId, organizationId),
        or(eq(grants.skillId, skillId), isNull(grants.skillId)),
        eq(grants.tier, "admin"),
        sql`(${matchesTargets(organizationId, reductions)}) IS NOT TRUE`,
        exists(
          tx
            .select({ id: member.id })
            .from(member)
            .leftJoin(
              organizationGroupMembers,
              and(
                eq(
                  organizationGroupMembers.organizationId,
                  member.organizationId,
                ),
                eq(organizationGroupMembers.userId, member.userId),
                eq(organizationGroupMembers.groupId, grants.granteeGroupId),
              ),
            )
            .where(
              and(
                eq(member.organizationId, grants.organizationId),
                inArray(member.role, SKILL_ADMIN_ROLES),
                or(
                  eq(grants.granteeType, "organization"),
                  eq(member.userId, grants.granteeUserId),
                  eq(organizationGroupMembers.groupId, grants.granteeGroupId),
                ),
                sql`public.agent_skill_admin_reachable(${skillId},${member.userId})`,
              ),
            ),
        ),
      ),
    )
    .limit(1);
  return other !== undefined;
};

const refuseLosingLastAdmin = async (
  tx: Transaction,
  caller: Caller,
  skillId: Target["skillId"],
  reductions: Target[],
): Promise<Result<void, HandlerError>> => {
  if (
    !reductions.length ||
    skillId === null ||
    managesTeamSkills(caller.memberRole, "share") ||
    (await anotherAdminRemains(tx, caller.organizationId, skillId, reductions))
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

type SkillAccessChange = Target & {
  /** What the target holds from now on, or `null` for nothing. */
  tier: Grant["tier"] | null;
};

/**
 * Gives the target this tier or takes its grant away. Repeating it changes and
 * records nothing. A change of one skill's grants holds the skill's row, so two
 * administrators cannot each take the other's away.
 */
export const changeSkillAccess = async (
  tx: Transaction,
  caller: GrantWriter,
  { tier, ...target }: SkillAccessChange,
): Promise<Result<void, HandlerError>> => {
  const { memberRole, organizationId } = caller;
  const { skillId } = target;
  if (tier === null && target.granteeType === "organization") {
    // Choosing a guideline holds the same lock and checks who has its skill.
    await withAggregateLock({
      aggregate: "billingDraftSettings",
      id: { organizationId },
      tx,
    });
  }
  const allowed =
    skillId === null
      ? requireAllSkillsManager(memberRole)
      : await requireSkillAdmin(tx, caller, skillId);
  if (Result.isError(allowed)) {
    return Result.err(allowed.error);
  }
  if (skillId !== null) {
    const locked = await withAggregateRowQuery({
      aggregate: "agentSkill",
      id: { id: skillId, organizationId },
      tx,
      mode: "update",
      select: (lockTx) =>
        lockTx
          .select({
            id: agentSkills.id,
            organizationId: agentSkills.organizationId,
          })
          .from(agentSkills),
    });
    if (locked.rows.length === 0) {
      return Result.err(missing());
    }
    // Asked again in a statement of its own: the change this one waited for may
    // have taken the caller's administration away.
    const still = await requireSkillAdmin(tx, caller, skillId);
    if (Result.isError(still)) {
      return Result.err(still.error);
    }
  }
  return await changeLockedGrants(tx, caller, {
    skillId,
    edits: [{ ...target, tier }],
    first: false,
  });
};

type GrantEdit = Omit<SkillAccessChange, "skillId"> & {
  previous?: Grant["tier"] | null;
};

type TierWrite = { grant: Grant; event: AuditEvent };
const writeTiers = async (
  tx: Transaction,
  { organizationId, userId, recordAuditEvent }: GrantWriter,
  rows: TierWrite[],
) => {
  if (!rows.length) {
    return true;
  }
  const written = await tx
    .insert(grants)
    .values(
      rows.map(({ grant }) => ({
        ...grant,
        organizationId,
        createdBy: userId,
      })),
    )
    .onConflictDoUpdate({
      target: [
        grants.organizationId,
        grants.skillId,
        grants.granteeType,
        grants.granteeGroupId,
        grants.granteeUserId,
      ],
      set: { tier: sql`excluded.tier` },
    })
    .returning({
      tier: grants.tier,
      granteeType: grants.granteeType,
      granteeGroupId: grants.granteeGroupId,
      granteeUserId: grants.granteeUserId,
    });
  const expected = new Map(
    rows.map(({ grant }) => [recipientKey(grant), grant.tier]),
  );
  const ok =
    written.length === rows.length &&
    written.every((row) => expected.get(recipientKey(row)) === row.tier);
  if (ok) {
    await recordAuditEvent(
      tx,
      rows.map((row) => row.event),
    );
  }
  return ok;
};

// Only the sharing transaction supplies the previous tier. Direct changes
// to one skill may remove or lower a grant under the same row lock.
// Organization owners and admins alone may change all-skills grants or add
// group members. These two organization-wide operations need no file review.
const matchesReview = (
  skillId: Target["skillId"],
  held: Grant["tier"] | null,
  previous: GrantEdit["previous"],
  tier: GrantEdit["tier"],
) =>
  previous !== undefined
    ? previous === held
    : skillId === null ||
      tier === null ||
      reducesSkillAccess({ previous: held, tier });

const changeLockedGrants = async (
  tx: Transaction,
  caller: GrantWriter,
  {
    skillId,
    edits,
    first,
  }: { skillId: Target["skillId"]; edits: GrantEdit[]; first: boolean },
): Promise<Result<void, HandlerError>> => {
  if (!edits.length) {
    return Result.ok(undefined);
  }
  const { organizationId, userId } = caller;
  const loaded = await loadHeldTiers(
    tx,
    organizationId,
    edits.map((edit) => ({ ...edit, skillId })),
  );
  if (Result.isError(loaded)) {
    return Result.err(loaded.error);
  }
  const writes: TierWrite[] = [];
  const lower: TierWrite[] = [];
  const remove: Target[] = [];
  const reductions: Target[] = [];
  const events: AuditEvent[] = [];
  for (const { tier, previous, ...recipient } of edits) {
    const target = { ...recipient, skillId };
    const seeded = first && target.granteeType === "organization";
    const held = loaded.value.get(recipientKey(target)) ?? null;
    const event = changeAudit(organizationId, {
      target,
      held: seeded ? null : held,
      next: tier,
    });
    if (held === tier) {
      if (seeded && tier !== null) {
        events.push(event);
      }
      continue;
    }
    if (!matchesReview(skillId, held, previous, tier)) {
      return Result.err(
        previous === undefined
          ? new HandlerError({
              status: 409,
              code: SKILL_ACCESS_ERROR.reviewRequired,
              message:
                "Ask a skill admin to open the Share window on this skill to add or raise access.",
            })
          : shareRefusal(),
      );
    }
    if (held === "admin") {
      reductions.push(target);
    }
    if (tier === null) {
      remove.push(target);
      if (!seeded) {
        events.push(event);
      }
    } else {
      const batch = held === "admin" ? lower : writes;
      batch.push({ grant: { ...target, tier }, event });
    }
  }
  const everyone = remove.find((t) => t.granteeType === "organization");
  if (everyone) {
    const open = await refuseRestrictingGuideline(tx, organizationId, everyone);
    if (Result.isError(open)) {
      return open;
    }
  }
  // Install successors first. Exclude every outgoing Admin in the reach check.
  if (!(await writeTiers(tx, caller, writes))) {
    return Result.err(shareRefusal());
  }
  const kept = await refuseLosingLastAdmin(tx, caller, skillId, reductions);
  if (Result.isError(kept)) {
    return kept;
  }
  // RLS checks the caller again on each statement. If a deletion removes
  // their Admin right, keep that grant until all tier updates are complete.
  const dropAdmins = remove.filter(
    (t) => loaded.value.get(recipientKey(t)) === "admin",
  );
  const groups = dropAdmins.flatMap((t) =>
    t.granteeGroupId ? [t.granteeGroupId] : [],
  );
  const deleteLast =
    lower.length > 0 &&
    (dropAdmins.some(
      (t) => t.granteeType === "organization" || t.granteeUserId === userId,
    ) ||
      (groups.length > 0 &&
        (
          await tx
            .select({ id: organizationGroupMembers.groupId })
            .from(organizationGroupMembers)
            .where(
              and(
                eq(organizationGroupMembers.organizationId, organizationId),
                eq(organizationGroupMembers.userId, userId),
                inArray(organizationGroupMembers.groupId, groups),
              ),
            )
            .limit(1)
        ).length > 0));
  if (deleteLast && !(await writeTiers(tx, caller, lower))) {
    return Result.err(shareRefusal());
  }
  if (remove.length) {
    const removed = await tx
      .delete(grants)
      .where(matchesTargets(organizationId, remove))
      .returning({ tier: grants.tier });
    if (removed.length !== remove.length) {
      return Result.err(shareRefusal());
    }
  }
  if (!deleteLast && !(await writeTiers(tx, caller, lower))) {
    return Result.err(shareRefusal());
  }
  if (events.length) {
    await caller.recordAuditEvent(tx, events);
  }
  return Result.ok(undefined);
};

type RecipientChange = Omit<SkillAccessChange, "skillId"> & {
  previous: Grant["tier"] | null;
};

/** Apply one screen under the same lock as its publication. The hosting
 * resultTx rolls back grants, publication and audit together on a refusal. */
export const applySkillAccessChanges = async (
  tx: Transaction,
  caller: GrantWriter,
  {
    skillId,
    first,
    changes,
  }: {
    skillId: SafeId<"agentSkill">;
    first: boolean;
    changes: readonly RecipientChange[];
  },
): Promise<Result<void, HandlerError>> => {
  const targets = new Set<string>();
  const edits: RecipientChange[] = [];
  for (const change of changes) {
    const key = recipientKey(change);
    if (
      targets.has(key) ||
      (first &&
        (change.granteeUserId === caller.userId || change.previous !== null))
    ) {
      return Result.err(shareRefusal());
    }
    targets.add(key);
    edits.push(
      first && change.granteeType === "organization"
        ? { ...change, previous: "view" }
        : change,
    );
  }
  if (first) {
    // The scope trigger has just assigned the author Admin and Everyone
    // view. Record the grants that will survive the transaction as new.
    await caller.recordAuditEvent(
      tx,
      changeAudit(caller.organizationId, {
        target: {
          skillId,
          granteeType: "user",
          granteeUserId: caller.userId,
          granteeGroupId: null,
        },
        held: null,
        next: "admin",
      }),
    );
    if (!edits.some((change) => change.granteeType === "organization")) {
      edits.push({
        granteeType: "organization",
        granteeUserId: null,
        granteeGroupId: null,
        previous: "view",
        tier: null,
      });
    }
  }
  return await changeLockedGrants(tx, caller, { skillId, edits, first });
};
