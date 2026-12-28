import * as p from "drizzle-orm/pg-core";

import {
  SKILL_BUILD_BOOK_USES,
  SKILL_BUILD_LIMITS,
  SKILL_BUILD_MODES,
} from "@stll/api-contract/skill-build";
import type {
  SkillBuildBookUse,
  SkillBuildCheck,
  SkillBuildFolderEntry,
  SkillBuildMode,
  SkillBuildSource,
} from "@stll/api-contract/skill-build";

import { chatThreads } from "./chat";
import {
  jsonb,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  skillBuildPolicies,
  sql,
  timestamptz,
  user,
} from "./common";
import { agentSkills } from "./skills";

const sqlValueList = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  );

/**
 * How one skill is built: private to its author, one per build chat. It
 * outlives the chat once a skill was saved from it; a trigger removes a build
 * that has neither a chat nor a skill. Other members learn only
 * `stella_skill_citation_check_state`.
 */
export const skillBuilds = p.pgTable(
  "skill_builds",
  {
    id: pUuid<"skillBuild">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    threadId: safeUuid<"chatThread">("thread_id").references(
      () => chatThreads.id,
      { onDelete: "set null" },
    ),
    /** Null until the first save. */
    skillId: safeUuid<"agentSkill">("skill_id"),
    mode: p
      .varchar({ length: 16, enum: SKILL_BUILD_MODES })
      .$type<SkillBuildMode>()
      .notNull(),
    country: p.varchar({ length: 3 }),
    language: p.varchar({ length: 35 }),
    /** Null: not asked yet. */
    bookUse: p
      .varchar("book_use", { length: 16, enum: SKILL_BUILD_BOOK_USES })
      .$type<SkillBuildBookUse>(),
    sources: jsonb().$type<SkillBuildSource[]>().notNull().default([]),
    folders: jsonb().$type<SkillBuildFolderEntry[]>().notNull().default([]),
    checks: jsonb().$type<SkillBuildCheck[]>().notNull().default([]),
    // A check may precede the first save of the skill.
    checkBasis: p.varchar("check_basis", { length: 64 }),
    checkedAt: timestamptz("checked_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.skillId, table.organizationId],
        foreignColumns: [agentSkills.id, agentSkills.organizationId],
        name: "skill_builds_skill_organization_fk",
      })
      .onDelete("cascade"),
    p.uniqueIndex("skill_builds_thread_uidx").on(table.threadId),
    // Brought files are recorded once, however often the request is sent.
    p
      .uniqueIndex("skill_builds_own_files_uidx")
      .on(table.organizationId, table.userId, table.skillId)
      .where(sql`mode = 'own_files'`),
    p
      .index("skill_builds_skill_idx")
      .on(table.skillId, table.organizationId)
      .where(sql`skill_id IS NOT NULL`),
    p
      .index("skill_builds_org_user_idx")
      .on(table.organizationId, table.userId, table.id),
    p.index("skill_builds_user_idx").on(table.userId),
    p.check(
      "skill_builds_mode_check",
      sql`${table.mode} IN (${sqlValueList(SKILL_BUILD_MODES)})`,
    ),
    p.check(
      "skill_builds_book_use_check",
      sql`${table.bookUse} IN (${sqlValueList(SKILL_BUILD_BOOK_USES)})`,
    ),
    p.check(
      "skill_builds_lists_check",
      sql`CASE WHEN jsonb_typeof(${table.sources}) = 'array' AND jsonb_typeof(${table.folders}) = 'array' AND jsonb_typeof(${table.checks}) = 'array' THEN jsonb_array_length(${table.sources}) <= ${sql.raw(String(SKILL_BUILD_LIMITS.sources))} AND jsonb_array_length(${table.folders}) <= ${sql.raw(String(SKILL_BUILD_LIMITS.folderEntries))} AND jsonb_array_length(${table.checks}) <= ${sql.raw(String(SKILL_BUILD_LIMITS.checks))} ELSE false END`,
    ),
    ...skillBuildPolicies(),
  ],
);
