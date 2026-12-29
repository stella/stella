import { Result } from "better-result";
import { and, desc, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillRevisions } from "@/api/db/schema";
import { loadSkillForCollaboration } from "@/api/lib/agent-skills/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";

const listSkillRevisionsParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "List the recorded revisions of an agent skill, newest first, without " +
    "their bodies. Every body change records one, including the edits that " +
    "accepting a proposal makes.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: listSkillRevisionsParamsSchema,
} satisfies HandlerConfig;

const listSkillRevisions = createSafeRootHandler(
  config,
  async function* ({ memberRole, params, safeDb, session }) {
    const items = yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const skill = await loadSkillForCollaboration(tx, {
          memberRole,
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (skill.isErr()) {
          return Result.err(skill.error);
        }

        const rows = await tx
          .select({
            id: agentSkillRevisions.id,
            revisionNumber: agentSkillRevisions.revisionNumber,
            contentHash: agentSkillRevisions.contentHash,
            createdBy: agentSkillRevisions.createdBy,
            createdAt: agentSkillRevisions.createdAt,
            updatedAt: agentSkillRevisions.updatedAt,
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
          .limit(LIMITS.agentSkillRevisionsPageSizeMax);

        return Result.ok(rows);
      }),
    );

    return Result.ok({ items });
  },
);

export default listSkillRevisions;
