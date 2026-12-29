import { type SQL, sql } from "drizzle-orm";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { roleAllows } from "@stll/permissions";

import { agentSkillWriteCondition } from "@/api/db/rls";
import type { SkillTier } from "@/api/db/schema";
import {
  hasManagementPermission,
  hasMemberPermission,
} from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

/**
 * Who may see, use, edit and delete a skill is one rule, stated in SQL
 * (`agentSkillViewRule` and `agentSkillWriteRule` in `db/rls.ts`) and
 * enforced by the skill's row policies. This module is its only reading in
 * the application: a query projects `callerSkillTier` beside the skill, and
 * every decision asks `mayWriteSkill` about that tier. No caller derives an
 * answer from the member role, the author or the binding.
 */

declare const callerTierBrand: unique symbol;

/** The tier the database gave the caller on one skill row it let them see. */
export type CallerSkillTier = SkillTier & { readonly [callerTierBrand]: true };

/**
 * The caller's tier on each `agent_skills` row of a query run as them. Only
 * rows they may see reach it, so the lowest answer is `view`.
 */
export const callerSkillTier = sql<CallerSkillTier>`CASE
  WHEN ${agentSkillWriteCondition("admin")} THEN 'admin'
  WHEN ${agentSkillWriteCondition("edit")} THEN 'edit'
  ELSE 'view' END`;

/**
 * What a write to a skill needs: the tier the caller holds on it and the
 * permission it spends. The permission caps a credential that carries less
 * than its member's role.
 */
const SKILL_WRITES = {
  /** Its text, files, draft, publication and others' proposals and notes. */
  edit: { tier: "edit", permission: "update" },
  /** The skill itself. */
  delete: { tier: "admin", permission: "delete" },
  /** Who has access to it. */
  share: { tier: "admin", permission: "delete" },
} as const;
export type SkillWrite = keyof typeof SKILL_WRITES;

/** The roles a grant of Admin gives anything beyond reading. */
export const SKILL_ADMIN_ROLES = ORGANIZATION_ROLE_NAMES.filter((role) =>
  roleAllows(role, { agentSkill: [SKILL_WRITES.share.permission] }),
);

const TIERS_WITH = {
  edit: ["edit", "admin"],
  admin: ["admin"],
} as const satisfies Record<
  (typeof SKILL_WRITES)[SkillWrite]["tier"],
  readonly SkillTier[]
>;

const spends = (memberRole: AuthorizedMemberRole, write: SkillWrite) =>
  hasMemberPermission(memberRole, {
    agentSkill: [SKILL_WRITES[write].permission],
  });

type MayWriteSkillOptions = {
  memberRole: AuthorizedMemberRole;
  skill: { tier: CallerSkillTier };
  write: SkillWrite;
};

/** A credential may be narrower than the membership the row policies see. */
export const permitsSkillDrafts = (memberRole: AuthorizedMemberRole) =>
  spends(memberRole, "edit");

export const mayWriteSkill = ({
  memberRole,
  skill,
  write,
}: MayWriteSkillOptions): boolean =>
  TIERS_WITH[SKILL_WRITES[write].tier].some((tier) => tier === skill.tier) &&
  spends(memberRole, write);

/** `mayWriteSkill` as a condition on the `agent_skills` rows of a query. */
export const skillWriteCondition = (
  memberRole: AuthorizedMemberRole,
  write: SkillWrite,
): SQL<boolean> =>
  spends(memberRole, write)
    ? sql<boolean>`${agentSkillWriteCondition(SKILL_WRITES[write].tier)}`
    : sql<boolean>`false`;

/**
 * Whether the member adds and ranks skills for the whole team. It says
 * nothing about one skill: what they may do to that is `mayWriteSkill`.
 */
export const managesTeamSkills = (
  memberRole: AuthorizedMemberRole,
  write: SkillWrite,
): boolean =>
  hasManagementPermission(memberRole, {
    agentSkill: [SKILL_WRITES[write].permission],
  });
