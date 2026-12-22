import type { agentSkillGrants, SkillTier } from "@/api/db/schema";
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
export const skillTier = ({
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
