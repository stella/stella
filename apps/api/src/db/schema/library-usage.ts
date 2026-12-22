import * as p from "drizzle-orm/pg-core";

import {
  libraryUsageEventPolicies,
  libraryUsageItemPolicies,
} from "@/api/db/rls";

import {
  organization,
  safeOrganizationId,
  safeUuid,
  sql,
  timestamptz,
  user,
} from "./common";
import { playbookDefinitions } from "./properties";
import { agentSkills } from "./skills";
import { styleSets } from "./style-sets";
import { templates } from "./templates";

/** The library kinds whose uses are counted. Clauses are not: no server event
 *  marks a clause as used. */
export const LIBRARY_USAGE_ITEM_KINDS = [
  "skill",
  "template",
  "playbook",
  "style_set",
] as const;

export type LibraryUsageItemKind = (typeof LIBRARY_USAGE_ITEM_KINDS)[number];

/**
 * The item id the built-in stella style is counted under. It has no row of
 * its own, so it is the one `style_set` item without a `style_set_id`; no
 * minted id is ever the nil UUID.
 */
export const BUILT_IN_STYLE_USAGE_ITEM_ID =
  "00000000-0000-0000-0000-000000000000";

/** Days a use counts for. */
export const LIBRARY_USAGE_WINDOW_DAYS = 90;

/** Weekly buckets the window is drawn as, oldest first. Ninety days are
 *  twelve weeks and six days, so the oldest bucket holds six days. */
export const LIBRARY_USAGE_WEEKS = 13;

const itemKindValues = sql.join(
  LIBRARY_USAGE_ITEM_KINDS.map((kind) => sql.raw(`'${kind}'`)),
  sql`, `,
);

const tableOwner = (table: string) =>
  sql.raw(
    `current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.${table}'::regclass)`,
  );

/**
 * One library item's usage over the last ninety days, for one organization:
 * how often it was used, by how many people, and per week. The scheduled
 * recount derives every count from `library_usage_events`, so a replayed or
 * overlapping recount writes the same numbers. A row exists once the item was
 * first used; deleting the item deletes the row and its uses.
 */
