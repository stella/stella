import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillRevisions } from "@/api/db/schema";
import { toAgentSkillRevisionResponse } from "@/api/handlers/skills/response";
import { loadSkillForCollaboration } from "@/api/lib/agent-skills/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const getSkillRevisionParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
  revisionId: resourceIdSchema("agentSkillRevision"),
});

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read one recorded revision of an agent skill in full, including the " +
    "instruction body as it stood at that point.",
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: getSkillRevisionParamsSchema,
} satisfies HandlerConfig;

const getSkillRevision = createSafeRootHandler(
  config,
  async function* ({ memberRole, params, safeDb, session }) {
    const revision = yield* Result.await(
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
            skillId: agentSkillRevisions.skillId,
            revisionNumber: agentSkillRevisions.revisionNumber,
            body: agentSkillRevisions.body,
            contentHash: agentSkillRevisions.contentHash,
            createdBy: agentSkillRevisions.createdBy,
            createdAt: agentSkillRevisions.createdAt,
            updatedAt: agentSkillRevisions.updatedAt,
          })
          .from(agentSkillRevisions)
          .where(
            and(
              eq(agentSkillRevisions.id, params.revisionId),
              eq(agentSkillRevisions.skillId, params.skillId),
              eq(
                agentSkillRevisions.organizationId,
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
              message: "Revision not found",
            }),
          );
        }

        return Result.ok(row);
      }),
    );

    return Result.ok(toAgentSkillRevisionResponse(revision));
  },
);

export default getSkillRevision;
