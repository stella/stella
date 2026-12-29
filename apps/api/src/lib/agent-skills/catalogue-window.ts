import { and, eq, inArray, or } from "drizzle-orm";

import { agentSkills } from "@/api/db/schema";
import { EDITABLE_AGENT_SKILL_ORIGINS } from "@/api/lib/agent-skills/origin";
import type { SafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";

export const CUSTOM_SKILL_LIST_LIMIT =
  LIMITS.agentSkillsPerUser + LIMITS.agentSkillsTeamPerOrganization;

// The tools page and its missing-tool decisions must cover the same rows,
// including disabled skills and skills bound to a different matter.
export const customSkillWindow = ({
  organizationId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
}) => ({
  where: and(
    eq(agentSkills.organizationId, organizationId),
    inArray(agentSkills.origin, EDITABLE_AGENT_SKILL_ORIGINS),
    or(eq(agentSkills.scope, "team"), eq(agentSkills.userId, userId)),
  ),
  orderBy: () => [agentSkills.name, agentSkills.id],
});
