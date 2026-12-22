import { panic, Result } from "better-result";
import * as v from "valibot";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import { expectedCopyVersionSchema } from "@/api/lib/agent-skills/copy-version";
import {
  lockSkillFolder,
  requireFreeSkillPath,
  requireSkillFile,
} from "@/api/lib/agent-skills/edit-skill";
import {
  RESOURCE_PATH_MAX_CHARS,
  RESOURCE_PATH_PATTERN,
} from "@/api/lib/agent-skills/resource-path";
import { readSkillFolderFiles } from "@/api/lib/agent-skills/skill-folder";
import { writeSkillFolder } from "@/api/lib/agent-skills/skill-folder-write";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const renameSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const renameSkillResourceBodySchema = v.object({
  expectedCopyVersion: expectedCopyVersionSchema,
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
    "Pass copyVersion from skills.get as expectedCopyVersion. On version_conflict, reload and reconcile your edits. " +
    "Move one file of an agent skill to a new path, leaving its content " +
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

    const moved = yield* Result.await(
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
            const file = yield* requireSkillFile(folder, body.oldPath);
            yield* requireFreeSkillPath(folder, newPath);
            const { copyVersion } = yield* Result.await(
              writeSkillFolder(tx, folder, {
                audit: {
                  action: AUDIT_ACTION.UPDATE,
                  changes: {
                    resource: {
                      old: { path: file.path },
                      new: { path: newPath },
                    },
                  },
                  metadata: {
                    slug: skill.slug,
                    oldPath: file.path,
                    newPath,
                  },
                },
                recordAuditEvent,
                changes: { moves: [{ from: file.path, to: newPath }] },
                editorId: user.id,
              }),
            );
            const [stored] = yield* Result.await(
              readSkillFolderFiles(tx, {
                selection: { path: newPath },
                skillId: params.skillId,
                state: "draft",
              }),
            );
            return Result.ok({ stored, copyVersion });
          }),
      ),
    );
    const { stored, copyVersion } = yield* moved;
    if (stored === undefined) {
      return panic("A renamed file is in the folder");
    }

    return Result.ok({
      copyVersion,
      id: stored.id,
      skillId: params.skillId,
      path: stored.path,
      content: stored.content,
      sizeBytes: stored.sizeBytes,
    });
  },
);

export default renameSkillResource;
