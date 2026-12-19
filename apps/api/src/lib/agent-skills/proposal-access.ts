import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { SKILL_PROPOSAL_NOT_FOUND_CODE } from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  canManageSkill,
  loadVisibleSkill,
} from "@/api/lib/agent-skills/access";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type LoadWritableProposalOptions = {
  skillId: SafeId<"agentSkill">;
  proposalId: SafeId<"agentSkillProposal">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  memberRole: AuthorizedMemberRole;
};

/** The one answer for a proposal, or its skill, the caller cannot reach. */
export const proposalNotFound = () =>
  new HandlerError({
    status: 404,
    code: SKILL_PROPOSAL_NOT_FOUND_CODE,
    message: "Proposal not found",
  });

/**
 * The proposal its author or a manager of the skill may change, locked for
 * the write: `SKILL_PROPOSAL_NOT_FOUND_CODE` when the skill or the proposal is
 * not visible, 403 when the caller is neither. The lock reads only what a
 * deletion needs: the id, the status it audits, the author it authorizes.
 */
export const loadWritableProposal = async (
  tx: Transaction,
  {
    skillId,
    proposalId,
    organizationId,
    userId,
    memberRole,
  }: LoadWritableProposalOptions,
) => {
  const loaded = await loadVisibleSkill(tx, { skillId, organizationId });
  // Its only refusal: a skill the caller cannot see hides its proposals too.
  if (loaded.isErr()) {
    return Result.err(proposalNotFound());
  }

  const rows = await tx
    .select({
      id: agentSkillProposals.id,
      status: agentSkillProposals.status,
      authorId: agentSkillProposals.authorId,
    })
    .from(agentSkillProposals)
    .where(
      and(
        eq(agentSkillProposals.id, proposalId),
        eq(agentSkillProposals.skillId, skillId),
        eq(agentSkillProposals.organizationId, organizationId),
      ),
    )
    .limit(1)
    // Locks the proposal, not the skill: its author may be a member who
    // cannot write the skill row. Deciding locks the same row, so a
    // concurrent decide cannot land between this read and the write.
    .for("update");

  const proposal = rows.at(0);
  if (!proposal) {
    return Result.err(proposalNotFound());
  }
  if (
    proposal.authorId !== userId &&
    !canManageSkill({
      skill: loaded.value,
      memberRole,
      userId,
      spends: "update",
    })
  ) {
    return Result.err(new HandlerError({ status: 403, message: "Forbidden" }));
  }
  return Result.ok(proposal);
};

type AuthorizeProposalWriteOptions = {
  safeDb: SafeDb;
  params: {
    skillId: SafeId<"agentSkill">;
    proposalId: SafeId<"agentSkillProposal">;
  };
  organizationId: SafeId<"organization">;
  memberRole: AuthorizedMemberRole;
  userId: SafeId<"user">;
};

/**
 * The visible skill, once the caller may write the proposal: a manager of the
 * skill, or the proposal's author. Its own transaction, before the edit's
 * locked read, so access is checked before revealing whether the proposal
 * version has changed. Refuses as `loadWritableProposal` does.
 */
export const authorizeProposalWrite = async ({
  safeDb,
  params,
  organizationId,
  memberRole,
  userId,
}: AuthorizeProposalWriteOptions) =>
  await resultTx(safeDb, async (tx) => {
    const visible = await loadVisibleSkill(tx, {
      skillId: params.skillId,
      organizationId,
    });
    // Its only refusal: a skill the caller cannot see hides its proposals too.
    if (visible.isErr()) {
      return Result.err(proposalNotFound());
    }
    if (
      !canManageSkill({
        skill: visible.value,
        memberRole,
        userId,
        spends: "update",
      })
    ) {
      const [proposal] = await tx
        .select({ authorId: agentSkillProposals.authorId })
        .from(agentSkillProposals)
        .where(
          and(
            eq(agentSkillProposals.id, params.proposalId),
            eq(agentSkillProposals.skillId, params.skillId),
            eq(agentSkillProposals.organizationId, organizationId),
          ),
        )
        .limit(1);
      if (!proposal) {
        return Result.err(proposalNotFound());
      }
      if (proposal.authorId !== userId) {
        return Result.err(
          new HandlerError({ status: 403, message: "Forbidden" }),
        );
      }
    }
    return Result.ok(visible.value);
  });
