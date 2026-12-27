import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import type { SkillEditAccess } from "@stll/api-contract";

import { agentSkills } from "@/api/db/schema";
import type { AgentSkillOrigin, AgentSkillScope } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import {
  type CallerSkillTier,
  callerSkillTier,
  mayWriteSkill,
} from "@/api/lib/agent-skills/skill-tier";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

type LoadVisibleSkillOptions = {
  skillId: SafeId<"agentSkill">;
  organizationId: SafeId<"organization">;
};

type VisibleSkill = {
  boundClientId: SafeId<"contact"> | null;
  boundWorkspaceId: SafeId<"workspace"> | null;
  id: SafeId<"agentSkill">;
  scope: AgentSkillScope;
  userId: string;
  origin: AgentSkillOrigin;
  name: string;
  description: string;
  version: string | null;
  body: string;
  contentHash: string;
  tier: CallerSkillTier;
};

const VISIBLE_SKILL_COLUMNS = {
  boundClientId: agentSkills.boundClientId,
  boundWorkspaceId: agentSkills.boundWorkspaceId,
  id: agentSkills.id,
  scope: agentSkills.scope,
  userId: agentSkills.userId,
  origin: agentSkills.origin,
  name: agentSkills.name,
  description: agentSkills.description,
  version: agentSkills.version,
  body: agentSkills.body,
  contentHash: agentSkills.contentHash,
  tier: callerSkillTier,
} as const;

/**
 * Load the skill a revision, proposal, or comment hangs off, restricted to the
 * caller's organization. Row-level security narrows this further to what
 * the caller may see, so a skill hidden from them is indistinguishable from one that does not exist.
 *
 * Answers a 404 when the skill is not visible.
 */
export const loadVisibleSkill = async (
  tx: Transaction,
  { skillId, organizationId }: LoadVisibleSkillOptions,
): Promise<Result<VisibleSkill, HandlerError>> => {
  const [skill] = await tx
    .select(VISIBLE_SKILL_COLUMNS)
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.id, skillId),
        eq(agentSkills.organizationId, organizationId),
      ),
    )
    .limit(1);
  if (!skill) {
    return Result.err(
      new HandlerError({ status: 404, message: "Skill not found" }),
    );
  }

  return Result.ok(skill);
};

/** History and notes belong to the people who may edit this skill. */
export const loadSkillForCollaboration = async (
  tx: Transaction,
  {
    memberRole,
    ...options
  }: LoadVisibleSkillOptions & { memberRole: AuthorizedMemberRole },
): Promise<Result<VisibleSkill, HandlerError>> => {
  const skill = await loadVisibleSkill(tx, options);
  if (skill.isErr()) {
    return skill;
  }
  return mayWriteSkill({ memberRole, skill: skill.value, write: "edit" })
    ? skill
    : Result.err(new HandlerError({ status: 403, message: "Forbidden" }));
};

type SkillAccessOptions = {
  memberRole: AuthorizedMemberRole;
  skill: { origin: AgentSkillOrigin; tier: CallerSkillTier };
};

type LockManagedSkillOptions = LoadVisibleSkillOptions & {
  memberRole: AuthorizedMemberRole;
  write: "edit" | "delete";
};

/**
 * The skill, row-locked for the rest of the transaction, once the caller may
 * write to it. Row security hides a row its reader may not write from a locking
 * read, so a miss is read again without the lock: a skill the caller may see is
 * a 403, any other a 404.
 */
export const lockManagedSkill = async (
  tx: Transaction,
  { memberRole, organizationId, skillId, write }: LockManagedSkillOptions,
): Promise<Result<VisibleSkill, HandlerError>> => {
  const { rows } = await withAggregateRowQuery({
    aggregate: "agentSkill",
    id: { id: skillId, organizationId },
    mode: "update",
    select: (lockTx) =>
      lockTx
        .select({
          ...VISIBLE_SKILL_COLUMNS,
          organizationId: agentSkills.organizationId,
        })
        .from(agentSkills),
    tx,
  });
  const skill = rows.at(0);
  if (skill && mayWriteSkill({ skill, memberRole, write })) {
    return Result.ok(skill);
  }
  const visible = await loadVisibleSkill(tx, { skillId, organizationId });
  return visible.isErr()
    ? visible
    : Result.err(new HandlerError({ status: 403, message: "Forbidden" }));
};

/** The one answer the edit routes check and every read of a skill reports. */
export const skillEditAccess = ({
  memberRole,
  skill,
}: SkillAccessOptions): SkillEditAccess => {
  if (!mayWriteSkill({ memberRole, skill, write: "edit" })) {
    return "none";
  }
  return Result.isError(requireEditableSkillOrigin(skill.origin))
    ? "enablement"
    : "content";
};

type ReadActiveSkillOptions = {
  memberRole: AuthorizedMemberRole;
  skill: SkillAccessOptions["skill"] &
    Pick<typeof agentSkills.$inferSelect, "enabled" | "scope" | "userId">;
  userId: SafeId<"user">;
};

/** A team skill switched off is read only by those who can edit its text. */
export const canReadActiveSkillBody = ({
  memberRole,
  skill,
  userId,
}: ReadActiveSkillOptions): boolean => {
  if (skill.scope === "private") {
    return skill.userId === userId;
  }
  return skill.enabled || skillEditAccess({ memberRole, skill }) === "content";
};

/**
 * Whether the catalogue may open a chat on the skill. One never published
 * runs only in the chat of its own editor, which reads the draft.
 */
export const canOpenPublishedSkillChat = ({
  skill,
  ...options
}: ReadActiveSkillOptions & {
  skill: Pick<typeof agentSkills.$inferSelect, "publication">;
}): boolean =>
  skill.publication === "published" &&
  canReadActiveSkillBody({ ...options, skill });
