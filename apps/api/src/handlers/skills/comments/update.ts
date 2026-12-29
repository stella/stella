import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { resultTx } from "@/api/db/safe-db";
import { agentSkillComments } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadSkillForCollaboration } from "@/api/lib/agent-skills/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockSkillComment } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const updateSkillCommentParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
  commentId: resourceIdSchema("agentSkillComment"),
});

const updateSkillCommentBodySchema = v.object({ resolved: v.boolean() });

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Resolve or reopen a comment on an agent skill. Anyone who can see the " +
    "skill can, not only the comment's author.",
  permissions: { agentSkill: ["comment"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  access: "write",
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: updateSkillCommentParamsSchema,
  body: updateSkillCommentBodySchema,
} satisfies HandlerConfig;

const updateSkillComment = createSafeRootHandler(
  config,
  async function* ({
    memberRole,
    body,
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        const existing = await lockSkillComment(tx, {
          organizationId: session.activeOrganizationId,
          skillId: params.skillId,
          commentId: params.commentId,
        });
        const skill = await loadSkillForCollaboration(tx, {
          memberRole,
          skillId: params.skillId,
          organizationId: session.activeOrganizationId,
        });
        if (skill.isErr()) {
          return Result.err(skill.error);
        }

        const resolution = body.resolved
          ? { resolvedAt: new Date(), resolvedBy: user.id }
          : { resolvedAt: null, resolvedBy: null };

        const [changed] = existing
          ? await tx
              .update(agentSkillComments)
              .set(resolution)
              .where(eq(agentSkillComments.id, existing.id))
              .returning({ id: agentSkillComments.id })
          : [];
        if (!existing || !changed) {
          return Result.err(
            new HandlerError({
              status: 404,
              message: "Comment not found",
            }),
          );
        }

        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL_COMMENT,
          resourceId: changed.id,
          changes: {
            resolvedAt: {
              old: existing.resolvedAt,
              new: resolution.resolvedAt,
            },
            resolvedBy: {
              old: existing.resolvedBy,
              new: resolution.resolvedBy,
            },
          },
          metadata: { skillId: params.skillId },
        });

        return Result.ok();
      }),
    );

    return Result.ok({ id: params.commentId });
  },
);

export default updateSkillComment;
