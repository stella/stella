import { and, eq } from "drizzle-orm";

import type { SKILL_PROPOSAL_NOT_FOUND_CODE } from "@stll/api-contract";

import { abortTransaction } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { loadVisibleSkill } from "@/api/lib/agent-skills/access";
import { mayEditSkill } from "@/api/lib/agent-skills/skill-tier";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

// Check access before revealing whether the proposal version has changed.
export const authorizeProposalWrite = async ({
  tx,
  params,
  organizationId,
  memberRole,
  userId,
  notFoundCode,
}: {
  tx: Transaction;
  params: {
    skillId: SafeId<"agentSkill">;
    proposalId: SafeId<"agentSkillProposal">;
  };
  organizationId: SafeId<"organization">;
  memberRole: AuthorizedMemberRole;
  userId: SafeId<"user">;
  notFoundCode: "not_found" | typeof SKILL_PROPOSAL_NOT_FOUND_CODE;
}) => {
  const visible = await loadVisibleSkill(tx, {
    skillId: params.skillId,
    organizationId,
  });
  if (
    visible.reviewPolicy === "second_admin" ||
    !mayEditSkill({
      skill: visible,
      memberRole,
      userId,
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
      abortTransaction(
        new HandlerError({
          status: 404,
          code: notFoundCode,
          message: "Proposal not found",
        }),
      );
    }
    if (proposal.authorId !== userId) {
      abortTransaction(new HandlerError({ status: 403, message: "Forbidden" }));
    }
    return visible;
  }
  // A view-tier author may edit their own draft, but cannot lock the
  // parent through RLS. Lock it before spending manager authority.
  return await loadVisibleSkill(tx, {
    skillId: params.skillId,
    organizationId,
    lock: "update",
  });
};
