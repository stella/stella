import * as p from "drizzle-orm/pg-core";

import {
  agentSkillDraftFilePolicies,
  agentSkillDraftPolicies,
} from "@/api/db/rls";

import { reviewResetOwnerPolicies } from "../review-reset-policies";
import {
  jsonb,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  sql,
  timestamptz,
  user,
} from "./common";
import type { AgentSkillInvocation } from "./files-views";
import { agentSkillResources, agentSkills } from "./skills";

/** The columns of a skill its draft may replace, apart from the body. */
export type SkillDraftFields = {
  command?: string | null;
  compatibility?: string | null;
  description?: string;
  invocation?: AgentSkillInvocation;
  license?: string | null;
  metadata?: Record<string, string>;
  name?: string;
  /** The slug a renamed skill takes when the draft is published. */
  slug?: string;
  version?: string | null;
};

/**
 * The unpublished changes to a published skill, one shared draft per skill.
 * It holds only what differs from the published row, so a published change to
 * anything the draft leaves alone carries through. The row outlives a
 * publication or a discard: it is emptied, and its `copy_writes` keeps
 * counting, so a version a client read before is never valid again.
 */
export const agentSkillDrafts = p.pgTable(
  "agent_skill_drafts",
  {
    skillId: safeUuid<"agentSkill">("skill_id")
      .primaryKey()
      .references(() => agentSkills.id, { onDelete: "cascade" }),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    // The changed columns by name; an absent one is as published.
    fields: jsonb().$type<SkillDraftFields>().notNull().default({}),
    // The changed instructions; null when they are as published.
    body: p.text(),
    // Digest of the published instructions the changed ones started from. A
    // different published digest means both sides changed them.
    baseBodySha256: p.varchar("base_body_sha256", { length: 64 }),
    // The hash the skill would store if the draft were published now; null
    // while nothing is unpublished, so a chat stops trusting a discarded one.
    contentHash: p.varchar("content_hash", { length: 64 }),
    // Who last changed the instructions or the columns; files carry their own.
    textUpdatedBy: p.text("text_updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Writes to the draft so far, its publications and discards included.
    copyWrites: p.integer("copy_writes").notNull().default(1),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    p.check(
      "agent_skill_drafts_body_base_check",
      sql`(${table.body} IS NULL) = (${table.baseBodySha256} IS NULL)`,
    ),
    p.index("agent_skill_drafts_org_idx").on(table.organizationId),
    ...agentSkillDraftPolicies(),
    ...reviewResetOwnerPolicies("agent_skill_drafts"),
  ],
);

/**
 * One changed file of a draft. `resourceId` names the published file it
 * changes (null adds one), `path` where the file goes (null removes it), and
 * `content` its new text (null keeps the published text and only moves it).
 */
export const agentSkillDraftFiles = p.pgTable(
  "agent_skill_draft_files",
  {
    // An added file keeps this id when it is published.
    id: pUuid<"agentSkillResource">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    skillId: safeUuid<"agentSkill">("skill_id").notNull(),
    resourceId: safeUuid<"agentSkillResource">("resource_id"),
    path: p.varchar({ length: 512 }),
    content: p.text(),
    sizeBytes: p.integer("size_bytes"),
    // The uploaded bytes of a new file, as on `agent_skill_resources`.
    originalS3Key: p.text("original_s3_key"),
    originalSha256: p.varchar("original_sha256", { length: 64 }),
    originalSizeBytes: p.integer("original_size_bytes"),
    originalMediaType: p.text("original_media_type"),
    updatedBy: p.text("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        columns: [table.skillId],
        foreignColumns: [agentSkillDrafts.skillId],
        name: "agent_skill_draft_files_draft_fk",
      })
      .onDelete("cascade"),
    // No cascade: `detach_agent_skill_draft_file` turns the row of a deleted
    // published file into an added one, so the draft's text outlives it.
    p.foreignKey({
      columns: [table.resourceId],
      foreignColumns: [agentSkillResources.id],
      name: "agent_skill_draft_files_resource_fk",
    }),
    p.check(
      "agent_skill_draft_files_change_check",
      sql`(${table.resourceId} IS NOT NULL OR ${table.content} IS NOT NULL)
        AND (${table.path} IS NOT NULL OR ${table.content} IS NULL)
        AND (${table.content} IS NULL) = (${table.sizeBytes} IS NULL)
        AND (${table.content} IS NOT NULL OR ${table.originalS3Key} IS NULL)`,
    ),
    p
      .uniqueIndex("agent_skill_draft_files_skill_path_uidx")
      .on(table.skillId, table.path),
    p.uniqueIndex("agent_skill_draft_files_resource_uidx").on(table.resourceId),
    p
      .index("agent_skill_draft_files_org_skill_idx")
      .on(table.organizationId, table.skillId),
    // The cleanup intent policy refuses a key a draft file already names.
    p
      .index("agent_skill_draft_files_original_s3_key_idx")
      .on(table.originalS3Key)
      .where(sql`original_s3_key IS NOT NULL`),
    ...agentSkillDraftFilePolicies(),
  ],
);
