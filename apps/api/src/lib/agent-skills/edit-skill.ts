import { Result } from "better-result";

import { SKILL_RESOURCE_REFUSAL_CODE } from "@stll/api-contract";

import { agentSkills } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { skillConflict } from "@/api/lib/agent-skills/copy-version";
import type { WorkingSkillFile } from "@/api/lib/agent-skills/draft-files";
import { skillNotFound } from "@/api/lib/agent-skills/skill-folder";
import {
  loadWorkingSkillFolder,
  type WorkingSkillFolder,
} from "@/api/lib/agent-skills/skill-folder-write";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

type LockSkillFolderOptions = {
  /** The copy the editor read; absent leaves the comparison to the caller. */
  expectedCopyVersion?: string | undefined;
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
};

/** Lock a skill for an edit and read the folder its editors see. */
export const lockSkillFolder = async (
  tx: Transaction,
  { expectedCopyVersion, organizationId, skillId }: LockSkillFolderOptions,
): Promise<Result<WorkingSkillFolder, HandlerError>> => {
  const acquired = await withAggregateRowQuery({
    aggregate: "agentSkill",
    id: { id: skillId, organizationId },
    mode: "update",
    select: (lockTx) => lockTx.select().from(agentSkills),
    tx,
  });
  const skill = acquired.rows.at(0);
  if (skill === undefined) {
    return Result.err(skillNotFound());
  }
  const loaded = await loadWorkingSkillFolder(tx, skill);
  if (Result.isError(loaded)) {
    return loaded;
  }
  const folder = loaded.value;
  const conflict =
    expectedCopyVersion === undefined
      ? null
      : skillConflict(folder.copyVersion, expectedCopyVersion);
  return conflict === null ? Result.ok(folder) : Result.err(conflict);
};

export const requireSkillFile = (
  { files }: WorkingSkillFolder,
  path: string,
): Result<WorkingSkillFile, HandlerError> => {
  const file = files.get(path);
  return file === undefined
    ? Result.err(
        new HandlerError({
          status: 404,
          code: SKILL_RESOURCE_REFUSAL_CODE.notFound,
          message: "Resource not found",
        }),
      )
    : Result.ok(file);
};

export const requireFreeSkillPath = (
  { files }: WorkingSkillFolder,
  path: string,
): Result<void, HandlerError> => {
  if (files.has(path)) {
    return Result.err(
      new HandlerError({
        status: 409,
        code: SKILL_RESOURCE_REFUSAL_CODE.pathTaken,
        message: "File already exists",
      }),
    );
  }
  return Result.ok(undefined);
};

/** Room for one more file, checked before its bytes are read or stored. */
export const requireRoomForSkillFile = ({
  files,
}: WorkingSkillFolder): Result<void, HandlerError> =>
  files.size >= LIMITS.agentSkillResourcesPerSkill
    ? Result.err(
        new HandlerError({
          status: 400,
          code: SKILL_RESOURCE_REFUSAL_CODE.countLimit,
          message: "Skill has reached the maximum number of files",
        }),
      )
    : Result.ok(undefined);
