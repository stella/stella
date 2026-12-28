import { Result } from "better-result";
import { and, eq, type SQL, sql } from "drizzle-orm";

import type { SkillEditAccess } from "@stll/api-contract";

import { SETTING_USER_ID } from "@/api/db/rls";
import { agentSkills } from "@/api/db/schema";
import type { AgentSkillOrigin, AgentSkillScope } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SkillBinding } from "@/api/lib/agent-skills/binding";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  hasManagementPermission,
  hasMemberPermission,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type LoadVisibleSkillOptions = {
  skillId: SafeId<"agentSkill">;
  organizationId: SafeId<"organization">;
};

type VisibleSkill = {
  boundClientId: SafeId<"contact"> | null;
  boundWorkspaceId: SafeId<"workspace"> | null;
  id: SafeId<"agentSkill">;
  scope: AgentSkillScope;
  userId: string;
  origin: AgentSkillOrigin;
  name: string;
  description: string;
  version: string | null;
  body: string;
  contentHash: string;
};

const VISIBLE_SKILL_COLUMNS = {
  boundClientId: agentSkills.boundClientId,
  boundWorkspaceId: agentSkills.boundWorkspaceId,
  id: agentSkills.id,
  scope: agentSkills.scope,
  userId: agentSkills.userId,
  origin: agentSkills.origin,
  name: agentSkills.name,
  description: agentSkills.description,
  version: agentSkills.version,
  body: agentSkills.body,
  contentHash: agentSkills.contentHash,
} as const;

/**
 * Load the skill a revision, proposal, or comment hangs off, restricted to the
 * caller's organization. Row-level security narrows this further to the team
 * skills of that organization plus the caller's own private ones, so a skill
 * the caller may not see is indistinguishable from one that does not exist.
 *
 * Answers a 404 when the skill is not visible.
 */
export const loadVisibleSkill = async (
  tx: Transaction,
  { skillId, organizationId }: LoadVisibleSkillOptions,
): Promise<Result<VisibleSkill, HandlerError>> => {
  const [skill] = await tx
    .select(VISIBLE_SKILL_COLUMNS)
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.id, skillId),
        eq(agentSkills.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!skill) {
    return Result.err(
      new HandlerError({ status: 404, message: "Skill not found" }),
    );
  }

  return Result.ok(skill);
};

type CanManageSkillOptions = {
  skill: Pick<
    VisibleSkill,
    "scope" | "userId" | "boundClientId" | "boundWorkspaceId"
  >;
  memberRole: AuthorizedMemberRole;
  userId: SafeId<"user">;
  /** The skill permission the write spends: `delete` removes the skill,
   *  `update` covers every other direct write. */
  spends: "update" | "delete";
};

/**
 * Who may write to a skill directly (edit it, accept a proposal against it,
 * remove someone else's proposal or comment, delete it), each spending the
 * permission the write needs:
 * - team skills: admins and owners, or the author of one bound to a matter;
 * - private skills: the author, and a client-bound one only as a manager.
 * Everyone else who can see the skill proposes and comments instead. Row
 * security adds the binding's reach; this mirrors `agentSkillWriteRule`.
 */
function managementRule<T>(
  [manager, author, boundMatter, noClient]: [T, T, T, T],
  both: (a: T, b: T) => T,
  either: (a: T, b: T) => T,
) {
  return {
    team: either(manager, both(boundMatter, author)),
    private: both(author, either(noClient, manager)),
  } satisfies Record<AgentSkillScope, T>;
}

