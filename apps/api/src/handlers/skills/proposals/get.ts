import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillProposals, agentSkillRevisions } from "@/api/db/schema";
import {
  loadVisibleSkill,
  skillEditAccess,
} from "@/api/lib/agent-skills/access";
import { publicationTiming } from "@/api/lib/agent-skills/law-publication-date";
import { readLawSuggestionWrittenOn } from "@/api/lib/agent-skills/law-suggestion-status";
import { proposalTakeOver } from "@/api/lib/agent-skills/proposal-take-over";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { readSkillFolder } from "@/api/lib/agent-skills/skill-folder";
import { mayWriteSkill } from "@/api/lib/agent-skills/skill-tier";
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
    "the body of the revision it branched from, so the two can be diffed. " +
    "takeOver says whether skills.update can save its text to the draft; null when you may not edit the skill. " +
    "writtenOn says where a law change suggestion was written; null for any other proposal.",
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
      resultTx(safeDb, async (tx) => {
        const skill = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (skill.isErr()) {
          return Result.err(skill.error);
        }

        const latest = await loadLatestSkillRevision(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        const canReview = mayWriteSkill({
          memberRole,
          skill: skill.value,
          write: "edit",
        });
        const rows = await tx
          .select({
            id: agentSkillProposals.id,
            skillId: agentSkillProposals.skillId,
            baseRevisionId: agentSkillProposals.baseRevisionId,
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
              canReview
                ? undefined
                : and(
                    eq(agentSkillProposals.authorId, user.id),
                    latest
                      ? eq(agentSkillProposals.baseRevisionId, latest.id)
                      : sql`false`,
                  ),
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
          return Result.err(
            new HandlerError({
              status: 404,
              message: "Proposal not found",
            }),
          );
        }

        const baseIsCurrent = latest?.id === row.baseRevisionId;
        const writtenOn =
          row.lawSignalId === null
            ? null
            : await readLawSuggestionWrittenOn(tx, {
                organizationId: session.activeOrganizationId,
                proposalId: row.id,
              });
        const canSchedule =
          canReview &&
          baseIsCurrent &&
          row.status === "proposed" &&
          publicationTiming(row, new Date()) === "future";
        const access = skillEditAccess({ memberRole, skill: skill.value });
        // What the draft holds is told to its editors alone.
        if (access !== "content") {
          return Result.ok({
            ...row,
            baseIsCurrent,
            canReview,
            canSchedule,
            writtenOn,
            takeOver: null,
          });
        }
        const folder = await readSkillFolder(tx, {
          organizationId: session.activeOrganizationId,
          skillId: params.skillId,
          state: "draft",
        });
        return folder.map(({ draft, published }) => ({
          ...row,
          baseIsCurrent,
          canReview,
          canSchedule,
          writtenOn,
          takeOver: proposalTakeOver({
            baseBody: row.baseBody,
            draftBody: draft?.body ?? null,
            proposal: row,
            publishedBody: published.body,
          }),
        }));
      }),
    );

    return Result.ok(proposal);
  },
);

export default getSkillProposal;
