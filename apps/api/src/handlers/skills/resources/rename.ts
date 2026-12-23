import { panic, Result } from "better-result";
import * as v from "valibot";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";
import {
  isStorableSkillResourcePath,
  SKILL_FILE_NAME,
  SKILL_PACKAGE_LIMITS,
} from "@stll/skills/format";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { loadManagedSkill } from "@/api/handlers/skills/managed-skill";
import {
  isSkillFileTree,
  isSkillText,
  moveSkillFiles,
} from "@/api/lib/agent-skills/file-changes";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { RESOURCE_PATH_MAX_CHARS } from "@/api/lib/agent-skills/resource-path";
import { writeSavedSkillPackage } from "@/api/lib/agent-skills/skill-package-store";
import {
  buildPackage,
  packageRefusal,
  readSkillSnapshot,
} from "@/api/lib/agent-skills/skill-snapshot";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";

const renameSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

type MovedResource = {
  id: SafeId<"agentSkillResource">;
  oldPath: string;
  path: string;
};

const pathSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(RESOURCE_PATH_MAX_CHARS),
);
const moveFields = { oldPath: pathSchema, newPath: pathSchema };
const renameSkillResourceBodySchema = v.union([
  v.strictObject({ expectedUpdatedAt: expectedUpdatedAtSchema, ...moveFields }),
  v.strictObject({
    expectedUpdatedAt: expectedUpdatedAtSchema,
    moves: v.pipe(
      v.array(v.strictObject(moveFields)),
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
    "Move one resource from oldPath to newPath or supply moves for an atomic batch. " +
    "Updates Markdown references in the skill. Destinations must be unused. Bundled skills are read-only.",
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

const collision = () =>
  new HandlerError({
    status: 409,
    code: "conflict",
    message: "File already exists",
  });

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
    const requested = "moves" in body ? body.moves : [body];
    const moves = new Map<string, string>();
    for (const { oldPath, newPath } of requested) {
      const path = newPath.trim();
      if (
        !isStorableSkillResourcePath(path) ||
        path === oldPath ||
        moves.has(oldPath)
      ) {
        return Result.err(
          new HandlerError({
            status: 400,
            code: SKILL_RESOURCE_REFUSAL_CODE.pathInvalid,
            message: "Invalid resource move",
          }),
        );
      }
      moves.set(oldPath, path);
    }

    const access = {
      expectedUpdatedAt: body.expectedUpdatedAt,
      memberRole,
      organizationId: session.activeOrganizationId,
      safeDb,
      skillId: params.skillId,
      userId: user.id,
    };
    const skill = yield* Result.await(
      loadManagedSkill({ ...access, action: "edit" }),
    );
    yield* requireEditableSkillOrigin(skill.origin);
    const snapshot = yield* Result.await(
      readSkillSnapshot(safeDb, {
        ...access,
        // The response carries the first moved file's text.
        originalTextOf: requested.slice(0, 1).map(({ oldPath }) => oldPath),
      }),
    );

    const files = new Map(snapshot.files.map((file) => [file.path, file]));
    const moved: MovedResource[] = [];
    for (const [oldPath, path] of moves) {
      const id = files.get(oldPath)?.id;
      if (id === undefined) {
        return Result.err(
          new HandlerError({
            status: 404,
            code: "not_found",
            message: "Resource not found",
          }),
        );
      }
      if (files.has(path)) {
        return Result.err(collision());
      }
      moved.push({ id, oldPath, path });
    }
    if (
      !isSkillFileTree([...files.keys()].map((path) => moves.get(path) ?? path))
    ) {
      return Result.err(collision());
    }

    const fileChanges = yield* Result.await(
      moveSkillFiles({
        files: snapshot.files,
        moves,
        expectedUpdatedAt: body.expectedUpdatedAt,
      }),
    );
    const relinked = fileChanges.some(
      ({ path, content }) => content !== files.get(path)?.content,
    );
    const changes = yield* buildPackage(snapshot, fileChanges);
    const result = yield* Result.await(
      writeSavedSkillPackage({
        ...access,
        changes: {
          ...changes,
          moves: moved.map(({ oldPath, path }) => ({
            from: oldPath,
            to: path,
          })),
        },
        recordAuditEvent: async (tx, event) => {
          // The move records below say all a plain move did; the package
          // record adds which files took new links.
          if (relinked) {
            await recordAuditEvent(tx, event);
          }
          await recordAuditEvent(
            tx,
            moved.map(({ oldPath, path }) => ({
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.AGENT_SKILL,
              resourceId: params.skillId,
              changes: {
                resource: { old: { path: oldPath }, new: { path } },
              },
              metadata: { slug: skill.slug, oldPath, newPath: path },
            })),
          );
        },
      }),
    );
    const outcome = yield* result;
    if (outcome.type === "rejected") {
      return Result.err(packageRefusal(outcome.check));
    }

    const rewritten = fileChanges.flatMap(({ path, to, content }) =>
      path === SKILL_FILE_NAME ||
      to === null ||
      content === null ||
      content === files.get(path)?.content
        ? []
        : [{ path: to, content }],
    );
    const first = moved.at(0) ?? panic("The body schema refuses an empty move");
    const original = files.get(first.oldPath) ?? panic("Moved file is stored");
    const content =
      rewritten.find(({ path }) => path === first.path)?.content ??
      original.content;
    return Result.ok({
      updatedAt: outcome.updatedAt,
      id: first.id,
      skillId: params.skillId,
      path: first.path,
      content,
      // An original keeps the size of its stored bytes, not of its text.
      sizeBytes: isSkillText(original)
        ? Buffer.byteLength(content)
        : original.sizeBytes,
      moved,
      rewrites:
        rewritten.length > 0 || outcome.body !== undefined
          ? { resources: rewritten, body: outcome.body }
          : undefined,
    });
  },
);

export default renameSkillResource;
