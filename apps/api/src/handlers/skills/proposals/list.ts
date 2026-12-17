import { panic, Result } from "better-result";
import { and, desc, eq } from "drizzle-orm";
import * as v from "valibot";

import { abortableTx } from "@/api/db/safe-db";
import { agentSkillProposals } from "@/api/db/schema";
import { loadVisibleSkill } from "@/api/lib/agent-skills/access";
import { loadLatestSkillRevision } from "@/api/lib/agent-skills/revisions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";

const listSkillProposalsParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the change proposals raised against an agent skill, newest first " +
    "and without their bodies. baseIsCurrent " +
    "reports whether a proposal still branches from the skill's newest " +
    "revision.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: listSkillProposalsParamsSchema,
} satisfies HandlerConfig;

const listSkillProposals = createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session }) {
    const items = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const skill = await loadVisibleSkill(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });

        const latestRevision = await loadLatestSkillRevision(tx, {
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (!latestRevision) {
          panic("agent skill has no revision");
        }

        const rows = await tx
          .select({
            id: agentSkillProposals.id,
            baseRevisionId: agentSkillProposals.baseRevisionId,
            baseSkillUpdatedAt: agentSkillProposals.baseSkillUpdatedAt,
            publishAt: agentSkillProposals.publishAt,
            lawSignalId: agentSkillProposals.lawSignalId,
            summary: agentSkillProposals.summary,
            status: agentSkillProposals.status,
            authorId: agentSkillProposals.authorId,
            reviewerId: agentSkillProposals.reviewerId,
            decidedAt: agentSkillProposals.decidedAt,
            resultRevisionId: agentSkillProposals.resultRevisionId,
            createdAt: agentSkillProposals.createdAt,
            updatedAt: agentSkillProposals.updatedAt,
          })
          .from(agentSkillProposals)
          .where(
            and(
              eq(agentSkillProposals.skillId, params.skillId),
              eq(
                agentSkillProposals.organizationId,
                session.activeOrganizationId,
              ),
            ),
          )
          .orderBy(
            desc(agentSkillProposals.createdAt),
            desc(agentSkillProposals.id),
          )
          .limit(LIMITS.agentSkillProposalsPageSizeMax);

        return rows.map((row) => ({
          id: row.id,
          baseRevisionId: row.baseRevisionId,
          lawSignalId: row.lawSignalId,
          publishAt: row.publishAt,
          baseIsCurrent:
            row.baseRevisionId === latestRevision.id &&
            (row.baseSkillUpdatedAt === null ||
              row.baseSkillUpdatedAt.getTime() === skill.updatedAt.getTime()),
          summary: row.summary,
          status: row.status,
          authorId: row.authorId,
          reviewerId: row.reviewerId,
          decidedAt: row.decidedAt,
          resultRevisionId: row.resultRevisionId,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        }));
      }),
    );

    return Result.ok({ items });
  },
);

export default listSkillProposals;