type ManageSkillQuery = Pick<CanManageSkillOptions, "memberRole" | "spends"> & {
  type: "query";
};
export function canManageSkill(options: ManageSkillQuery): SQL;
export function canManageSkill(options: CanManageSkillOptions): boolean;
export function canManageSkill(
  options: CanManageSkillOptions | ManageSkillQuery,
): boolean | SQL {
  const { memberRole, spends } = options;
  const permission = { agentSkill: [spends] };
  const manager = hasManagementPermission(memberRole, permission);
  const member = hasMemberPermission(memberRole, permission);
  if ("skill" in options) {
    const { skill, userId } = options;
    return managementRule<boolean>(
      [
        manager,
        member && skill.userId === userId,
        skill.boundWorkspaceId !== null,
        skill.boundClientId === null,
      ],
      (a, b) => a && b,
      (a, b) => a || b,
    )[skill.scope];
  }
  // SQL form for paginated queries. The caller's scoped transaction supplies
  // both the actor and the binding reach through agent_skills RLS.
  const rules = managementRule<SQL>(
    [
      sql`${manager}`,
      sql`(${member} AND ${agentSkills.userId} = (SELECT current_setting(${SETTING_USER_ID},true)))`,
      sql`${agentSkills.boundWorkspaceId} IS NOT NULL`,
      sql`${agentSkills.boundClientId} IS NULL`,
    ],
    (a, b) => sql`(${a} AND ${b})`,
    (a, b) => sql`(${a} OR ${b})`,
  );
  return sql`CASE ${agentSkills.scope} WHEN 'team' THEN ${rules.team} WHEN 'private' THEN ${rules.private} ELSE false END`;
}

type LockManagedSkillOptions = LoadVisibleSkillOptions &
  Omit<CanManageSkillOptions, "skill">;

/**
 * The skill, row-locked for the rest of the transaction, once the caller may
 * write to it. Row security hides a row its reader may not write from a locking
 * read, so a miss is read again without the lock: a skill the caller may see is
 * a 403, any other a 404.
 */
export const lockManagedSkill = async (
  tx: Transaction,
  {
    memberRole,
    organizationId,
    skillId,
    spends,
    userId,
  }: LockManagedSkillOptions,
): Promise<Result<VisibleSkill, HandlerError>> => {
  const { rows } = await withAggregateRowQuery({
    aggregate: "agentSkill",
    id: { id: skillId, organizationId },
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          ...VISIBLE_SKILL_COLUMNS,
          organizationId: agentSkills.organizationId,
        })
        .from(agentSkills),
    tx,
  });
  const skill = rows.at(0);
  if (skill && canManageSkill({ skill, memberRole, userId, spends })) {
    return Result.ok(skill);
  }
  const visible = await loadVisibleSkill(tx, { skillId, organizationId });
  return visible.isErr()
    ? visible
    : Result.err(new HandlerError({ status: 403, message: "Forbidden" }));
};

type SkillEditAccessOptions = Omit<CanManageSkillOptions, "spends"> & {
  skill: { origin: AgentSkillOrigin };
};

/** The one answer the edit routes check and every read of a skill reports. */
export const skillEditAccess = ({
  memberRole,
  skill,
  userId,
}: SkillEditAccessOptions): SkillEditAccess => {
  if (!canManageSkill({ memberRole, skill, spends: "update", userId })) {
    return "none";
  }
  return Result.isError(requireEditableSkillOrigin(skill.origin))
    ? "enablement"
    : "content";
};

type ActiveSkillAccessOptions = SkillBinding & {
  memberRole: AuthorizedMemberRole;
  origin: AgentSkillOrigin;
  scope: "private" | "team";
  skillUserId: string;
  userId: SafeId<"user">;
};

export const canEditActiveSkill = ({
  boundClientId,
  boundWorkspaceId,
  memberRole,
  origin,
  scope,
  skillUserId,
  userId,
}: ActiveSkillAccessOptions): boolean =>
  skillEditAccess({
    memberRole,
    skill: {
      boundClientId,
      boundWorkspaceId,
      origin,
      scope,
      userId: skillUserId,
    },
    userId,
  }) === "content";

export const canReadActiveSkillBody = ({
  boundClientId,
  boundWorkspaceId,
  enabled,
  memberRole,
  origin,
  scope,
  skillUserId,
  userId,
}: ActiveSkillAccessOptions & {
  enabled: boolean;
}): boolean => {
  if (scope === "private") {
    return skillUserId === userId;
  }

  if (enabled) {
    return true;
  }

  return canEditActiveSkill({
    boundClientId,
    boundWorkspaceId,
    memberRole,
    origin,
    scope,
    skillUserId,
    userId,
  });
};

/**
 * Whether the catalogue may open a chat on the skill. One never published
 * runs only in the chat of its own editor, which reads the draft.
 */
export const canOpenPublishedSkillChat = ({
  publication,
  ...access
}: Parameters<typeof canReadActiveSkillBody>[0] &
  Pick<typeof agentSkills.$inferSelect, "publication">): boolean =>
  publication === "published" && canReadActiveSkillBody(access);
