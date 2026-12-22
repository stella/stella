import { panic, Result } from "better-result";
import * as v from "valibot";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";
import { isStorableSkillResourcePath } from "@stll/skills/format";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import { expectedCopyVersionSchema } from "@/api/lib/agent-skills/copy-version";
import {
  lockSkillFolder,
  requireFreeSkillPath,
  requireRoomForSkillFile,
} from "@/api/lib/agent-skills/edit-skill";
import { RESOURCE_PATH_MAX_CHARS } from "@/api/lib/agent-skills/resource-path";
import {
  skillFileWrite,
  writeSkillFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const createSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const createSkillResourceBodySchema = v.object({
  expectedCopyVersion: expectedCopyVersionSchema,
  path: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(RESOURCE_PATH_MAX_CHARS),
  ),
  content: v.pipe(v.string(), v.maxLength(LIMITS.agentSkillResourceMaxChars)),
});

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Pass copyVersion from skills.get as expectedCopyVersion. On version_conflict, reload and reconcile your edits. " +
    "Add one text file to an agent skill at a path such as " +
    "references/checklist.md. A path already used in the skill is a 409, a skill at its file " +
    "limit is refused, and bundled skills cannot be edited. Team skills " +
    "require admin or owner, private ones their author. Use " +
    "skills.resources.upload for a DOCX or PDF whose text must be extracted " +
    "first.",
  permissions: { agentSkill: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: skillRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "agent_tool_authoring",
    consumesServices: false,
  },
  params: createSkillResourceParamsSchema,
  body: createSkillResourceBodySchema,
} satisfies HandlerConfig;

const createSkillResource = createSafeRootHandler(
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
    const path = body.path.trim();
    if (!isStorableSkillResourcePath(path)) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: SKILL_RESOURCE_REFUSAL_CODE.pathInvalid,
          message: "Invalid resource path",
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

    const sizeBytes = Buffer.byteLength(body.content);

    const saved = yield* Result.await(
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
            yield* requireRoomForSkillFile(folder);
            yield* requireFreeSkillPath(folder, path);
            const written = yield* Result.await(
              writeSkillFolder(tx, folder, {
                audit: {
                  action: AUDIT_ACTION.CREATE,
                  changes: {
                    resource: { old: null, new: { path, sizeBytes } },
                  },
                  metadata: {
                    slug: skill.slug,
                    path,
                  },
                },
                recordAuditEvent,
                changes: {
                  files: [skillFileWrite({ content: body.content, path })],
                },
                editorId: user.id,
              }),
            );
            return Result.ok(written);
          }),
      ),
    );
    const { files, copyVersion } = yield* saved;

    return Result.ok({
      copyVersion,
      id: files.get(path)?.id ?? panic("A saved file is in the folder"),
      skillId: params.skillId,
      path,
      content: body.content,
      sizeBytes,
    });
  },
);

export default createSkillResource;
