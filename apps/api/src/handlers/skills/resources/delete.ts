import { Result } from "better-result";
import * as v from "valibot";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";
import { SKILL_PACKAGE_LIMITS } from "@stll/skills/format";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import { expectedCopyVersionSchema } from "@/api/lib/agent-skills/copy-version";
import {
  lockSkillFolder,
  requireSkillFile,
} from "@/api/lib/agent-skills/edit-skill";
import {
  auditEachFile,
  writeSkillFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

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
    expectedCopyVersion: expectedCopyVersionSchema,
    path: pathSchema,
  }),
  v.strictObject({
    expectedCopyVersion: expectedCopyVersionSchema,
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
    "Pass copyVersion from skills.get as expectedCopyVersion. On version_conflict, reload and reconcile your edits. " +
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
        expectedCopyVersion: body.expectedCopyVersion,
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
                expectedCopyVersion: body.expectedCopyVersion,
                organizationId: session.activeOrganizationId,
                skillId: params.skillId,
              }),
            );
            const files = yield* Result.all(
              paths.map((path) => requireSkillFile(folder, path)),
            );
            const written = yield* Result.await(
              writeSkillFolder(tx, folder, {
                audit: {
                  action: AUDIT_ACTION.DELETE,
                  metadata: { slug: skill.slug },
                },
                recordAuditEvent: auditEachFile(
                  recordAuditEvent,
                  files.map(({ path, sizeBytes }) => ({
                    changes: {
                      resource: { old: { path, sizeBytes }, new: null },
                    },
                    metadata: { path },
                  })),
                ),
                changes: { deletePaths: paths },
                editorId: user.id,
              }),
            );
            return Result.ok(written);
          }),
      ),
    );
    const { copyVersion } = yield* deleted;

    return Result.ok({ copyVersion, ok: true });
  },
);

export default deleteSkillResource;
