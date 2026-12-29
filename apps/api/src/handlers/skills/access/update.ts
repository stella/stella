import { Result } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { changeSkillAccess } from "@/api/lib/agent-skills/grant-store";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";

import { setAccessBody } from "./common";

const updateAccess = createSafeRootHandler(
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
      aggregates: ["agentSkill"],
    },
    description:
      "Lower an existing tier on a team skill you administer. To add or raise access to one skill, review its files in Share. For all team skills, set or change a tier. Take the target from skills.access.list, or set the ID matching granteeType and use null for the unused IDs; for organization both are null. Only organization owners and admins may pass a null skillId, which covers all team skills. A member cannot lower the last admin grant of a skill.",
    body: setAccessBody,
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
            body,
          ),
      ),
    );
    return Result.ok({ success: true });
  },
);

export default updateAccess;
