import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";
import { SKILL_PACKAGE_LIMITS } from "@stll/skills/format";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { agentSkillResources } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import {
  lockSkillForResourceWrite,
  refreshSkillContentHash,
} from "@/api/lib/agent-skills/content-hash";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { skillConflict } from "@/api/lib/agent-skills/write-base";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";

const deleteSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const pathSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(SKILL_PACKAGE_LIMITS.resourcePathMaxChars),
);
const deleteSkillResourceBodySchema = v.union([
  v.strictObject({
    expectedUpdatedAt: expectedUpdatedAtSchema,
    path: pathSchema,
  }),
  v.strictObject({
    expectedUpdatedAt: expectedUpdatedAtSchema,
    paths: v.pipe(
      v.array(pathSchema),
      v.minLength(1),
      v.maxLength(SKILL_PACKAGE_LIMITS.resourcesPerSkillMax),
    ),
  }),
]);

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Pass updatedAt from skills.get as expectedUpdatedAt. On version_conflict, reload and reconcile your edits. " +
    "Delete one resource by path or a batch by paths in one save. The " +
    "skill and its other resources are untouched. Bundled skills are read-only " +
    "and are refused.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: deleteSkillResourceParamsSchema,
  body: deleteSkillResourceBodySchema,
} satisfies HandlerConfig;

const deleteSkillResource = createSafeRootHandler(
  config,
  async function* ({
    body,
    memberRole,
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const paths = "paths" in body ? body.paths : [body.path];
    if (new Set(paths).size !== paths.length) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: SKILL_RESOURCE_REFUSAL_CODE.pathInvalid,
          message: "Duplicate resource paths",
        }),
      );
    }
    const skill = yield* Result.await(
      loadManagedSkill({
        safeDb,
        skillId: params.skillId,
        expectedUpdatedAt: body.expectedUpdatedAt,
        organizationId: session.activeOrganizationId,
        memberRole,
        userId: user.id,
        action: "edit",
      }),
    );
    yield* requireEditableSkillOrigin(skill.origin);

    const updatedAt = yield* Result.await(
      abortableTx(
        safeDb,
        async (tx) =>
          await withAggregateSavepoint(tx, async (innerTx) => {
            const lockedSkill = await lockSkillForResourceWrite(
              innerTx,
              params.skillId,
            );
            const conflict = skillConflict(
              lockedSkill.updatedAt,
              body.expectedUpdatedAt,
            );
            if (conflict) {
              abortTransaction(conflict);
            }

            const deleted = await innerTx
              .delete(agentSkillResources)
              .where(
                and(
                  eq(agentSkillResources.skillId, params.skillId),
                  inArray(agentSkillResources.path, paths),
                ),
              )
              .returning({
                path: agentSkillResources.path,
                sizeBytes: agentSkillResources.sizeBytes,
              });
            if (deleted.length !== paths.length) {
              abortTransaction(
                new HandlerError({
                  status: 404,
                  message: "Resource not found",
                }),
              );
            }
            const nextBase = await refreshSkillContentHash(
              innerTx,
              lockedSkill,
              user.id,
            );

            await recordAuditEvent(innerTx, {
              action: AUDIT_ACTION.DELETE,
              resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
              resourceId: params.skillId,
              changes: {
                resource: {
                  old: deleted.length === 1 ? deleted[0] : deleted,
                  new: null,
                },
              },
              metadata: {
                slug: skill.slug,
                ...(deleted.length === 1
                  ? { path: deleted[0]?.path }
                  : { paths }),
              },
            });
            return nextBase;
          }),
      ),
    );

    return Result.ok({ updatedAt, ok: true });
  },
);

export default deleteSkillResource;
