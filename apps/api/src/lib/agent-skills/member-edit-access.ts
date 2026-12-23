import { and, eq } from "drizzle-orm";

import { member } from "@/api/db/auth-schema";
import { agentSkills } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { canEditActiveSkill } from "@/api/lib/agent-skills/access";
import type { SafeId } from "@/api/lib/branded-types";
import { isMemberRole } from "@/api/lib/member-roles";
import { sessionMemberRole } from "@/api/lib/permission-authorization";

type MemberOfSkill = {
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  userId: SafeId<"user">;
};

/**
 * Whether the member may edit the skill's text with the role they hold now,
 * for work that runs without a request. `tx` carries the member's own reach,
 * so a skill they cannot see is not theirs to edit.
 */
export const memberMayEditSkill = async (
  tx: Pick<Transaction, "select">,
  { organizationId, skillId, userId }: MemberOfSkill,
): Promise<boolean> => {
  const rows = await tx
    .select({
      role: member.role,
      origin: agentSkills.origin,
      scope: agentSkills.scope,
      skillUserId: agentSkills.userId,
      boundClientId: agentSkills.boundClientId,
      boundWorkspaceId: agentSkills.boundWorkspaceId,
    })
    .from(agentSkills)
    .innerJoin(
      member,
      and(
        eq(member.organizationId, agentSkills.organizationId),
        eq(member.userId, userId),
      ),
    )
    .where(
      and(
        eq(agentSkills.id, skillId),
        eq(agentSkills.organizationId, organizationId),
      ),
    )
    .limit(1);
  const entry = rows.at(0);
  return (
    entry !== undefined &&
    isMemberRole(entry.role) &&
    canEditActiveSkill({
      ...entry,
      memberRole: sessionMemberRole(entry.role),
      userId,
    })
  );
};
