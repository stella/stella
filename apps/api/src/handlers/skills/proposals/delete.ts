import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  canManageSkill,
  loadVisibleSkill,
} from "@/api/lib/agent-skills/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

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
        const loaded = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (loaded.isErr()) {
          return Result.err(loaded.error);
        }
        const skill = loaded.value;

        const rows = await tx
          .select({
            id: agentSkillProposals.id,
            status: agentSkillProposals.status,
            authorId: agentSkillProposals.authorId,
          })
          .from(agentSkillProposals)
          .where(
            and(
              eq(agentSkillProposals.id, params.proposalId),
              eq(agentSkillProposals.skillId, params.skillId),
              eq(
                agentSkillProposals.organizationId,
                session.activeOrganizationId,
              ),
            ),
          )
          .limit(1)
          // Locks the proposal, not the skill: its author may be a member who
          // cannot write the skill row. Deciding locks the same row, so a
          // concurrent decide cannot land between this read and the write.
          .for("update");

        const existing = rows.at(0);
        if (!existing) {
          return Result.err(
            new HandlerError({
              status: 404,
              message: "Proposal not found",
            }),
          );
        }
        if (
          existing.authorId !== user.id &&
          !canManageSkill({
            skill,
            memberRole,
            userId: user.id,
            spends: "update",
          })
        ) {
          return Result.err(
            new HandlerError({ status: 403, message: "Forbidden" }),
          );
        }

        await tx
          .delete(agentSkillProposals)
          .where(eq(agentSkillProposals.id, existing.id));

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
          resourceId: existing.id,
          changes: { status: { old: existing.status, new: null } },
          metadata: { skillId: params.skillId },
        });

        return Result.ok();
      }),
    );

    return Result.ok({ ok: true });
  },
);

export default deleteSkillProposal;
