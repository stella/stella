import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  user,
  wsOrganizationReadOnlyPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { USAGE_SERVICE_TIERS } from "./skills";

const isOwner = sql.raw(
  `current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.waiting_extraction_starts'::regclass)`,
);

const SERVICE_TIER_SQL_VALUES = USAGE_SERVICE_TIERS.map((tier) =>
  sql.raw(`'${tier}'`),
);

/**
 * Extractions people asked for while another run held the matter. Each row is
 * one start as it was asked, and leaves once a run took it over or its
 * requester may no longer start it.
 */
export const waitingExtractionStarts = p.pgTable(
  "waiting_extraction_starts",
  {
    /** The id of the run this start becomes, so a repeated start is the same run. */
    id: pUuid<"extractionRun">().primaryKey(),
    organizationId: safeOrganizationId("organization_id").notNull(),
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    requestedBy: p
      .text("requested_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    serviceTier: p
      .text("service_tier", { enum: USAGE_SERVICE_TIERS })
      .notNull(),
    /** The documents asked for, in the order to work on them; null means every document of the matter. */
    entityIds: safeUuid<"entity">("entity_ids").array(),
    /** The columns asked for; null means every column that needs work. */
    propertyIds: safeUuid<"property">("property_ids").array(),
    /** SHA-256 of the sorted document and column ids, which are too long to index. */
    scopeHash: p.varchar("scope_hash", { length: 64 }).notNull(),
    /** Tries used so far; one that met another run is not counted. */
    attempts: p.integer().notNull().default(0),
    /** When the start is next due; a taken one is due again once its lease ends. */
    nextAttemptAt: timestamptz("next_attempt_at").notNull().defaultNow(),
    /** Who holds the start for a try; only that holder may change or delete it. */
    leaseId: p.uuid("lease_id"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .foreignKey({
        name: "waiting_extraction_starts_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .uniqueIndex("waiting_extraction_starts_scope_uidx")
      .on(
        table.workspaceId,
        table.requestedBy,
        table.serviceTier,
        table.scopeHash,
      ),
    p
      .index("waiting_extraction_starts_due_idx")
      .on(table.nextAttemptAt, table.workspaceId),
    p.index("waiting_extraction_starts_requested_by_idx").on(table.requestedBy),
    p.check(
      "waiting_extraction_starts_service_tier_check",
      sql`${table.serviceTier} IN (${sql.join(SERVICE_TIER_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "waiting_extraction_starts_scope_check",
      sql`(${table.entityIds} IS NULL OR cardinality(${table.entityIds}) > 0) AND (${table.propertyIds} IS NULL OR cardinality(${table.propertyIds}) > 0)`,
    ),
    p.check(
      "waiting_extraction_starts_attempts_check",
      sql`${table.attempts} >= 0`,
    ),
    p.pgPolicy("waiting_extraction_starts_owner", {
      for: "all",
      to: "public",
      using: isOwner,
      withCheck: isOwner,
    }),
    ...wsOrganizationReadOnlyPolicies("waiting_extraction_starts"),
  ],
);
