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
import { proposeSkillSave } from "@/api/lib/agent-skills/propose-save";
import { RESOURCE_WRITE_GUIDANCE } from "@/api/lib/agent-skills/write-base";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const updateSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const updateSkillResourceBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  content: v.pipe(v.string(), v.maxLength(LIMITS.agentSkillResourceMaxChars)),
});

const config = {
  effect: "write",
  contract: "replace",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  precondition: { type: "updatedAt", field: "expectedUpdatedAt" },
  description:
    `${RESOURCE_WRITE_GUIDANCE}Replace the content of one file of an agent skill, addressed by its ` +
    "path. The path stays as it is; use skills.resources.rename " +
    "to change it. Bundled skills are read-only, team skills require Edit " +
    "or Admin access, and private ones their author.",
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

    const nextContent = body.content;
    const nextSizeBytes = Buffer.byteLength(nextContent, "utf-8");

    const saved = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const lockedSkill = await lockSkillForResourceWrite(
          tx,
          params.skillId,
          session.activeOrganizationId,
        );
        const conflict = enforceWritePrecondition({
          type: "updatedAt",
          field: "expectedUpdatedAt",
          storedUpdatedAt: lockedSkill.updatedAt,
          expectedUpdatedAt: body.expectedUpdatedAt,
          resource: "Skill",
          recovery: "editor",
        });
        if (conflict) {
          abortTransaction(conflict);
        }
        const existingResourceRows = await tx
          .select({
            id: agentSkillResources.id,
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
          .limit(1);
        const existingResource = existingResourceRows.at(0);
        if (!existingResource) {
          abortTransaction(
            new HandlerError({ status: 404, message: "Resource not found" }),
          );
        }

        if (lockedSkill.reviewPolicy === "second_admin") {
          const proposalId = await proposeSkillSave(tx, {
            baseSkillUpdatedAt: lockedSkill.updatedAt,
            organizationId: session.activeOrganizationId,
            skillId: params.skillId,
            userId: user.id,
            recordAuditEvent,
            files: {
              resources: [
                { path: existingResource.path, content: nextContent },
              ],
              moves: [],
              deletePaths: [],
            },
          });
          return {
            updatedAt: lockedSkill.updatedAt,
            existingResource,
            proposalId,
          };
        }
        await tx
          .update(agentSkillResources)
          .set({ content: nextContent, sizeBytes: nextSizeBytes })
          .where(eq(agentSkillResources.id, existingResource.id));
        const updatedAt = await refreshSkillContentHash(
          tx,
          lockedSkill,
          user.id,
        );

        await recordAuditEvent(tx, {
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
        return {
          updatedAt,
          existingResource,
          proposalId: undefined,
        };
      }),
    );

    const { updatedAt, existingResource } = saved;
    return Result.ok({
      updatedAt,
      proposalId: saved.proposalId,
      id: existingResource.id,
      skillId: params.skillId,
      path: existingResource.path,
      content: nextContent,
      sizeBytes: nextSizeBytes,
    });
  },
);

export default updateSkillResource;
