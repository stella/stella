import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import type { AgentSkillScope, SkillTier } from "@/api/db/schema";
import { agentSkills } from "@/api/db/schema";
import type { SkillBinding } from "@/api/lib/agent-skills/binding";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import { skillTier, visibleSkillTier } from "@/api/lib/agent-skills/skill-tier";
import { skillConflict } from "@/api/lib/agent-skills/write-base";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type SkillManagementAction = "edit" | "delete";

type RequireSkillManagerOptions = {
  skill: SkillBinding & {
    databaseTier: SkillTier;
    scope: AgentSkillScope;
    userId: string;
  };
  memberRole: AuthorizedMemberRole;
  userId: SafeId<"user">;
  action: SkillManagementAction;
};

export const requireSkillManager = ({
  skill,
  memberRole,
  userId,
  action,
}: RequireSkillManagerOptions): Result<void, HandlerError> => {
  const tier = skillTier({ skill, memberRole, userId });
  if (tier === "admin" || (action === "edit" && tier === "edit")) {
    return Result.ok(undefined);
  }
  return Result.err(
    new HandlerError({
      status: 403,
      message:
        skill.scope === "team"
          ? `You do not have permission to ${action} this skill`
          : "Forbidden",
    }),
  );
};

export type LoadManagedSkillOptions = Omit<
  RequireSkillManagerOptions,
  "skill"
> & {
  expectedUpdatedAt?: string;
  safeDb: SafeDb;
  skillId: SafeId<"agentSkill">;
  organizationId: SafeId<"organization">;
};

/** Load a skill of the caller's organization that the caller may manage. */
export const loadManagedSkill = async ({
  safeDb,
  expectedUpdatedAt,
  skillId,
  organizationId,
  ...access
}: LoadManagedSkillOptions) =>
  await Result.gen(async function* () {
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            boundClientId: agentSkills.boundClientId,
            boundWorkspaceId: agentSkills.boundWorkspaceId,
            id: agentSkills.id,
            updatedAt: agentSkills.updatedAt,
            origin: agentSkills.origin,
            databaseTier: visibleSkillTier,
            scope: agentSkills.scope,
            userId: agentSkills.userId,
            slug: agentSkills.slug,
          })
          .from(agentSkills)
          .where(
            and(
              eq(agentSkills.id, skillId),
              eq(agentSkills.organizationId, organizationId),
            ),
          )
          .limit(1),
      ),
    );
    const skill = rows.at(0);
    if (!skill) {
      return Result.err(
        new HandlerError({ status: 404, message: "Skill not found" }),
      );
    }
    yield* requireSkillManager({ skill, ...access });
    // Give stale paths and duplicate uploads the same recovery as stale text.
    // The writer repeats this comparison under the parent lock.
    if (expectedUpdatedAt !== undefined) {
      yield* requireEditableSkillOrigin(skill.origin);
      const conflict = skillConflict(skill.updatedAt, expectedUpdatedAt);
      if (conflict) {
        return Result.err(conflict);
      }
    }
    return Result.ok(skill);
  });
