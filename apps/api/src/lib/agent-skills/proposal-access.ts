import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { SKILL_PROPOSAL_NOT_FOUND_CODE } from "@stll/api-contract";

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

/**
 * The proposal its author or a manager of the skill may change, locked for
 * the write: 404 when the skill or the proposal is not visible, 403 when the
 * caller is neither.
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
  if (loaded.isErr()) {
    return Result.err(loaded.error);
  }

  const rows = await tx
    .select({
      id: agentSkillProposals.id,
      body: agentSkillProposals.body,
      summary: agentSkillProposals.summary,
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
    return Result.err(
      new HandlerError({
        status: 404,
        code: SKILL_PROPOSAL_NOT_FOUND_CODE,
        message: "Proposal not found",
      }),
    );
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