export const libraryUsageItems = p.pgTable(
  "library_usage_items",
  {
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The library kind of the item. */
    itemKind: p.text("item_kind", { enum: LIBRARY_USAGE_ITEM_KINDS }).notNull(),
    /** The item, whatever its kind: the id in the kind's own column, or
     *  `BUILT_IN_STYLE_USAGE_ITEM_ID` for the built-in stella style. */
    itemId: p.uuid("item_id").notNull(),
    /** The skill this row counts; set exactly when the kind is `skill`. */
    skillId: safeUuid<"agentSkill">("skill_id"),
    /** The template this row counts; set exactly when the kind is `template`. */
    templateId: safeUuid<"template">("template_id"),
    /** The playbook this row counts; set exactly when the kind is `playbook`. */
    playbookId: safeUuid<"playbookDefinition">("playbook_id"),
    /** The saved style set this row counts; null for the built-in style. */
    styleSetId: safeUuid<"styleSet">("style_set_id"),
    /** Uses in the ninety days ending on `window_end_on`. */
    uses90d: p.integer("uses_90d").notNull().default(0),
    /** Distinct people behind `uses_90d`. */
    people90d: p.integer("people_90d").notNull().default(0),
    /** Uses per week of the same window, oldest week first. */
    weeklyUses: p
      .integer("weekly_uses")
      .array()
      .notNull()
      .default(sql`'{0,0,0,0,0,0,0,0,0,0,0,0,0}'::integer[]`),
    /** The UTC day the counted window ends on; null until first counted. */
    windowEndOn: p.date("window_end_on", { mode: "string" }),
    /** When the counts must be derived again: a use was recorded, the window
     *  moves to the next day, or an account was erased. Null while current. */
    refreshDueAt: timestamptz("refresh_due_at"),
    /** When the counts were last derived. */
    refreshedAt: timestamptz("refreshed_at"),
    /** Uses of the item whatever their age: the recount adds each recorded
     *  use once, and nothing (expiry, erasure, a later recount) takes one
     *  away. A template's uses before uses were recorded are carried in. */
    allTimeUses: p.integer("all_time_uses").notNull().default(0),
    /** When the item was last used, whatever the window; null until a use
     *  is counted. */
    lastUsedAt: timestamptz("last_used_at"),
  },
  (table) => [
    p.primaryKey({
      name: "library_usage_items_pkey",
      columns: [table.organizationId, table.itemKind, table.itemId],
    }),
    p.check(
      "library_usage_items_kind_check",
      sql`${table.itemKind} IN (${itemKindValues})`,
    ),
    // The item id and the kind's own column name the same item, and no other
    // kind's column is set; COALESCE because a CHECK admits NULL.
    p.check(
      "library_usage_items_item_check",
      sql`COALESCE(CASE ${table.itemKind}
        WHEN 'skill' THEN ${table.skillId} = ${table.itemId} AND num_nonnulls(${table.templateId}, ${table.playbookId}, ${table.styleSetId}) = 0
        WHEN 'template' THEN ${table.templateId} = ${table.itemId} AND num_nonnulls(${table.skillId}, ${table.playbookId}, ${table.styleSetId}) = 0
        WHEN 'playbook' THEN ${table.playbookId} = ${table.itemId} AND num_nonnulls(${table.skillId}, ${table.templateId}, ${table.styleSetId}) = 0
        WHEN 'style_set' THEN num_nonnulls(${table.skillId}, ${table.templateId}, ${table.playbookId}) = 0 AND (${table.styleSetId} = ${table.itemId} OR (${table.styleSetId} IS NULL AND ${table.itemId} = ${sql.raw(`'${BUILT_IN_STYLE_USAGE_ITEM_ID}'::uuid`)}))
      END, false)`,
    ),
    p.check(
      "library_usage_items_counts_check",
      sql`${table.uses90d} >= 0 AND ${table.people90d} >= 0 AND ${table.people90d} <= ${table.uses90d}`,
    ),
    p.check(
      "library_usage_items_weekly_uses_check",
      sql`cardinality(${table.weeklyUses}) = ${sql.raw(String(LIBRARY_USAGE_WEEKS))}`,
    ),
    // The recount's queue: only rows waiting for one.
    p
      .index("library_usage_items_refresh_due_idx")
      .on(table.refreshDueAt)
      .where(sql`${table.refreshDueAt} IS NOT NULL`),
    // A library page ordered by use within one organization and kind.
    p
      .index("library_usage_items_org_kind_uses_idx")
      .on(
        table.organizationId,
        table.itemKind,
        table.uses90d.desc(),
        table.itemId,
      ),
    // An item is counted in its own organization only: the keys carry the
    // organization, which row security does not apply to. A key with a null
    // item column is not checked (MATCH SIMPLE), so the built-in style, which
    // has no style set, needs no row to point at.
    p
      .foreignKey({
        name: "library_usage_items_skill_fk",
        columns: [table.skillId, table.organizationId],
        foreignColumns: [agentSkills.id, agentSkills.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "library_usage_items_template_fk",
        columns: [table.templateId, table.organizationId],
        foreignColumns: [templates.id, templates.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "library_usage_items_playbook_fk",
        columns: [table.playbookId, table.organizationId],
        foreignColumns: [
          playbookDefinitions.id,
          playbookDefinitions.organizationId,
        ],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "library_usage_items_style_set_fk",
        columns: [table.styleSetId, table.organizationId],
        foreignColumns: [styleSets.id, styleSets.organizationId],
      })
      .onDelete("cascade"),
    // Deleting an item finds its row through these.
    p
      .index("library_usage_items_skill_idx")
      .on(table.skillId)
      .where(sql`${table.skillId} IS NOT NULL`),
    p
      .index("library_usage_items_template_idx")
      .on(table.templateId)
      .where(sql`${table.templateId} IS NOT NULL`),
    p
      .index("library_usage_items_playbook_idx")
      .on(table.playbookId)
      .where(sql`${table.playbookId} IS NOT NULL`),
    p
      .index("library_usage_items_style_set_idx")
      .on(table.styleSetId)
      .where(sql`${table.styleSetId} IS NOT NULL`),
    ...libraryUsageItemPolicies(),
    // Row security is forced, so the owning role (the recount, account and
    // organization deletion) is admitted by name.
    p.pgPolicy("library_usage_items_owner", {
      for: "all",
      to: "public",
      using: tableOwner("library_usage_items"),
      withCheck: tableOwner("library_usage_items"),
    }),
  ],
);

/**
 * One counted use of a library item: a fill that delivered a document or a
 * download, a skill handed to an agent, a playbook run, a document or
 * template started from a style. The operation key names the operation, so a
 * retry or replay of it records nothing new. Kept for ninety days, then
 * purged; the person is recorded only so distinct people can be counted and
 * their uses erased with their account.
 */
export const libraryUsageEvents = p.pgTable(
  "library_usage_events",
  {
    organizationId: safeOrganizationId("organization_id").notNull(),
    /** The library kind of the item used. */
    itemKind: p.text("item_kind", { enum: LIBRARY_USAGE_ITEM_KINDS }).notNull(),
    /** The item used, as `library_usage_items` names it. */
    itemId: p.uuid("item_id").notNull(),
    /** The operation that used the item, `source:id`: one use per operation. */
    operationKey: p.varchar("operation_key", { length: 200 }).notNull(),
    /** Who used it. */
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** When the use happened. */
    occurredAt: timestamptz("occurred_at").notNull().defaultNow(),
    /** Whether the recount has added this use to its item's all-time count;
     *  an uncounted use is never purged. */
    allTimeCounted: p.boolean("all_time_counted").notNull().default(false),
  },
  (table) => [
    p.primaryKey({
      name: "library_usage_events_pkey",
      columns: [
        table.organizationId,
        table.itemKind,
        table.itemId,
        table.operationKey,
      ],
    }),
    p
      .foreignKey({
        name: "library_usage_events_item_fk",
        columns: [table.organizationId, table.itemKind, table.itemId],
        foreignColumns: [
          libraryUsageItems.organizationId,
          libraryUsageItems.itemKind,
          libraryUsageItems.itemId,
        ],
      })
      .onDelete("cascade"),
    p.check(
      "library_usage_events_operation_key_check",
      sql`${table.operationKey} ~ '^[a-z][a-z-]*:[^[:space:]]+$'`,
    ),
    // The recount reads one item's window with the people in it.
    p
      .index("library_usage_events_item_window_idx")
      .on(
        table.organizationId,
        table.itemKind,
        table.itemId,
        table.occurredAt,
        table.userId,
      ),
    // The recount finds an item's uses its all-time count has not taken yet
    // without reading the ones it has.
    p
      .index("library_usage_events_uncounted_idx")
      .on(table.organizationId, table.itemKind, table.itemId)
      .where(sql`NOT ${table.allTimeCounted}`),
    // The expiry purge walks the oldest uses first.
    p.index("library_usage_events_occurred_at_idx").on(table.occurredAt),
    // Account erasure finds a person's uses.
    p.index("library_usage_events_user_idx").on(table.userId),
    ...libraryUsageEventPolicies(),
    p.pgPolicy("library_usage_events_owner", {
      for: "all",
      to: "public",
      using: tableOwner("library_usage_events"),
      withCheck: tableOwner("library_usage_events"),
    }),
  ],
);
