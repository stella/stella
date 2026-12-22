import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SafeDb } from "@/api/db/safe-db-types";
import { agentSkillDrafts, agentSkills } from "@/api/db/schema";
import type { AgentSkillScope } from "@/api/db/schema";
import { canManageSkill } from "@/api/lib/agent-skills/access";
import type { SkillBinding } from "@/api/lib/agent-skills/binding";
import {
  skillConflict,
  workingCopyVersion,
} from "@/api/lib/agent-skills/copy-version";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import {
  requireReadableSkill,
  skillNotFound,
} from "@/api/lib/agent-skills/skill-folder";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type SkillManagementAction = "edit" | "delete";

const SKILL_MANAGEMENT_PERMISSION = {
  edit: "update",
  delete: "delete",
} as const satisfies Record<SkillManagementAction, "update" | "delete">;

type RequireSkillManagerOptions = {
  skill: SkillBinding & {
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
  const readable = requireReadableSkill(skill, userId);
  if (Result.isError(readable)) {
    return readable;
  }
  if (
    canManageSkill({
      skill,
      memberRole,
      userId,
      spends: SKILL_MANAGEMENT_PERMISSION[action],
    })
  ) {
    return Result.ok(undefined);
  }
  return Result.err(
    new HandlerError({
      status: 403,
      message:
        skill.scope === "team"
          ? `Only admins and owners can ${action} team skills`
          : "Forbidden",
    }),
  );
};

export type LoadManagedSkillOptions = Omit<
  RequireSkillManagerOptions,
  "skill"
> & {
  expectedCopyVersion?: string;
  safeDb: SafeDb;
  skillId: SafeId<"agentSkill">;
  organizationId: SafeId<"organization">;
};

/** Load a skill of the caller's organization that the caller may manage. */
export const loadManagedSkill = async ({
  safeDb,
  expectedCopyVersion,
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
            draftWrites: agentSkillDrafts.copyWrites,
            origin: agentSkills.origin,
            scope: agentSkills.scope,
            userId: agentSkills.userId,
            skillWrites: agentSkills.copyWrites,
            slug: agentSkills.slug,
          })
          .from(agentSkills)
          .leftJoin(
            agentSkillDrafts,
            eq(agentSkillDrafts.skillId, agentSkills.id),
          )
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
      return Result.err(skillNotFound());
    }
    yield* requireSkillManager({ skill, ...access });
    // Give stale paths and duplicate uploads the same recovery as stale text.
    // The writer repeats this comparison under the parent lock.
    if (expectedCopyVersion !== undefined) {
      yield* requireEditableSkillOrigin(skill.origin);
      const conflict = skillConflict(
        workingCopyVersion({
          draftWrites: skill.draftWrites ?? 0,
          skillWrites: skill.skillWrites,
        }),
        expectedCopyVersion,
      );
      if (conflict) {
        return Result.err(conflict);
      }
    }
    return Result.ok(skill);
  });
