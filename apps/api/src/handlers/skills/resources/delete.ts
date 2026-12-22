import { Result } from "better-result";
import * as v from "valibot";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import {
  lockSkillFolder,
  requireSkillFile,
} from "@/api/lib/agent-skills/edit-skill";
import { writeSkillFolder } from "@/api/lib/agent-skills/skill-folder-write";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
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

    const deleted = yield* Result.await(
      safeDb(
        async (tx) =>
          await Result.gen(async function* () {
            const folder = yield* Result.await(
              lockSkillFolder(tx, {
                expectedUpdatedAt: body.expectedUpdatedAt,
                organizationId: session.activeOrganizationId,
                skillId: params.skillId,
              }),
            );
            const { path, sizeBytes } = yield* requireSkillFile(
              folder,
              body.path,
            );
            const written = yield* Result.await(
              writeSkillFolder(tx, folder, {
                audit: {
                  action: AUDIT_ACTION.DELETE,
                  changes: {
                    resource: { old: { path, sizeBytes }, new: null },
                  },
                  metadata: {
                    slug: skill.slug,
                    path,
                  },
                },
                recordAuditEvent,
                changes: { deletePaths: [path] },
                editorId: user.id,
              }),
            );
            return Result.ok(written);
          }),
      ),
    );
    const { updatedAt } = yield* deleted;

    return Result.ok({ updatedAt, ok: true });
  },
);

export default deleteSkillResource;
