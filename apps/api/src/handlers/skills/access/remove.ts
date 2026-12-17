import { Result } from "better-result";

import { abortableTx } from "@/api/db/safe-db";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { removeSkillAccess } from "@/api/lib/agent-skills/grant-store";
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
      type: "independent",
      reason:
        "Only the grant identified by organization, scope and grantee is removed in the authorizing transaction.",
    },
    description:
      "Remove one grant for a team skill you administer. Pass only skillId, granteeType, granteeGroupId and granteeUserId from skills.access.list, retaining null IDs. Only organization owners and admins may remove a grant with null skillId, which covers all team skills. Other grants can still give access.",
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
    return Result.ok(
      yield* Result.await(
        abortableTx(
          safeDb,
          async (tx) =>
            await removeSkillAccess(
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
      ),
    );
  },
);

export default removeAccess;
