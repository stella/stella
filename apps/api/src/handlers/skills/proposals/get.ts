import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { abortableTx } from "@/api/db/safe-db";
import { agentSkillProposals, agentSkillRevisions } from "@/api/db/schema";
import { loadVisibleSkill } from "@/api/lib/agent-skills/access";
import { publicationTiming } from "@/api/lib/agent-skills/law-publication-date";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { mayReviewSkill } from "@/api/lib/agent-skills/skill-tier";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const getSkillProposalParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
  proposalId: resourceIdSchema("agentSkillProposal"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one change proposal for an agent skill, with its proposed body and " +
    "the body of the revision it branched from, so the two can be diffed.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: getSkillProposalParamsSchema,
} satisfies HandlerConfig;

const getSkillProposal = createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, user, memberRole }) {
    const proposal = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const skill = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });

        const rows = await tx
          .select({
            id: agentSkillProposals.id,
            skillId: agentSkillProposals.skillId,
            baseRevisionId: agentSkillProposals.baseRevisionId,
            baseSkillUpdatedAt: agentSkillProposals.baseSkillUpdatedAt,
            fields: agentSkillProposals.fields,
            files: agentSkillProposals.files,
            lawCountry: agentSkillProposals.lawCountry,
            publishAt: agentSkillProposals.publishAt,
            lawSignalId: agentSkillProposals.lawSignalId,
            body: agentSkillProposals.body,
            summary: agentSkillProposals.summary,
            status: agentSkillProposals.status,
            authorId: agentSkillProposals.authorId,
            reviewerId: agentSkillProposals.reviewerId,
            decidedAt: agentSkillProposals.decidedAt,
            resultRevisionId: agentSkillProposals.resultRevisionId,
            createdAt: agentSkillProposals.createdAt,
            updatedAt: agentSkillProposals.updatedAt,
            baseBody: agentSkillRevisions.body,
          })
          .from(agentSkillProposals)
          .innerJoin(
            agentSkillRevisions,
            eq(agentSkillRevisions.id, agentSkillProposals.baseRevisionId),
          )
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
          .limit(1);

        const row = rows.at(0);
        if (!row) {
          throw new HandlerError({
            status: 404,
            message: "Proposal not found",
          });
        }

        const latest = await loadLatestSkillRevision(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        const baseIsCurrent =
          latest?.id === row.baseRevisionId &&
          (row.baseSkillUpdatedAt === null ||
            row.baseSkillUpdatedAt.getTime() === skill.updatedAt.getTime());
        const canReview = mayReviewSkill({
          skill,
          userId: user.id,
          memberRole,
        });
        const canSchedule =
          canReview &&
          row.authorId !== user.id &&
          baseIsCurrent &&
          row.status === "proposed" &&
          publicationTiming(row, new Date()) === "future";
        return {
          ...row,
          reviewPolicy: skill.reviewPolicy,
          baseIsCurrent,
          canReview,
          canSchedule,
        };
      }),
    );

    return Result.ok(proposal);
  },
);

export default getSkillProposal;
