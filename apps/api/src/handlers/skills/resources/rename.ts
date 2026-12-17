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
import {
  RESOURCE_PATH_MAX_CHARS,
  RESOURCE_PATH_PATTERN,
} from "@/api/lib/agent-skills/resource-path";
import {
  RESOURCE_WRITE_GUIDANCE,
  skillConflict,
} from "@/api/lib/agent-skills/write-base";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";

const renameSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const renameSkillResourceBodySchema = v.object({
  expectedUpdatedAt: expectedUpdatedAtSchema,
  oldPath: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(RESOURCE_PATH_MAX_CHARS),
  ),
  newPath: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(RESOURCE_PATH_MAX_CHARS),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    `${RESOURCE_WRITE_GUIDANCE}Move one file of an agent skill to a new path, leaving its content ` +
    "untouched. A path identical to " +
    "the old one, a path already used by another file in the same skill, and " +
    "a bundled skill are all refused.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: renameSkillResourceParamsSchema,
  body: renameSkillResourceBodySchema,
} satisfies HandlerConfig;

const renameSkillResource = createSafeRootHandler(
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
    const newPath = body.newPath.trim();
    if (
      !newPath ||
      newPath.length > RESOURCE_PATH_MAX_CHARS ||
      !RESOURCE_PATH_PATTERN.test(newPath)
    ) {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid resource path" }),
      );
    }
    if (newPath === body.oldPath) {
      return Result.err(
        new HandlerError({ status: 400, message: "Paths are identical" }),
      );
    }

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
            content: agentSkillResources.content,
          })
          .from(agentSkillResources)
          .where(
            and(
              eq(agentSkillResources.skillId, params.skillId),
              eq(agentSkillResources.path, body.oldPath),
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

    const collisionRows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({ id: agentSkillResources.id })
          .from(agentSkillResources)
          .where(
            and(
              eq(agentSkillResources.skillId, params.skillId),
              eq(agentSkillResources.path, newPath),
            ),
          )
          .limit(1),
      ),
    );
    if (collisionRows.length > 0) {
      // A concurrent edit can change the path or file count after the first read.
      yield* Result.await(read());
      return Result.err(
        new HandlerError({ status: 409, message: "File already exists" }),
      );
    }

    const saved = yield* Result.await(
      abortableTx(
        safeDb,
        async (tx) =>
          await withAggregateSavepoint(tx, async (innerTx) => {
            const lockedSkill = await lockSkillForResourceWrite(
              innerTx,
              params.skillId,
              session.activeOrganizationId,
            );
            const conflict = skillConflict(
              lockedSkill.updatedAt,
              body.expectedUpdatedAt,
            );
            if (conflict) {
              abortTransaction(conflict);
            }

            if (lockedSkill.reviewPolicy === "second_admin") {
              const proposalId = await proposeSkillSave(innerTx, {
                baseSkillUpdatedAt: lockedSkill.updatedAt,
                organizationId: session.activeOrganizationId,
                skillId: params.skillId,
                userId: user.id,
                recordAuditEvent,
                files: {
                  resources: [],
                  moves: [{ oldPath: existing.path, newPath }],
                  deletePaths: [],
                },
              });
              return { updatedAt: lockedSkill.updatedAt, proposalId };
            }
            await innerTx
              .update(agentSkillResources)
              .set({ path: newPath })
              .where(eq(agentSkillResources.id, existing.id));
            const nextBase = await refreshSkillContentHash(
              innerTx,
              lockedSkill,
              user.id,
            );

            await recordAuditEvent(innerTx, {
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
              resourceId: params.skillId,
              changes: {
                resource: {
                  old: { path: existing.path },
                  new: { path: newPath },
                },
              },
              metadata: {
                slug: skill.slug,
                oldPath: existing.path,
                newPath,
              },
            });
            return { updatedAt: nextBase, proposalId: undefined };
          }),
      ),
    );

    return Result.ok({
      ...saved,
      id: existing.id,
      skillId: params.skillId,
      path: newPath,
      content: existing.content,
      sizeBytes: existing.sizeBytes,
    });
  },
);

export default renameSkillResource;
