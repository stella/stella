import { Result } from "better-result";

import { abortableTx } from "@/api/db/safe-db";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { setSkillAccess } from "@/api/lib/agent-skills/grant-store";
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
      aggregates: ["skillReviewPolicyCapacity", "agentSkill"],
    },
    description:
      "For a team skill you administer, send only skillId and reviewPolicy (direct or second_admin) to set review rules, or send a grant. A second decision requires two eligible skill admins. Organization owners and admins can pass null for skillId to cover all team skills. Set the ID matching granteeType and use null for unused IDs. For organization, both IDs must be null. Use skills.access.list to see existing grants.",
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
    return Result.ok(
      yield* Result.await(
        abortableTx(
          safeDb,
          async (tx) =>
            await setSkillAccess(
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

export default updateAccess;
