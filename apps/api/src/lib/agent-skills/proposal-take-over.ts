import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  SKILL_PROPOSAL_REVIEW_REFUSAL_CODE,
  SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE,
} from "@stll/api-contract";

import {
  agentSkillProposals,
  type AgentSkillProposalStatus,
  agentSkillRevisions,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { proposalNotFound } from "@/api/lib/agent-skills/proposal-access";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { assertUnchangedSince } from "@/api/lib/optimistic-concurrency";

/** Whether the text of a proposal can go into the skill's draft. */
export type ProposalTakeOver =
  | "available"
  /** The instructions the editors work on are the proposed ones. */
  | "taken"
  /** The proposal changes nothing. */
  | "unchanged"
  /** The draft holds other instructions than the proposal started from. */
  | "draft_changed"
  /** Other instructions were published since the proposal started. */
  | "base_changed"
  | "decided"
  /** Published on its own date, with the law it follows. */
  | "law_change";

type ProposalTakeOverInput = {
  baseBody: string;
  /** The instructions in the draft; null when it changes none. */
  draftBody: string | null;
  proposal: {
    body: string;
    lawSignalId: SafeId<"signal"> | null;
    status: AgentSkillProposalStatus;
  };
  publishedBody: string;
};

export const proposalTakeOver = ({
  baseBody,
  draftBody,
  proposal,
  publishedBody,
}: ProposalTakeOverInput): ProposalTakeOver => {
  if (proposal.status !== "draft" && proposal.status !== "proposed") {
    return "decided";
  }
  if (proposal.lawSignalId !== null) {
    return "law_change";
  }
  if (proposal.body === baseBody) {
    return "unchanged";
  }
  const current = draftBody ?? publishedBody;
  if (current === proposal.body) {
    return "taken";
  }
  if (current === baseBody) {
    return "available";
  }
  return draftBody === null ? "base_changed" : "draft_changed";
};

type ReadProposalToTakeOptions = {
  expectedUpdatedAt: string;
  organizationId: SafeId<"organization">;
  proposalId: SafeId<"agentSkillProposal">;
  skillId: SafeId<"agentSkill">;
};

export type ProposalToTake = Pick<
  typeof agentSkillProposals.$inferSelect,
  "body" | "lawSignalId" | "status" | "updatedAt"
> & { baseBody: string };

/** The proposal as the caller read it, with the text it started from. */
export const readProposalToTake = async (
  tx: Transaction,
  {
    expectedUpdatedAt,
    organizationId,
    proposalId,
    skillId,
  }: ReadProposalToTakeOptions,
): Promise<Result<ProposalToTake, HandlerError>> => {
  const [row] = await tx
    .select({
      baseBody: agentSkillRevisions.body,
      body: agentSkillProposals.body,
      lawSignalId: agentSkillProposals.lawSignalId,
      status: agentSkillProposals.status,
      updatedAt: agentSkillProposals.updatedAt,
    })
    .from(agentSkillProposals)
    .innerJoin(
      agentSkillRevisions,
      eq(agentSkillRevisions.id, agentSkillProposals.baseRevisionId),
    )
    .where(
      and(
        eq(agentSkillProposals.id, proposalId),
        eq(agentSkillProposals.skillId, skillId),
        eq(agentSkillProposals.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (row === undefined) {
    return Result.err(proposalNotFound());
  }
  const conflict = assertUnchangedSince({
    storedUpdatedAt: row.updatedAt,
    expectedUpdatedAt,
    resource: "Proposal",
  });
  return conflict ? Result.err(conflict) : Result.ok(row);
};

/** Refuses whatever would replace instructions the proposal never saw. */
export const requireTakeOver = (
  input: ProposalTakeOverInput,
): Result<void, HandlerError> => {
  const state = proposalTakeOver(input);
  switch (state) {
    case "available":
    case "taken":
      return Result.ok(undefined);
    case "unchanged":
      return Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE.unchanged,
          message: "The proposal changes nothing yet.",
          hint: "Edit the proposal first.",
        }),
      );
    case "draft_changed":
      return Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.draftChanged,
          message:
            "The draft already holds other instructions than the proposal started from.",
          hint: "Publish or discard the draft first.",
        }),
      );
    case "base_changed":
      return Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.baseChanged,
          message:
            "The skill's instructions changed since the proposal started.",
          hint: "Call skills.proposals.base.update and review the new diff first.",
        }),
      );
    case "decided":
      return Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_PROPOSAL_REVIEW_REFUSAL_CODE.alreadyDecided,
          message: "Proposal has already been decided",
        }),
      );
    case "law_change":
      return Result.err(
        new HandlerError({
          status: 409,
          code: SKILL_PROPOSAL_TAKE_OVER_REFUSAL_CODE.lawChange,
          message: "A law change proposal does not go into the draft.",
          hint: "Accept, schedule or reject it with skills.proposals.review.",
        }),
      );
    default:
      state satisfies never;
      return panic("Unhandled proposal take-over state");
  }
};
