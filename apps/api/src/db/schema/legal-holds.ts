import * as p from "drizzle-orm/pg-core";

import { entityFeaturePolicies } from "@/api/db/entity-feature-policies";

import {
  organization,
  organizationCheck,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  stella,
  timestamptz,
  user,
} from "./common";
import { workspaces } from "./contacts";
import { entities } from "./entities";

export const LEGAL_HOLD_SCOPES = ["matter", "entity"] as const;

export const legalHolds = p.pgTable(
  "legal_holds",
  {
    id: pUuid<"legalHold">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    scopeType: p.text("scope_type", { enum: LEGAL_HOLD_SCOPES }).notNull(),
    workspaceId: safeWorkspaceId("workspace_id"),
    entityId: safeUuid<"entity">("entity_id").references(() => entities.id, {
      onDelete: "restrict",
    }),
    reason: p.text("reason").notNull(),
    // Actor identities are durable audit evidence; account erasure must not cascade them.
    placedBy: p.text("placed_by").notNull(),
    placedAt: timestamptz("placed_at").notNull().defaultNow(),
    releasedBy: p.text("released_by"),
    releasedAt: timestamptz("released_at"),
    releaseReason: p.text("release_reason"),
  },
  (table) => [
    // An item hold names its item as scope context and holds none of its content.
    ...entityFeaturePolicies(
      table,
      new Map([[table.entityId, { target: "entities", kind: "context" }]]),
    ),
    // The matter must belong to the hold's organization.
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "legal_holds_workspace_organization_fk",
      })
      .onDelete("restrict"),
    p.check(
      "legal_holds_scope_check",
      sql`(${table.scopeType} = 'matter' AND ${table.workspaceId} IS NOT NULL AND ${table.entityId} IS NULL) OR (${table.scopeType} = 'entity' AND ${table.entityId} IS NOT NULL AND ${table.workspaceId} IS NULL)`,
    ),
    p.check("legal_holds_reason_check", sql`${table.reason} ~ '[^[:space:]]'`),
    p.check(
      "legal_holds_release_check",
      sql`(${table.releasedAt} IS NULL AND ${table.releasedBy} IS NULL AND ${table.releaseReason} IS NULL) OR (${table.releasedAt} IS NOT NULL AND ${table.releasedBy} IS NOT NULL AND ${table.releaseReason} IS NOT NULL AND ${table.releaseReason} ~ '[^[:space:]]')`,
    ),
    p
      .index("legal_holds_active_org_idx")
      .on(table.organizationId, table.workspaceId, table.entityId)
      .where(sql`${table.releasedAt} IS NULL`),
    // The sweeps ask whether an organization released a hold only lately.
    p
      .index("legal_holds_released_org_idx")
      .on(table.organizationId, table.releasedAt)
      .where(sql`${table.releasedAt} IS NOT NULL`),
    // The app role places, reads and releases holds but never deletes one:
    // the migration withholds DELETE, and no delete policy admits it.
    p.pgPolicy("organization_select", {
      for: "select",
      to: stella,
      using: organizationCheck,
    }),
    p.pgPolicy("organization_insert", {
      for: "insert",
      to: stella,
      withCheck: organizationCheck,
    }),
    p.pgPolicy("organization_update", {
      for: "update",
      to: stella,
      using: organizationCheck,
    }),
    p.pgPolicy("legal_holds_owner_access", {
      as: "permissive",
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_holds'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.legal_holds'::regclass)`,
    }),
  ],
);

/**
 * A deleted matter with derived records (`MATTER_DERIVED_RECORDS`) a legal
 * hold on another matter still retains. The matter's deletion records it and
 * `legalHolds.finishMatterDeletions` removes those records once no hold
 * retains them, then this row. The matter is gone, so its id is a plain
 * column. Owner connection only: no policy admits the request role.
 */
export const matterDeletionRemainders = p.pgTable.withRLS(
  "matter_deletion_remainders",
  {
    workspaceId: safeWorkspaceId("workspace_id").primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    deletedAt: timestamptz("deleted_at").notNull().defaultNow(),
    /** When the sweep last looked; it takes the least recent first. */
    checkedAt: timestamptz("checked_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .index("matter_deletion_remainders_organization_idx")
      .on(table.organizationId),
    p
      .index("matter_deletion_remainders_checked_at_idx")
      .on(table.checkedAt, table.workspaceId),
  ],
);

/**
 * A deleted account with content (`organizationsWithAccountContent`) a legal
 * hold in the organization still retains. The account's deletion records it
 * and `legalHolds.finishAccountDeletions` deletes that content once no hold
 * retains it, then this row. The user row outlives the account, anonymised.
 * Owner connection only: no policy admits the request role.
 */
export const accountDeletionRemainders = p.pgTable.withRLS(
  "account_deletion_remainders",
  {
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    deletedAt: timestamptz("deleted_at").notNull().defaultNow(),
    /** When the sweep last looked; it takes the least recent first. */
    checkedAt: timestamptz("checked_at").notNull().defaultNow(),
    /** Why the last look failed, reported once; null when it did not. */
    failureReason: p.text("failure_reason"),
  },
  (table) => [
    p.primaryKey({ columns: [table.userId, table.organizationId] }),
    p
      .index("account_deletion_remainders_organization_idx")
      .on(table.organizationId),
    p
      .index("account_deletion_remainders_checked_at_idx")
      .on(table.checkedAt, table.userId, table.organizationId),
    // Every run counts the accounts that fail; there are few beside the rest.
    p
      .index("account_deletion_remainders_failing_idx")
      .on(table.organizationId, table.userId)
      .where(sql`${table.failureReason} IS NOT NULL`),
  ],
);
