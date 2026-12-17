import { panic, Result } from "better-result";
import { and, eq, type SQL } from "drizzle-orm";
import * as v from "valibot";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  SKILL_PROPOSAL_NOT_FOUND_CODE,
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
  SKILL_PROPOSAL_SELF_REVIEW_CODE,
} from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import type { AgentSkillProposalStatus } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  canManageSkill,
  loadVisibleSkill,
} from "@/api/lib/agent-skills/access";
import { prepareSkillCitations } from "@/api/lib/agent-skills/citations";
import { publicationTiming } from "@/api/lib/agent-skills/law-publication-date";
import { publishSkillProposal } from "@/api/lib/agent-skills/publish-proposal";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  assertUnchangedSince,
  expectedUpdatedAtSchema,
} from "@/api/lib/optimistic-concurrency";

const reviewSkillProposalParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
  proposalId: resourceIdSchema("agentSkillProposal"),
});

const reviewSkillProposalBodySchema = v.object({
  decision: v.picklist(["accepted", "rejected", "scheduled"]),
  expectedUpdatedAt: v.optional(expectedUpdatedAtSchema),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Accept, schedule or reject a change proposal for an agent skill that its author " +
    "has submitted for review (status proposed); a draft is a 409. Accepting writes " +
    "the proposed body to the skill and records the revision it produced; " +
    "scheduling publishes a current law proposal on its future effective date. Rejecting leaves the skill untouched. " +
    "Requires the rights to edit the skill itself. Authors cannot approve their own proposals. " +
    "For an outdated ordinary proposal, call skills.proposals.base.update and review the new diff before accepting.",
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
  status: "accepted" | "rejected" | "scheduled";
  resultRevisionId: SafeId<"agentSkillRevision"> | null;
};

type ReviewSkillProposalOutcome = Result<
  ReviewSkillProposalResult,
  HandlerError
>;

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
    case "scheduled":
    case "stale":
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
      resultTx(safeDb, async (tx): Promise<ReviewSkillProposalOutcome> => {
        const loaded = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
          lock: "update",
        });
        if (loaded.isErr()) {
          return Result.err(loaded.error);
        }
        const skill = loaded.value;
        if (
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

        const acquisition = await withAggregateRowQuery({
          aggregate: "agentSkillProposal",
          id: {
            id: params.proposalId,
            skillId: params.skillId,
            organizationId: session.activeOrganizationId,
          },
          tx,
          mode: "update",
          select: (lockTx) => lockTx.select().from(agentSkillProposals),
        });
        const proposal = acquisition.rows.at(0);
        if (!proposal) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: SKILL_PROPOSAL_NOT_FOUND_CODE,
              message: "Proposal not found",
            }),
          );
        }
        const reviewable = requireReviewableStatus(proposal.status);
        if (Result.isError(reviewable)) {
          return Result.err(reviewable.error);
        }

        if (body.decision !== "rejected") {
          const versionConflict = assertUnchangedSince({
            storedUpdatedAt: proposal.updatedAt,
            expectedUpdatedAt: body.expectedUpdatedAt,
            resource: "Proposal",
          });
          if (versionConflict) {
            return Result.err(versionConflict);
          }
        }

        if (body.decision !== "rejected" && proposal.authorId === user.id) {
          return Result.err(
            new HandlerError({
              status: 403,
              code: SKILL_PROPOSAL_SELF_REVIEW_CODE,
              message:
                "You wrote this proposal, so another person who manages the skill must accept it. If you are its only manager, edit the skill directly or delete the proposal.",
            }),
          );
        }
        const decidedAt = new Date();

        const currentRevision = await loadLatestSkillRevision(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        const staleBase = currentRevision?.id !== proposal.baseRevisionId;
        const invalidDate =
          body.decision === "scheduled" &&
          publicationTiming(proposal, decidedAt) !== "future";
        if (body.decision !== "rejected" && staleBase) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
              message:
                proposal.lawSignalId === null
                  ? "Update the proposal to the current version and review its changes before accepting."
                  : "The proposal cannot be published with this base revision or schedule.",
            }),
          );
        }
        if (invalidDate) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
              message:
                proposal.lawSignalId === null
                  ? "This proposal has no future publication date and cannot be scheduled; accept it immediately instead."
                  : "The proposal cannot be published with this base revision or schedule.",
            }),
          );
        }
        if (body.decision !== "accepted") {
          await tx
            .update(agentSkillProposals)
            .set({
              status: body.decision,
              reviewerId: user.id,
              decidedAt,
            })
            .where(eq(agentSkillProposals.id, proposal.id));

          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.REVIEW,
            resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
            resourceId: proposal.id,
            changes: { status: { old: proposal.status, new: body.decision } },
            metadata: { skillId: params.skillId },
          });

          return Result.ok({
            id: proposal.id,
            status: body.decision,
            resultRevisionId: null,
          });
        }

        if (prepared?.body !== proposal.body) {
          return Result.err(
            new HandlerError({
              status: 409,
              code: API_VERSION_CONFLICT_ERROR_CODE,
              message:
                "The proposal changed during review. Read it again before accepting.",
            }),
          );
        }

        return Result.ok(
          await publishSkillProposal(tx, {
            organizationId: session.activeOrganizationId,
            skillId: params.skillId,
            reviewerId: user.id,
            previousBody: skill.body,
            proposal,
            decidedAt,
            prepared,
            recordAuditEvent,
          }),
        );
      }),
    );

    return Result.ok(decided);
  },
);

export default reviewSkillProposal;
