import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SKILL_PROPOSAL_NOT_FOUND_CODE } from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import {
  canManageSkill,
  loadVisibleSkill,
} from "@/api/lib/agent-skills/access";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

// Check access before revealing whether the proposal version has changed.
export const authorizeProposalWrite = async ({
  safeDb,
  params,
  organizationId,
  memberRole,
  userId,
  notFoundCode,
}: {
  safeDb: SafeDb;
  params: {
    skillId: SafeId<"agentSkill">;
    proposalId: SafeId<"agentSkillProposal">;
  };
  organizationId: SafeId<"organization">;
  memberRole: AuthorizedMemberRole;
  userId: SafeId<"user">;
  notFoundCode: "not_found" | typeof SKILL_PROPOSAL_NOT_FOUND_CODE;
}) =>
  await resultTx(safeDb, async (tx) => {
    const visible = await loadVisibleSkill(tx, {
      skillId: params.skillId,
      organizationId,
    });
    if (visible.isErr()) {
      return Result.err(visible.error);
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
        return Result.err(
          new HandlerError({
            status: 404,
            code: notFoundCode,
            message: "Proposal not found",
          }),
        );
      }
      if (proposal.authorId !== userId) {
        return Result.err(
          new HandlerError({ status: 403, message: "Forbidden" }),
        );
      }
    }
    return Result.ok(visible.value);
  });
