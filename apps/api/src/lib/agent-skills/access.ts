import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { agentSkills } from "@/api/db/schema";
import type {
  AgentSkillOrigin,
  AgentSkillScope,
  SkillReviewPolicy,
  SkillTier,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SkillBinding } from "@/api/lib/agent-skills/binding";
import { requireEditableSkillOrigin } from "@/api/lib/agent-skills/origin";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

import { skillTier, visibleSkillTier } from "./skill-tier";

type LoadVisibleSkillOptions = {
  skillId: SafeId<"agentSkill">;
  organizationId: SafeId<"organization">;
  /** Row lock to hold for the rest of the transaction, for a read-then-write. */
  lock?: "update";
};

type VisibleSkill = {
  databaseTier: SkillTier;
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
  reviewPolicy: SkillReviewPolicy;
  updatedAt: Date;
};

/**
 * Load the skill a revision, proposal, or comment hangs off, restricted to the
 * caller's organization. Row-level security narrows this further to the team
 * skills of that organization plus the caller's own private ones, so a skill
 * the caller may not see is indistinguishable from one that does not exist.
 *
 * Aborts the surrounding transaction with a 404, so call it inside
 * `abortableTx`, where the thrown `HandlerError` becomes the handler failure.
 */
export const loadVisibleSkill = async (
  tx: Transaction,
  { skillId, organizationId, lock }: LoadVisibleSkillOptions,
): Promise<VisibleSkill> => {
  const query = tx
    .select({
      boundClientId: agentSkills.boundClientId,
      boundWorkspaceId: agentSkills.boundWorkspaceId,
      id: agentSkills.id,
      databaseTier: visibleSkillTier,
      scope: agentSkills.scope,
      userId: agentSkills.userId,
      origin: agentSkills.origin,
      name: agentSkills.name,
      description: agentSkills.description,
      version: agentSkills.version,
      body: agentSkills.body,
      contentHash: agentSkills.contentHash,
      reviewPolicy: agentSkills.reviewPolicy,
      updatedAt: agentSkills.updatedAt,
    })
    .from(agentSkills)
    .where(
      and(
        eq(agentSkills.id, skillId),
        eq(agentSkills.organizationId, organizationId),
      ),
    )
    .limit(1);

  const rows = lock === "update" ? await query.for("update") : await query;

  const skill = rows.at(0);
  if (!skill) {
    throw new HandlerError({ status: 404, message: "Skill not found" });
  }

  return skill;
};

type ActiveSkillAccessOptions = SkillBinding & {
  databaseTier: SkillTier;
  memberRole: AuthorizedMemberRole;
  origin: AgentSkillOrigin;
  scope: "private" | "team";
  skillUserId: string;
  userId: SafeId<"user">;
};
const activeTier = (options: ActiveSkillAccessOptions) =>
  skillTier({
    skill: { ...options, userId: options.skillUserId },
    userId: options.userId,
    memberRole: options.memberRole,
  });
export const canEditActiveSkill = (
  options: ActiveSkillAccessOptions,
): boolean => {
  const tier = activeTier(options);
  return (
    (tier === "edit" || tier === "admin") &&
    !Result.isError(requireEditableSkillOrigin(options.origin))
  );
};
export const canReadActiveSkillBody = (
  options: ActiveSkillAccessOptions & { enabled: boolean },
): boolean => {
  const tier = activeTier(options);
  // Private drafts stay readable by their author even after losing the
  // management permission needed to edit a client binding.
  return (
    tier !== null &&
    (options.scope === "private" || options.enabled || tier !== "view")
  );
};
