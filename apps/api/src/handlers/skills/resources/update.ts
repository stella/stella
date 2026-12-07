import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { agentSkillResources } from "@/api/db/schema";
import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import {
  lockSkillForResourceWrite,
  refreshSkillContentHash,
} from "@/api/lib/agent-skills/content-hash";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const updateSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const updateSkillResourceBodySchema = v.object({
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  content: v.pipe(v.string(), v.maxLength(LIMITS.agentSkillResourceMaxChars)),
});

const config = {
  effect: "write",
  contract: "replace",
  precondition: {
    type: "deferred",
    baselineId: "apps/api/src/handlers/skills/resources/update.ts",
  },
  description:
    "Replace the content of one file of an agent skill, addressed by its " +
    "path. The path stays as it is; use skills.resources.rename " +
    "to change it. Bundled skills are read-only, team skills require admin " +
    "or owner, and private ones their author.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: updateSkillResourceParamsSchema,
  body: updateSkillResourceBodySchema,
} satisfies HandlerConfig;

const updateSkillResource = createSafeRootHandler(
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
    const skill = yield* Result.await(
      loadManagedSkill({
        safeDb,
        skillId: params.skillId,
        organizationId: session.activeOrganizationId,
        memberRole,
        userId: user.id,
        action: "edit",
      }),
    );
    yield* requireEditableSkillOrigin(skill.origin);

    const existingResourceRows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: agentSkillResources.id,
            content: agentSkillResources.content,
            sizeBytes: agentSkillResources.sizeBytes,
            path: agentSkillResources.path,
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
    const existingResource = existingResourceRows.at(0);
    if (!existingResource) {
      return Result.err(
        new HandlerError({ status: 404, message: "Resource not found" }),
      );
    }

    const nextContent = body.content;
    const nextSizeBytes = new TextEncoder().encode(nextContent).byteLength;

    yield* Result.await(
      safeDb(
        async (tx) =>
          await tx.transaction(async (innerTx) => {
            const lockedSkill = await lockSkillForResourceWrite(
              innerTx,
              params.skillId,
            );
            await innerTx
              .update(agentSkillResources)
              .set({ content: nextContent, sizeBytes: nextSizeBytes })
              .where(eq(agentSkillResources.id, existingResource.id));
            await refreshSkillContentHash(innerTx, lockedSkill, user.id);

            await recordAuditEvent(innerTx, {
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
              resourceId: params.skillId,
              changes: {
                resource: {
                  old: {
                    path: existingResource.path,
                    sizeBytes: existingResource.sizeBytes,
                  },
                  new: {
                    path: existingResource.path,
                    sizeBytes: nextSizeBytes,
                  },
                },
              },
              metadata: { slug: skill.slug, path: existingResource.path },
            });
          }),
      ),
    );

    return Result.ok({
      id: existingResource.id,
      skillId: params.skillId,
      path: existingResource.path,
      content: nextContent,
      sizeBytes: nextSizeBytes,
    });
  },
);

export default updateSkillResource;
