import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  SKILL_PROPOSAL_NOT_FOUND_CODE,
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
} from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  canManageSkill,
  loadVisibleSkill,
} from "@/api/lib/agent-skills/access";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const updateSkillProposalBaseParamsSchema = v.strictObject({
  skillId: resourceIdSchema("agentSkill"),
  proposalId: resourceIdSchema("agentSkillProposal"),
});

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  body: v.strictObject({ expectedUpdatedAt: expectedUpdatedAtSchema }),
  description:
    "Pass updatedAt from skills.proposals.get as expectedUpdatedAt. On version_conflict, reload and reconcile your edits. " +
    "Move an open change proposal for an agent skill onto the skill's newest " +
    "revision. The proposed body is untouched; its diff is then taken against " +
    "the current skill, so an edit made to the skill after the proposal was " +
    "written that the proposal would undo shows as a deletion. A proposal " +
    "branched from an older revision cannot be accepted until this is done. " +
    "Only the author or someone who may edit the skill can, and only until " +
    "the proposal is decided. Already current is a no-op.",
  permissions: { agentSkill: ["propose"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: updateSkillProposalBaseParamsSchema,
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["agentSkillProposal"],
  },
} satisfies HandlerConfig;

const proposalNotFound = () =>
  new HandlerError({
    status: 404,
    code: SKILL_PROPOSAL_NOT_FOUND_CODE,
    message: "Proposal not found",
  });

const updateSkillProposalBase = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const updated = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const skill = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });

        // Locks the proposal, not the skill: its author may be a member who
        // cannot write the skill row. Reviewing locks the same row, so a
        // decision cannot land between this read and the write.
        const lock = await withAggregateLock({
          aggregate: "agentSkillProposal",
          id: {
            id: params.proposalId,
            skillId: params.skillId,
            organizationId: session.activeOrganizationId,
          },
          mode: "update",
          tx,
        });
        if (lock.status !== "locked") {
          return Result.err(proposalNotFound());
        }

        const rows = await tx
          .select({
            id: agentSkillProposals.id,
            updatedAt: agentSkillProposals.updatedAt,
            decidedAt: agentSkillProposals.decidedAt,
            authorId: agentSkillProposals.authorId,
            baseRevisionId: agentSkillProposals.baseRevisionId,
          })
          .from(agentSkillProposals)
          .where(
            and(
              eq(agentSkillProposals.id, params.proposalId),
              eq(agentSkillProposals.skillId, params.skillId),
            ),
          )
          .limit(1);
        const proposal = rows.at(0);
        if (!proposal) {
          return Result.err(proposalNotFound());
        }

        if (
          proposal.authorId !== user.id &&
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
        const conflict = enforceWritePrecondition({
          type: "updatedAt",
          field: "expectedUpdatedAt",
          storedUpdatedAt: proposal.updatedAt,
          expectedUpdatedAt: body.expectedUpdatedAt,
          resource: "Proposal",
          recovery: "editor",
          terminal: {
            finalizedAt: proposal.decidedAt,
            code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
            message: "Proposal has already been decided",
          },
        });
        if (conflict) {
          return Result.err(conflict);
        }

        const currentRevision = await loadLatestSkillRevision(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (!currentRevision) {
          return panic("agent skill has no revision");
        }
        if (currentRevision.id === proposal.baseRevisionId) {
          return Result.ok({
            id: proposal.id,
            updatedAt: proposal.updatedAt,
            baseRevisionId: currentRevision.id,
          });
        }

        const [written] = await tx
          .update(agentSkillProposals)
          .set({ baseRevisionId: currentRevision.id })
          .where(eq(agentSkillProposals.id, proposal.id))
          .returning({ updatedAt: agentSkillProposals.updatedAt });

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
          resourceId: proposal.id,
          changes: {
            baseRevisionId: {
              old: proposal.baseRevisionId,
              new: currentRevision.id,
            },
          },
          metadata: { skillId: params.skillId },
        });

        return Result.ok({
          id: proposal.id,
          updatedAt: written?.updatedAt ?? panic("Locked proposal disappeared"),
          baseRevisionId: currentRevision.id,
        });
      }),
    );

    return Result.ok(updated);
  },
);

export default updateSkillProposalBase;
