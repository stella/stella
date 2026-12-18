import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  resourcePathCollisionKey,
  SKILL_FILE_NAME,
  SKILL_PACKAGE_LIMITS,
} from "@stll/skills/format";

import { skillRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { rewriteResourceLinks } from "@/api/lib/agent-skills/resource-links";
import {
  RESOURCE_PATH_MAX_CHARS,
  RESOURCE_PATH_PATTERN,
} from "@/api/lib/agent-skills/resource-path";
import { renderSkillFile } from "@/api/lib/agent-skills/skill-file";
import {
  readSkillMoveSource,
  writeSavedSkillPackage,
} from "@/api/lib/agent-skills/skill-package-store";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { expectedUpdatedAtSchema } from "@/api/lib/optimistic-concurrency";

const renameSkillResourceParamsSchema = v.object({
  skillId: resourceIdSchema("agentSkill"),
});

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
    const access = {
      expectedUpdatedAt: body.expectedUpdatedAt,
      memberRole,
      organizationId: session.activeOrganizationId,
      safeDb,
      skillId: params.skillId,
      userId: user.id,
    };
    const firstPath = requested[0]?.oldPath ?? panic("Empty move request");
    const snapshot = yield* Result.await(
      readSkillMoveSource({ ...access, firstPath }),
    );
    const { skill, resources } = yield* snapshot;
    const files = new Map(resources.map((file) => [file.path, file]));
    const moved = [];
    const moves = new Map<string, string>();
    for (const { oldPath, newPath } of requested) {
      const file = files.get(oldPath);
      if (!file) {
        return Result.err(
          new HandlerError({ status: 404, message: "Resource not found" }),
        );
      }
      const path = newPath.trim();
      if (
        !RESOURCE_PATH_PATTERN.test(path) ||
        path === oldPath ||
        moves.has(oldPath)
      ) {
        return Result.err(
          new HandlerError({ status: 400, message: "Invalid resource move" }),
        );
      }
      if (files.has(path)) {
        return Result.err(collision());
      }
      moves.set(oldPath, path);
      moved.push({ id: file.id, oldPath, path });
    }

    // Package import skips binaries. Include them too when checking the
    // unpacked tree, including file/folder and case-insensitive collisions.
    const paths = new Map([[SKILL_FILE_NAME, SKILL_FILE_NAME]]);
    for (const { path } of resources) {
      paths.set(path, moves.get(path) ?? path);
    }
    const keys = new Set(Array.from(paths.values(), resourcePathCollisionKey));
    if (keys.size !== paths.size) {
      return Result.err(collision());
    }
    for (const key of keys) {
      for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1)) {
        if (keys.has(key.slice(0, i))) {
          return Result.err(collision());
        }
      }
    }

    const nextBody = rewriteResourceLinks(skill.body, SKILL_FILE_NAME, paths);
    const changed = resources.flatMap(({ path, content, hasOriginal }) => {
      if (hasOriginal) {
        return [];
      }
      const next = rewriteResourceLinks(content, path, paths);
      return next === content
        ? []
        : [{ path: moves.get(path) ?? path, content: next }];
    });
    const result = yield* Result.await(
      writeSavedSkillPackage({
        ...access,
        changes: {
          deletePaths: [],
          resources: changed,
          skillMd:
            nextBody === skill.body
              ? undefined
              : renderSkillFile({ ...skill, body: nextBody }),
        },
        moves,
        rewrittenBody: nextBody === skill.body ? undefined : nextBody,
        recordAuditEvent,
      }),
    );
    const outcome = yield* result;
    if (outcome.type === "rejected") {
      return Result.err(
        new HandlerError({ status: 400, message: "Invalid skill package" }),
      );
    }
    const first = moved[0] ?? panic("No moved resource");
    const original = files.get(firstPath) ?? panic("Missing move source");
    const content =
      changed.find(({ path }) => path === first.path)?.content ??
      original.content;
    return Result.ok({
      updatedAt: outcome.updatedAt,
      id: first.id,
      skillId: params.skillId,
      path: first.path,
      content,
      sizeBytes: Buffer.byteLength(content),
      moved,
      rewrites:
        changed.length || outcome.body !== undefined
          ? { resources: changed, body: outcome.body }
          : undefined,
    });
  },
);

export default renameSkillResource;
