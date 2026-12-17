import { sql } from "drizzle-orm";

import { SETTING_USER_ID } from "@/api/db/rls";
import { agentSkills } from "@/api/db/schema";
import type {
  agentSkillGrants,
  SkillReviewPolicy,
  SkillTier,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type AuthorizedMemberRole,
  hasMemberPermission,
  isManagementRole,
  roleForDisplay,
} from "@/api/lib/permission-authorization";

type Grant = Pick<
  typeof agentSkillGrants.$inferSelect,
  | "organizationId"
  | "skillId"
  | "granteeType"
  | "granteeGroupId"
  | "granteeUserId"
  | "tier"
>;

/** Mirror of agent_skill_has_tier for a team skill in the current membership.
 * Binding reach is checked separately. Credential attenuation caps writes. */
const grantTier = ({
  organizationId,
  skillId,
  userId,
  memberRole,
  groupIds,
  grants,
}: {
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
  groupIds: ReadonlySet<string>;
  grants: readonly Grant[];
}): SkillTier | null => {
  const role = roleForDisplay(memberRole);
  let tier: SkillTier | null = isManagementRole(role) ? "admin" : null;
  for (const grant of grants) {
    if (tier === "admin") {
      break;
    }
    if (
      grant.organizationId !== organizationId ||
      (grant.skillId !== null && grant.skillId !== skillId)
    ) {
      continue;
    }
    if (
      grant.granteeType === "group" &&
      (grant.granteeGroupId === null || !groupIds.has(grant.granteeGroupId))
    ) {
      continue;
    }
    if (grant.granteeType === "user" && grant.granteeUserId !== userId) {
      continue;
    }
    if (tier === null || grant.tier === "admin" || grant.tier === "edit") {
      tier = grant.tier;
    }
  }
  return tier;
};

// Project the database tier with the skill, including on paged reads. RLS
// already restricts rows to reachable team skills or the caller's own private ones.
export const visibleSkillTier = sql<SkillTier>`CASE
  WHEN ${agentSkills.scope} = 'private' THEN 'admin'
  WHEN agent_skill_has_tier(${agentSkills.organizationId}, ${agentSkills.id}, 'admin') THEN 'admin'
  WHEN agent_skill_has_tier(${agentSkills.organizationId}, ${agentSkills.id}, 'edit') THEN 'edit'
  ELSE 'view' END`;

export type SkillAuthority = {
  scope: "team" | "private";
  userId: string;
  boundClientId: SafeId<"contact"> | null;
  boundWorkspaceId: SafeId<"workspace"> | null;
  databaseTier: SkillTier;
};

type Projected = {
  skill: SkillAuthority;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
};
export const skillTier = (
  options: Projected | Parameters<typeof grantTier>[0],
): SkillTier | null => {
  const { memberRole } = options;
  let tier: SkillTier | null;
  if ("skill" in options) {
    const { skill, userId } = options;
    if (skill.scope === "private" && skill.userId !== userId) {
      return null;
    }
    tier =
      skill.scope === "private" &&
      skill.boundClientId !== null &&
      !isManagementRole(roleForDisplay(memberRole))
        ? "view"
        : skill.databaseTier;
  } else {
    tier = grantTier(options);
  }
  if (tier === null || tier === "view") {
    return tier;
  }
  if (!hasMemberPermission(memberRole, { agentSkill: ["update"] })) {
    return "view";
  }
  return tier === "admin" &&
    hasMemberPermission(memberRole, { agentSkill: ["delete"] })
    ? "admin"
    : "edit";
};

/** SQL equivalent of mayEditSkill for rows already visible through skill RLS. */
export const mayEditSkillQuery = (memberRole: AuthorizedMemberRole) => {
  if (!hasMemberPermission(memberRole, { agentSkill: ["update"] })) {
    return sql<boolean>`false`;
  }
  return sql<boolean>`CASE WHEN ${agentSkills.scope} = 'private' THEN
    ${agentSkills.userId} = (SELECT current_setting(${SETTING_USER_ID}, true))
    AND (${agentSkills.boundClientId} IS NULL OR ${isManagementRole(roleForDisplay(memberRole))})
    ELSE agent_skill_has_tier(${agentSkills.organizationId}, ${agentSkills.id}, 'edit') END`;
};

export const mayEditSkill = (options: Projected): boolean => {
  const tier = skillTier(options);
  return tier === "admin" || tier === "edit";
};

export const permitsSkillReview = (
  tier: SkillTier | null,
  policy: SkillReviewPolicy,
) => tier === "admin" || (tier === "edit" && policy === "direct");

export const mayReviewSkill = (
  options: Projected & { skill: { reviewPolicy: SkillReviewPolicy } },
) => permitsSkillReview(skillTier(options), options.skill.reviewPolicy);

export const mayReviewSkillQuery = (
  memberRole: AuthorizedMemberRole,
) => sql<boolean>`(
 ${mayEditSkillQuery(memberRole)} AND (${agentSkills.reviewPolicy} = 'direct'
 OR (${hasMemberPermission(memberRole, { agentSkill: ["delete"] })}
 AND agent_skill_has_tier(${agentSkills.organizationId}, ${agentSkills.id}, 'admin')))
)`;
