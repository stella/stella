import { panic, Result } from "better-result";
import { and, eq, type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
} from "@stll/api-contract";

import { abortableTx } from "@/api/db/safe-db";
import { agentSkillProposals, agentSkills } from "@/api/db/schema";
import type { AgentSkillProposalStatus } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  canManageSkill,
  loadVisibleSkill,
} from "@/api/lib/agent-skills/access";
import { auditedSkillBody } from "@/api/lib/agent-skills/audited-body";
import {
  prepareSkillCitations,
  rewriteSkillCitations,
} from "@/api/lib/agent-skills/citations";
import { skillContentHashAfter } from "@/api/lib/agent-skills/content-hash";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const reviewSkillProposalParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
  proposalId: resourceIdSchema("agentSkillProposal"),
});

const reviewSkillProposalBodySchema = v.object({
  decision: v.picklist(["accepted", "rejected"]),
  allowStale: v.optional(v.boolean()),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Accept or reject a change proposal for an agent skill that its author " +
    "has submitted for review (status proposed); a draft is a 409. Accepting writes " +
    "the proposed body to the skill and records the revision it produced; " +
    "rejecting leaves the skill untouched. Either way the decision is final. " +
    "Requires the rights to edit the skill itself.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: reviewSkillProposalParamsSchema,
  body: reviewSkillProposalBodySchema,
} satisfies HandlerConfig;

type ReviewSkillProposalResult = {
  id: SafeId<"agentSkillProposal">;
  status: "accepted" | "rejected";
  resultRevisionId: SafeId<"agentSkillRevision"> | null;
};

/** Only a proposal its author submitted for review can be decided. */
const requireReviewableStatus = (
  status: AgentSkillProposalStatus,
): Result<void, HandlerError> => {
  switch (status) {
    case "proposed":
      return Result.ok(undefined);
    case "draft":
      return Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.notSubmitted,
          message:
            "Proposal is still a draft; its author must submit it for review first",
        }),
      );
    case "accepted":
    case "rejected":
      return Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
          message: "Proposal has already been decided",
        }),
      );
    default: {
      status satisfies never;
      return panic(`Unhandled proposal status: ${String(status)}`);
    }
  }
};

const readSubmittedBody = async (
  tx: Transaction,
  identity: SQL | undefined,
) => {
  const [row] = await tx
    .select({ body: agentSkillProposals.body })
    .from(agentSkillProposals)
    .where(and(identity, eq(agentSkillProposals.status, "proposed")))
    .limit(1);
  return row;
};

const reviewSkillProposal = createSafeRootHandler(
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
    const identity = and(
      eq(agentSkillProposals.id, params.proposalId),
      eq(agentSkillProposals.skillId, params.skillId),
      eq(agentSkillProposals.organizationId, session.activeOrganizationId),
    );
    // The corpus AST lives outside Postgres. Read it before taking either
    // write lock, then compare the exact proposal under those locks.
    const candidate =
      body.decision === "accepted"
        ? yield* Result.await(
            safeDb(async (tx) => await readSubmittedBody(tx, identity)),
          )
        : undefined;
    const prepared =
      candidate === undefined
        ? undefined
        : await prepareSkillCitations(candidate.body);

    const decided = yield* Result.await(
      abortableTx(safeDb, async (tx): Promise<ReviewSkillProposalResult> => {
        const skill = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
          lock: "update",
        });
        if (
          !canManageSkill({
            skill,
            memberRole,
            userId: user.id,
            spends: "update",
          })
        ) {
          throw new HandlerError({ status: 403, message: "Forbidden" });
        }

        const rows = await tx
          .select({
            id: agentSkillProposals.id,
            body: agentSkillProposals.body,
            status: agentSkillProposals.status,
            baseRevisionId: agentSkillProposals.baseRevisionId,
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
          // Serializes with the author editing or withdrawing the proposal,
          // which locks this row rather than the skill.
          .for("update");

        const proposal = rows.at(0);
        if (!proposal) {
          throw new HandlerError({
            status: 404,
            message: "Proposal not found",
          });
        }
        const reviewable = requireReviewableStatus(proposal.status);
        if (Result.isError(reviewable)) {
          throw reviewable.error;
        }

        const decidedAt = new Date();

        if (body.decision === "rejected") {
          await tx
            .update(agentSkillProposals)
            .set({
              status: "rejected",
              reviewerId: user.id,
              decidedAt,
            })
            .where(eq(agentSkillProposals.id, proposal.id));

          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.REVIEW,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
            resourceId: proposal.id,
            changes: { status: { old: proposal.status, new: "rejected" } },
            metadata: { skillId: params.skillId },
          });

          return {
            id: proposal.id,
            status: "rejected",
            resultRevisionId: null,
          };
        }

        if (prepared?.body !== proposal.body) {
          throw new HandlerError({
            status: 409,
            code: API_VERSION_CONFLICT_ERROR_CODE,
            message:
              "The proposal changed during review. Read it again before accepting.",
          });
        }

        const currentRevision = await loadLatestSkillRevision(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (
          currentRevision !== undefined &&
          currentRevision.id !== proposal.baseRevisionId &&
          body.allowStale !== true
        ) {
          throw new HandlerError({
            status: 409,
            code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
            message:
              "The skill changed since this proposal was written; pass allowStale to accept it anyway",
          });
        }
        // The revision trigger coalesces consecutive saves by the same author;
        // an accepted proposal must land as its own revision so it can be
        // linked back as the result.
        await tx.execute(
          sql`SET LOCAL app.agent_skill_revision_mode = 'isolated'`,
        );

        await tx
          .update(agentSkills)
          .set({
            body: proposal.body,
            contentHash: await skillContentHashAfter(tx, {
              skillId: params.skillId,
              patch: { body: proposal.body },
            }),
            updatedBy: user.id,
          })
          .where(
            and(
              eq(agentSkills.id, params.skillId),
              eq(agentSkills.organizationId, session.activeOrganizationId),
            ),
          );

        if (proposal.body !== skill.body) {
          await rewriteSkillCitations(tx, {
            organizationId: session.activeOrganizationId,
            skillId: params.skillId,
            prepared,
          });
        }
        const resultRevision = await loadLatestSkillRevision(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (!resultRevision) {
          panic("agent skill has no revision");
        }

        await tx
          .update(agentSkillProposals)
          .set({
            status: "accepted",
            reviewerId: user.id,
            decidedAt,
            resultRevisionId: resultRevision.id,
          })
          .where(eq(agentSkillProposals.id, proposal.id));

        await recordAuditEvent(tx, [
          {
            action: AUDIT_ACTION.REVIEW,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
            resourceId: proposal.id,
            changes: { status: { old: proposal.status, new: "accepted" } },
            metadata: {
              skillId: params.skillId,
              resultRevisionId: resultRevision.id,
            },
          },
          {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
            resourceId: params.skillId,
            changes: {
              body: {
                old: auditedSkillBody(skill.body),
                new: auditedSkillBody(proposal.body),
              },
            },
            metadata: {
              proposalId: proposal.id,
              resultRevisionId: resultRevision.id,
            },
          },
        ]);

        return {
          id: proposal.id,
          status: "accepted",
          resultRevisionId: resultRevision.id,
        };
      }),
    );

    return Result.ok(decided);
  },
);

export default reviewSkillProposal;
