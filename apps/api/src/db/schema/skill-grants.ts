import * as p from "drizzle-orm/pg-core";

import { agentSkillGrantPolicies } from "@/api/db/rls";

import {
  member,
  organization,
  safeOrganizationId,
  safeUuid,
  sql,
  timestamptz,
  user,
} from "./common";
import { organizationGroups } from "./organization-groups";
import { agentSkills } from "./skills";

export const SKILL_TIERS = ["view", "edit", "admin"] as const;
export type SkillTier = (typeof SKILL_TIERS)[number];
export const SKILL_GRANTEE_TYPES = ["organization", "group", "user"] as const;

export const agentSkillGrants = p.pgTable(
  "agent_skill_grants",
  {
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // Null covers all team skills in this organization.
    skillId: safeUuid<"agentSkill">("skill_id"),
    granteeType: p
      .text("grantee_type", { enum: SKILL_GRANTEE_TYPES })
      .notNull(),
    granteeGroupId: safeUuid<"organizationGroup">("grantee_group_id"),
    granteeUserId: p.text("grantee_user_id"),
    tier: p.text("tier", { enum: SKILL_TIERS }).notNull(),
    createdBy: p
      .text("created_by")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [
    p.check(
      "agent_skill_grants_target_check",
      sql`
      (${t.granteeType} = 'organization' AND ${t.granteeGroupId} IS NULL AND ${t.granteeUserId} IS NULL)
      OR (${t.granteeType} = 'group' AND ${t.granteeGroupId} IS NOT NULL AND ${t.granteeUserId} IS NULL)
      OR (${t.granteeType} = 'user' AND ${t.granteeGroupId} IS NULL AND ${t.granteeUserId} IS NOT NULL)`,
    ),
    p.check(
      "agent_skill_grants_tier_check",
      sql`${t.tier} IN (${sql.join(
        SKILL_TIERS.map((tier) => sql`${tier}`),
        sql`, `,
      )})`,
    ),
    p
      .unique("agent_skill_grants_target_unique")
      .on(
        t.organizationId,
        t.skillId,
        t.granteeType,
        t.granteeGroupId,
        t.granteeUserId,
      )
      .nullsNotDistinct(),
    p
      .foreignKey({
        name: "agent_skill_grants_skill_fk",
        columns: [t.skillId, t.organizationId],
        foreignColumns: [agentSkills.id, agentSkills.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "agent_skill_grants_group_fk",
        columns: [t.granteeGroupId, t.organizationId],
        foreignColumns: [
          organizationGroups.id,
          organizationGroups.organizationId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "agent_skill_grants_member_fk",
        columns: [t.organizationId, t.granteeUserId],
        foreignColumns: [member.organizationId, member.userId],
      })
      .onDelete("cascade"),
    p.index("agent_skill_grants_org_skill_idx").on(t.organizationId, t.skillId),
    p
      .index("agent_skill_grants_org_group_idx")
      .on(t.organizationId, t.granteeGroupId)
      .where(sql`grantee_group_id IS NOT NULL`),
    p
      .index("agent_skill_grants_org_user_idx")
      .on(t.organizationId, t.granteeUserId)
      .where(sql`grantee_user_id IS NOT NULL`),
    ...agentSkillGrantPolicies(),
  ],
);
