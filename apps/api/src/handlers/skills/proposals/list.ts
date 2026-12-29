import { panic, Result } from "better-result";
import { and, desc, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import {
  agentSkillProposals,
  agentSkillRevisions,
  agentSkills,
} from "@/api/db/schema";
import { skillNotFound } from "@/api/lib/agent-skills/skill-folder";
import {
  callerSkillTier,
  mayWriteSkill,
} from "@/api/lib/agent-skills/skill-tier";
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
  async function* ({ params, safeDb, session, user, memberRole }) {
    const items = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // A delete cascades to revisions. Read both in one snapshot, keeping
        // a visible skill with a missing revision distinct from a missing skill.
        const latest = tx
          .select({
            id: agentSkillRevisions.id,
            skillId: agentSkillRevisions.skillId,
          })
          .from(agentSkillRevisions)
          .where(
            and(
              eq(agentSkillRevisions.skillId, params.skillId),
              eq(
                agentSkillRevisions.organizationId,
                session.activeOrganizationId,
              ),
            ),
          )
          .orderBy(desc(agentSkillRevisions.revisionNumber))
          .limit(1)
          .as("latest");
        const [skill] = await tx
          .select({
            tier: callerSkillTier,
            latestRevision: { skillId: latest.skillId, id: latest.id },
          })
          .from(agentSkills)
          .leftJoin(latest, eq(latest.skillId, agentSkills.id))
          .where(
            and(
              eq(agentSkills.id, params.skillId),
              eq(agentSkills.organizationId, session.activeOrganizationId),
            ),
          );
        if (!skill) {
          return Result.err(skillNotFound());
        }

        const { latestRevision } = skill;
        if (!latestRevision) {
          panic("agent skill has no revision");
        }

        const canReview = mayWriteSkill({
          memberRole,
          skill,
          write: "edit",
        });
        const rows = await tx
          .select({
            id: agentSkillProposals.id,
            baseRevisionId: agentSkillProposals.baseRevisionId,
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
              canReview
                ? undefined
                : and(
                    eq(agentSkillProposals.authorId, user.id),
                    eq(agentSkillProposals.baseRevisionId, latestRevision.id),
                  ),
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

        return Result.ok(
          rows.map((row) => ({
            id: row.id,
            baseRevisionId: row.baseRevisionId,
            lawSignalId: row.lawSignalId,
            publishAt: row.publishAt,
            baseIsCurrent: row.baseRevisionId === latestRevision.id,
            summary: row.summary,
            status: row.status,
            authorId: row.authorId,
            reviewerId: row.reviewerId,
            decidedAt: row.decidedAt,
            resultRevisionId: row.resultRevisionId,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          })),
        );
      }),
    );

    return Result.ok({ items });
  },
);

export default listSkillProposals;
