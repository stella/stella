import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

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

const deleteSkillResourceBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Pass updatedAt from skills.get as expectedUpdatedAt. On version_conflict, reload and reconcile your edits. " +
    "Delete one resource file from an agent skill, addressed by its path; the " +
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
    const read = async () =>
      await loadManagedSkill({
        safeDb,
        skillId: params.skillId,
        expectedUpdatedAt: body.expectedUpdatedAt,
        organizationId: session.activeOrganizationId,
        memberRole,
        userId: user.id,
        action: "edit",
      });
    const skill = yield* Result.await(read());
    yield* requireEditableSkillOrigin(skill.origin);

    const existingRows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: agentSkillResources.id,
            path: agentSkillResources.path,
            sizeBytes: agentSkillResources.sizeBytes,
          })
          .from(agentSkillResources)
          .where(
            and(
              eq(agentSkillResources.skillId, params.skillId),
              eq(agentSkillResources.path, body.path),
            ),
          )
          .limit(1),
      ),
    );
    const existing = existingRows.at(0);
    if (!existing) {
      // A concurrent edit can change the path or file count after the first read.
      yield* Result.await(read());
      return Result.err(
        new HandlerError({ status: 404, message: "Resource not found" }),
      );
    }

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

            await innerTx
              .delete(agentSkillResources)
              .where(eq(agentSkillResources.id, existing.id));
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
                  old: {
                    path: existing.path,
                    sizeBytes: existing.sizeBytes,
                  },
                  new: null,
                },
              },
              metadata: { slug: skill.slug, path: existing.path },
            });
            return nextBase;
          }),
      ),
    );

    return Result.ok({ updatedAt, ok: true });
  },
);

export default deleteSkillResource;
