import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { SKILL_PACKAGE_SKILL_NOT_FOUND_CODE } from "@stll/api-contract";

import { resultTx } from "@/api/db/safe-db";
import { agentSkills } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import { canManageSkill } from "@/api/lib/agent-skills/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { announceSignalSetChanged } from "@/api/lib/resource-realtime";
import { deleteOwnTestsOfSkill } from "@/api/lib/skill-blind-tests/store";

const deleteSkillParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Permanently delete an agent skill from the organization, with every " +
    "resource file attached to it. Team skills may only be deleted by an admin " +
    "or owner and private skills only by their author; bundled skills, which " +
    "cannot be edited, can still be deleted here.",
  permissions: { agentSkill: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: deleteSkillParamsSchema,
} satisfies HandlerConfig;

const deleteSkill = createSafeRootHandler(
  config,
  async function* ({
    memberRole,
    params,
    safeDb,
    session,
    user,
    recordAuditEvent,
  }) {
    yield* Result.await(
      loadManagedSkill({
        safeDb,
        skillId: params.skillId,
        organizationId: session.activeOrganizationId,
        memberRole,
        userId: user.id,
        action: "delete",
      }),
    );

    yield* Result.await(
      resultTx(safeDb, async (tx) => {
        // Before the skill: its deletion clears the tests' reference to it.
        await deleteOwnTestsOfSkill(
          tx,
          {
            organizationId: session.activeOrganizationId,
            skillId: params.skillId,
            userId: user.id,
          },
          recordAuditEvent,
        );
        // The preflight explains a refusal. The delete must still authorize
        // and audit the row it actually removes after a concurrent edit.
        const [deleted] = await tx
          .delete(agentSkills)
          .where(
            and(
              eq(agentSkills.id, params.skillId),
              eq(agentSkills.organizationId, session.activeOrganizationId),
              canManageSkill({ type: "query", memberRole, spends: "delete" }),
            ),
          )
          .returning({
            id: agentSkills.id,
            scope: agentSkills.scope,
            slug: agentSkills.slug,
          });
        if (!deleted) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: SKILL_PACKAGE_SKILL_NOT_FOUND_CODE,
              message: "Skill not found",
            }),
          );
        }
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.DELETE,
          resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
          resourceId: deleted.id,
          changes: {
            deleted: {
              old: { scope: deleted.scope, slug: deleted.slug },
              new: null,
            },
          },
        });
        return Result.ok();
      }),
    );

    // A law signal shows only while its skill does.
    announceSignalSetChanged(session.activeOrganizationId);
    return Result.ok({ id: params.skillId });
  },
);

export default deleteSkill;
