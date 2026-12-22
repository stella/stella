import { Result } from "better-result";
import * as v from "valibot";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import { expectedCopyVersionSchema } from "@/api/lib/agent-skills/copy-version";
import {
  lockSkillFolder,
  requireSkillFile,
} from "@/api/lib/agent-skills/edit-skill";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import {
  skillFileWrite,
  writeSkillFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";
import { enforceWritePrecondition } from "@/api/lib/write-contract/write-contract";

const updateSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

const updateSkillResourceBodySchema = v.object({
  expectedCopyVersion: expectedCopyVersionSchema,
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
  content: v.pipe(v.string(), v.maxLength(LIMITS.agentSkillResourceMaxChars)),
});

const config = {
  effect: "write",
  contract: "replace",
  aggregateMutation: { type: "aggregate", aggregates: ["agentSkill"] },
  precondition: { type: "revision", fields: ["expectedCopyVersion"] },
  description:
    "Pass copyVersion from skills.get as expectedCopyVersion. On version_conflict, reload and reconcile your edits. " +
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

    const nextContent = body.content;
    const nextSizeBytes = Buffer.byteLength(nextContent, "utf-8");

    const outcome = yield* Result.await(
      safeDb(async (tx) => {
        const locked = await lockSkillFolder(tx, {
          expectedCopyVersion: undefined,
          organizationId: session.activeOrganizationId,
          skillId: params.skillId,
        });
        if (Result.isError(locked)) {
          return locked;
        }
        const folder = locked.value;
        const conflict = enforceWritePrecondition({
          type: "revision",
          field: "expectedCopyVersion",
          storedRevision: folder.copyVersion,
          expectedRevision: body.expectedCopyVersion,
          resource: "Skill",
          recovery: "editor",
        });
        if (conflict) {
          return Result.err(conflict);
        }
        const found = requireSkillFile(folder, body.path);
        if (Result.isError(found)) {
          return found;
        }
        const file = found.value;
        const next = skillFileWrite({
          content: nextContent,
          path: file.path,
        });
        if (next.textSha256 === file.textSha256) {
          return Result.ok({ file, copyVersion: folder.copyVersion });
        }
        const written = await writeSkillFolder(tx, folder, {
          audit: {
            action: AUDIT_ACTION.UPDATE,
            changes: {
              resource: {
                old: { path: file.path, sizeBytes: file.sizeBytes },
                new: { path: file.path, sizeBytes: nextSizeBytes },
              },
            },
            metadata: {
              slug: skill.slug,
              path: file.path,
            },
          },
          recordAuditEvent,
          changes: { files: [next] },
          editorId: user.id,
        });
        if (Result.isError(written)) {
          return written;
        }
        return Result.ok({ file, copyVersion: written.value.copyVersion });
      }),
    );

    const { file, copyVersion } = yield* outcome;
    return Result.ok({
      copyVersion,
      id: file.id,
      skillId: params.skillId,
      path: file.path,
      content: nextContent,
      sizeBytes: nextSizeBytes,
    });
  },
);

export default updateSkillResource;
