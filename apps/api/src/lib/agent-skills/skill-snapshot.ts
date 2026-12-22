import { Result } from "better-result";

import {
  SKILL_PACKAGE_REFUSAL_CODE,
  type SkillState,
} from "@stll/api-contract";
import {
  isKnownBinaryResourcePath,
  SKILL_FILE_NAME,
} from "@stll/skills/format";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { agentSkills } from "@/api/db/schema";
import {
  readSkillFolder,
  readSkillFolderFiles,
} from "@/api/lib/agent-skills/skill-folder";
import { skillConflict } from "@/api/lib/agent-skills/write-base";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import {
  type FileChange,
  type FileSnapshot,
  invalidChanges,
  isSkillText,
} from "./file-changes";
import { renderSkillFile } from "./skill-file";
import {
  blockingSkillPackageDiagnostics,
  type SkillPackageCheck,
} from "./skill-package-check";
import {
  checkPackageChanges,
  type SkillPackageChanges,
} from "./skill-package-store";

const notFound = () =>
  new HandlerError({
    status: 404,
    code: "not_found",
    message: "Skill not found",
  });

export type Snapshot = {
  skill: typeof agentSkills.$inferSelect;
  files: (FileSnapshot & { sizeBytes: number })[];
};
export const readSkillSnapshot = async (
  safeDb: SafeDb,
  {
    skillId,
    organizationId,
    userId,
    expectedUpdatedAt,
    resourcePath,
    state = "published",
  }: {
    skillId: SafeId<"agentSkill">;
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    resourcePath?: string | undefined;
    expectedUpdatedAt?: string | undefined;
    state?: SkillState | undefined;
  },
): Promise<Result<Snapshot, HandlerError | SafeDbError>> => {
  const read = await safeDb(async (tx) => {
    const folder = await readSkillFolder(tx, {
      organizationId,
      skillId,
      state,
    });
    if (Result.isError(folder)) {
      return folder;
    }
    const { skill } = folder.value;
    if (skill.scope === "private" && skill.userId !== userId) {
      return Result.err(notFound());
    }
    if (expectedUpdatedAt !== undefined) {
      const conflict = skillConflict(skill.updatedAt, expectedUpdatedAt);
      if (conflict) {
        return Result.err(conflict);
      }
    }
    const resources = await readSkillFolderFiles(tx, {
      selection:
        resourcePath === undefined ? undefined : { path: resourcePath },
      skillId,
      state,
    });
    if (Result.isError(resources)) {
      return resources;
    }
    const end = await readSkillFolder(tx, { organizationId, skillId, state });
    if (Result.isError(end)) {
      return end;
    }
    const conflict = skillConflict(
      end.value.skill.updatedAt,
      skill.updatedAt.toISOString(),
    );
    if (conflict) {
      return Result.err(conflict);
    }
    return Result.ok({
      skill,
      files: [
        {
          path: SKILL_FILE_NAME,
          content: skill.body,
          originalMediaType: null,
          sizeBytes: Buffer.byteLength(skill.body),
        },
        ...resources.value.map(
          ({ content, originalMediaType, path, sizeBytes }) => ({
            content,
            originalMediaType,
            path,
            sizeBytes,
          }),
        ),
      ],
    });
  });
  return Result.isError(read) ? Result.err(read.error) : read.value;
};

export const buildPackage = (
  snapshot: Snapshot,
  changes: FileChange[],
): Result<SkillPackageChanges, HandlerError> => {
  const { skill, files } = snapshot;
  const stored = new Map(files.map((file) => [file.path, file]));
  const touched = new Set<string>();
  const resources: { path: string; content: string }[] = [];
  const moves: { from: string; to: string }[] = [];
  const deletePaths: string[] = [];
  let skillMd: string | undefined;
  for (const { path, to, content, expectedUpdatedAt } of changes) {
    // The skill row owns all its files' version. The writer checks it again under lock.
    const conflict = skillConflict(skill.updatedAt, expectedUpdatedAt);
    if (conflict) {
      return Result.err(conflict);
    }
    const file = stored.get(path);
    if (
      touched.has(path) ||
      (file && !isSkillText(file)) ||
      (!file && path !== to) ||
      (to !== null && isKnownBinaryResourcePath(to))
    ) {
      return Result.err(invalidChanges());
    }
    touched.add(path);
    if (path === SKILL_FILE_NAME) {
      if (to !== path || content === null) {
        return Result.err(invalidChanges());
      }
      skillMd = renderSkillFile({ ...skill, body: content });
      continue;
    }
    if (to !== path) {
      if (to !== null) {
        if (stored.has(to) || touched.has(to)) {
          return Result.err(invalidChanges());
        }
        touched.add(to);
        moves.push({ from: path, to });
      } else {
        deletePaths.push(path);
      }
    }
    if (to !== null && content !== null) {
      resources.push({ path: to, content });
    } else if (to !== null || content !== null) {
      return Result.err(invalidChanges());
    }
  }
  return Result.ok({ resources, moves, deletePaths, skillMd });
};

export const packageRefusal = (check: SkillPackageCheck) => {
  const limit = blockingSkillPackageDiagnostics(check).find(
    (d) => d.type === "limit_exceeded",
  );
  return limit
    ? new HandlerError({
        status: 413,
        code: SKILL_PACKAGE_REFUSAL_CODE.tooLarge,
        message: limit.message,
      })
    : invalidChanges();
};

export const validateSkillPreview = (
  snapshot: Snapshot,
  changes: FileChange[],
): Result<FileChange[], HandlerError> => {
  const input = buildPackage(snapshot, changes);
  if (Result.isError(input)) {
    return Result.err(input.error);
  }
  const { check } = checkPackageChanges(
    {
      skill: { skillMd: renderSkillFile(snapshot.skill) },
      resources: snapshot.files
        .filter((file) => file.path !== SKILL_FILE_NAME)
        .map(({ path, content, sizeBytes }) => ({
          path,
          chars: content.length,
          sizeBytes,
        })),
    },
    input.value,
  );
  return blockingSkillPackageDiagnostics(check).length
    ? Result.err(packageRefusal(check))
    : Result.ok(changes);
};
