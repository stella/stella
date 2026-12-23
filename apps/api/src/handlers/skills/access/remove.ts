import { Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { changeSkillAccess } from "@/api/lib/agent-skills/grant-store";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";

import { removeAccessBody } from "./common";

const removeAccess = createSafeRootHandler(
  {
    effect: "write",
    contract: "patch",
    access: "write",
    permissions: { agentSkill: ["delete"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    realtime: skillRealtimeUpdates,
    mcp: {
      type: "capability",
      reason: "agent_tool_authoring",
      consumesServices: false,
    },
    aggregateMutation: {
      type: "aggregate",
      aggregates: ["agentSkill", "billingDraftSettings"],
    },
    description:
      "Take one grant on a team skill away. Pass skillId, granteeType, granteeGroupId and granteeUserId as skills.access.list returned them. Other grants can still give the same person access. Refused with 409 for a member who would remove the last admin grant of a skill, and for the organization's grant on a skill that holds a billing guideline.",
    body: removeAccessBody,
  },
  async function* ({
    safeDb,
    session,
    user,
    memberRole,
    body,
    recordAuditEvent,
  }) {
    yield* Result.await(
      resultTx(
        safeDb,
        async (tx) =>
          await changeSkillAccess(
            tx,
            {
              organizationId: session.activeOrganizationId,
              userId: user.id,
              memberRole,
              recordAuditEvent,
            },
            { ...body, tier: null },
          ),
      ),
    );
    return Result.ok({ success: true });
  },
);

export default removeAccess;
