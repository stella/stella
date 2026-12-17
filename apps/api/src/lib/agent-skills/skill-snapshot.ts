import { Result } from "better-result";
import { and, asc, eq } from "drizzle-orm";

import { SKILL_PACKAGE_REFUSAL_CODE } from "@stll/api-contract";
import { SKILL_FILE_NAME } from "@stll/skills/format";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { agentSkillResources, agentSkills } from "@/api/db/schema";
import { skillConflict } from "@/api/lib/agent-skills/write-base";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

import type { FileSnapshot } from "./file-changes";

export type Snapshot = {
  skill: typeof agentSkills.$inferSelect;
  files: FileSnapshot[];
};
export const readSkillSnapshot = async (
  safeDb: SafeDb,
  {
    skillId,
    organizationId,
    userId,
    expectedUpdatedAt,
  }: {
    skillId: SafeId<"agentSkill">;
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
    expectedUpdatedAt?: string | undefined;
  },
): Promise<Result<Snapshot, HandlerError | SafeDbError>> => {
  const read = await safeDb(async (tx) => {
    const [skill] = await tx
      .select()
      .from(agentSkills)
      .where(
        and(
          eq(agentSkills.id, skillId),
          eq(agentSkills.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!skill || (skill.scope === "private" && skill.userId !== userId)) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Skill not found",
        }),
      );
    }
    if (expectedUpdatedAt !== undefined) {
      const conflict = skillConflict(skill.updatedAt, expectedUpdatedAt);
      if (conflict) {
        return Result.err(conflict);
      }
    }
    const resources = await readBounded(
      tx
        .select({
          path: agentSkillResources.path,
          content: agentSkillResources.content,
          originalMediaType: agentSkillResources.originalMediaType,
        })
        .from(agentSkillResources)
        .where(eq(agentSkillResources.skillId, skillId))
        .orderBy(asc(agentSkillResources.path)),
      LIMITS.agentSkillResourcesPerSkill,
    );
    if (resources.type === "overflow") {
      return Result.err(
        new HandlerError({
          status: 413,
          code: SKILL_PACKAGE_REFUSAL_CODE.tooLarge,
          message: "Too many files to review this skill.",
        }),
      );
    }
    const [end] = await tx
      .select({ updatedAt: agentSkills.updatedAt })
      .from(agentSkills)
      .where(eq(agentSkills.id, skillId))
      .limit(1);
    if (!end) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Skill not found",
        }),
      );
    }
    const conflict = skillConflict(
      end.updatedAt,
      skill.updatedAt.toISOString(),
    );
    if (conflict) {
      return Result.err(conflict);
    }
    return Result.ok({
      skill,
      files: [
        { path: SKILL_FILE_NAME, content: skill.body, originalMediaType: null },
        ...resources.rows,
      ],
    });
  });
  return Result.isError(read) ? Result.err(read.error) : read.value;
};
