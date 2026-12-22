import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  loadWritableProposal,
  proposalNotFound,
} from "@/api/lib/agent-skills/proposal-access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";

const deleteSkillProposalParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
  proposalId: resourceIdSchema("agentSkillProposal"),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Delete a change proposal for an agent skill, along with the comments " +
    "anchored to it. The skill and its revisions are untouched. Only the " +
    "author or someone who may edit the skill can.",
  permissions: { agentSkill: ["propose"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: deleteSkillProposalParamsSchema,
} satisfies HandlerConfig;

const deleteSkillProposal = createSafeRootHandler(
  config,
  async function* ({
    memberRole,
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const loaded = await loadWritableProposal(tx, {
          skillId: params.skillId,
          proposalId: params.proposalId,
          organizationId: session.activeOrganizationId,
          userId: user.id,
          memberRole,
        });
        if (loaded.isErr()) {
          return Result.err(loaded.error);
        }

        const [deleted] = await tx
          .delete(agentSkillProposals)
          .where(
            and(
              eq(
                agentSkillProposals.organizationId,
                session.activeOrganizationId,
              ),
              eq(agentSkillProposals.skillId, params.skillId),
              eq(agentSkillProposals.id, loaded.value.id),
            ),
          )
          .returning({
            id: agentSkillProposals.id,
            status: agentSkillProposals.status,
          });
        if (!deleted) {
          return Result.err(proposalNotFound());
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
          resourceId: deleted.id,
          changes: { status: { old: deleted.status, new: null } },
          metadata: { skillId: params.skillId },
        });

        return Result.ok();
      }),
    );

    return Result.ok({ ok: true });
  },
);

export default deleteSkillProposal;
