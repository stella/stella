import * as p from "drizzle-orm/pg-core";

import {
  CORPUS_FAMILIES,
  CORPUS_INDEX_GENERATION_MAX_LENGTH,
} from "@/api/lib/legal-search/corpus-generation-contract";
import { CORPUS_INDEX_ID_MAX_LENGTH } from "@/api/lib/legal-search/index-naming";

import { globalCaseLawPolicies, sql, timestamptz } from "./common";
import { corpusIndexGenerations } from "./corpus-index-generations";

/** Canonical jurisdiction codes, as `country` stores them in both families. */
const JURISDICTION_LENGTH = 3;

const familyValues = sql.raw(
  CORPUS_FAMILIES.map((family) => `'${family}'`).join(","),
);

/**
 * The seeding walk of one generation: one pass over every canonical row of
 * the family in id order, giving each row the generation routes a desired
 * state where it has none. A pass records, as it begins, the routes and the
 * jurisdictions routed at that moment; when it completes, it marks exactly
 * those routes seeded (`corpus_index_route_seedings`). The cursor and the
 * counts move in the transaction that seeds the page they describe, so the
 * row never claims more than was seeded.
 *
 * Once a pass has completed, every desired writer keeps the generation
 * seeded by projecting each changed row into every active generation in its
 * own transaction. A generation that leaves the active set stops receiving
 * those writes, so a database trigger on the registry's status deletes this
 * row, and its route rows with it, whenever the generation leaves the active
 * set or re-enters it, whichever code or release changes the status; a
 * deleted registration cascades.
 */
export const corpusIndexGenerationSeedingPasses = p.pgTable(
  "corpus_index_generation_seeding_passes",
  {
    family: p.text({ enum: CORPUS_FAMILIES }).notNull(),
    generation: p
      .varchar({ length: CORPUS_INDEX_GENERATION_MAX_LENGTH })
      .notNull(),
    /** The pass under way or last completed, counted from the first. */
    passNumber: p
      .bigint("pass_number", { mode: "number" })
      .default(1)
      .notNull(),
    /** When the pass began, on the database clock. */
    passStartedAt: timestamptz("pass_started_at").notNull(),
    /** The routes the pass marks seeded when it completes, taken as it began. */
    routeIndexIds: p
      .varchar("route_index_ids", { length: CORPUS_INDEX_ID_MAX_LENGTH })
      .array()
      .notNull(),
    /** The jurisdictions those routes held as the pass began. */
    routeJurisdictions: p
      .varchar("route_jurisdictions", { length: JURISDICTION_LENGTH })
      .array()
      .notNull(),
    /** The last canonical id the pass accounted for; null before its first page. */
    afterEntityId: p.uuid("after_entity_id"),
    /** Canonical rows the pass has walked. */
    walkedCount: p
      .bigint("walked_count", { mode: "number" })
      .default(0)
      .notNull(),
    /** Desired states the pass has written. */
    seededCount: p
      .bigint("seeded_count", { mode: "number" })
      .default(0)
      .notNull(),
    /**
     * Rows the pass passed over because their text had not settled and no
     * generation held them (`corpus-projectability.ts`): shown by none, and
     * seeded in every active generation by the transaction that settles them.
     */
    deferredCount: p
      .bigint("deferred_count", { mode: "number" })
      .default(0)
      .notNull(),
    /** When the pass walked its last page; null while it is under way. */
    completedAt: timestamptz("completed_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.primaryKey({
      name: "corpus_index_generation_seeding_passes_pkey",
      columns: [t.family, t.generation],
    }),
    p
      .foreignKey({
        name: "corpus_index_generation_seeding_passes_generation_fk",
        columns: [t.family, t.generation],
        foreignColumns: [
          corpusIndexGenerations.family,
          corpusIndexGenerations.generation,
        ],
      })
      .onDelete("cascade"),
    p.check(
      "corpus_index_generation_seeding_passes_family_values",
      sql`${t.family} IN (${familyValues})`,
    ),
    p.check(
      "corpus_index_generation_seeding_passes_counts",
      sql`${t.passNumber} > 0 AND ${t.walkedCount} >= 0 AND ${t.seededCount} >= 0 AND ${t.deferredCount} >= 0 AND ${t.seededCount} + ${t.deferredCount} <= ${t.walkedCount}`,
    ),
    p.check(
      "corpus_index_generation_seeding_passes_completed_shape",
      sql`${t.completedAt} IS NULL OR ${t.completedAt} >= ${t.passStartedAt}`,
    ),
    ...globalCaseLawPolicies(),
    // Row security is forced: the owner (the maintenance lane's root handle,
    // and the status trigger's function) reaches the rows through this policy.
    p.pgPolicy("corpus_index_generation_seeding_pass_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_generation_seeding_passes'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_generation_seeding_passes'::regclass)`,
    }),
  ],
);

/**
 * The decision-date walk of one route a generation declares walked by date
 * (`corpusIndexDateWalkedJurisdictions`): one pass over the route's
 * decisions by `coalesce(decision_date, '-infinity'), id`, undated first,
 * giving each a desired state where it has none, so the states' insert order
 * (`created_seq`) follows the dates. It runs before the generation's id pass,
 * which refuses the generation until every such walk has completed. The
 * cursor, the counts and the range of `created_seq` it made move in the
 * transaction that seeds the page they describe. A status change that takes
 * the generation out of the active set, or back into it, deletes the row, as
 * it deletes the seeding pass; a deleted registration cascades.
 */
export const corpusIndexRouteDateWalks = p.pgTable(
  "corpus_index_route_date_walks",
  {
    family: p.text({ enum: CORPUS_FAMILIES }).notNull(),
    generation: p
      .varchar({ length: CORPUS_INDEX_GENERATION_MAX_LENGTH })
      .notNull(),
    indexId: p
      .varchar("index_id", { length: CORPUS_INDEX_ID_MAX_LENGTH })
      .notNull(),
    /** When the walk began, on the database clock. */
    startedAt: timestamptz("started_at").notNull(),
    /**
     * The order date of the last decision the walk accounted for:
     * `-infinity` for an undated one. Null before the first page.
     */
    afterDate: p.date("after_date"),
    /** The id of that decision; null before the first page. */
    afterEntityId: p.uuid("after_entity_id"),
    /** Decisions the walk has walked. */
    walkedCount: p
      .bigint("walked_count", { mode: "number" })
      .default(0)
      .notNull(),
    /** Desired states the walk has written. */
    seededCount: p
      .bigint("seeded_count", { mode: "number" })
      .default(0)
      .notNull(),
    /** Decisions passed over as not projectable and held by no generation. */
    deferredCount: p
      .bigint("deferred_count", { mode: "number" })
      .default(0)
      .notNull(),
    /** The lowest `created_seq` of a state the walk wrote; null before one. */
    firstSeq: p.bigint("first_seq", { mode: "number" }),
    /** The highest `created_seq` of a state the walk wrote; null before one. */
    lastSeq: p.bigint("last_seq", { mode: "number" }),
    /** When the walk walked its last page; null while it is under way. */
    completedAt: timestamptz("completed_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.primaryKey({
      name: "corpus_index_route_date_walks_pkey",
      columns: [t.family, t.generation, t.indexId],
    }),
    p
      .foreignKey({
        name: "corpus_index_route_date_walks_generation_fk",
        columns: [t.family, t.generation],
        foreignColumns: [
          corpusIndexGenerations.family,
          corpusIndexGenerations.generation,
        ],
      })
      .onDelete("cascade"),
    p.check(
      "corpus_index_route_date_walks_family_values",
      sql`${t.family} IN (${familyValues})`,
    ),
    p.check(
      "corpus_index_route_date_walks_index_shape",
      sql`${t.indexId} ~ '^[a-z0-9_]+$'`,
    ),
    p.check(
      "corpus_index_route_date_walks_cursor_shape",
      sql`(${t.afterDate} IS NULL) = (${t.afterEntityId} IS NULL)`,
    ),
    p.check(
      "corpus_index_route_date_walks_counts",
      sql`${t.walkedCount} >= 0 AND ${t.seededCount} >= 0 AND ${t.deferredCount} >= 0 AND ${t.seededCount} + ${t.deferredCount} <= ${t.walkedCount}`,
    ),
    p.check(
      "corpus_index_route_date_walks_seq_shape",
      sql`(${t.firstSeq} IS NULL) = (${t.lastSeq} IS NULL) AND (${t.firstSeq} IS NULL) = (${t.seededCount} = 0) AND (${t.firstSeq} IS NULL OR ${t.firstSeq} <= ${t.lastSeq})`,
    ),
    p.check(
      "corpus_index_route_date_walks_completed_shape",
      sql`${t.completedAt} IS NULL OR ${t.completedAt} >= ${t.startedAt}`,
    ),
    ...globalCaseLawPolicies(),
    // Row security is forced: the owner (the maintenance lane's root handle,
    // and the status trigger's function) reaches the rows through this policy.
    p.pgPolicy("corpus_index_route_date_walk_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_route_date_walks'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_route_date_walks'::regclass)`,
    }),
  ],
);

/**
 * One route (physical index) of a generation that a completed seeding pass
 * covered: every canonical row the route held when that pass began was given
 * a desired state by the pass or by its writer. A route with no row here is
 * unseeded: it did not exist when the last pass began, so nothing walked it.
 * `jurisdictions` are the jurisdictions the pass found routed; a jurisdiction
 * routed to the index later is not covered, and the reader treats the route
 * as unseeded until a pass that saw it completes.
 */
export const corpusIndexRouteSeedings = p.pgTable(
  "corpus_index_route_seedings",
  {
    family: p.text({ enum: CORPUS_FAMILIES }).notNull(),
    generation: p
      .varchar({ length: CORPUS_INDEX_GENERATION_MAX_LENGTH })
      .notNull(),
    indexId: p
      .varchar("index_id", { length: CORPUS_INDEX_ID_MAX_LENGTH })
      .notNull(),
    /** The jurisdictions routed when the covering pass began. */
    jurisdictions: p.varchar({ length: JURISDICTION_LENGTH }).array().notNull(),
    /** The pass that covered the route. */
    passNumber: p.bigint("pass_number", { mode: "number" }).notNull(),
    /** When that pass began. */
    passStartedAt: timestamptz("pass_started_at").notNull(),
    /** When that pass completed. */
    seededAt: timestamptz("seeded_at").notNull(),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at")
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    p.primaryKey({
      name: "corpus_index_route_seedings_pkey",
      columns: [t.family, t.generation, t.indexId],
    }),
    p
      .foreignKey({
        name: "corpus_index_route_seedings_pass_fk",
        columns: [t.family, t.generation],
        foreignColumns: [
          corpusIndexGenerationSeedingPasses.family,
          corpusIndexGenerationSeedingPasses.generation,
        ],
      })
      .onDelete("cascade"),
    p.check(
      "corpus_index_route_seedings_family_values",
      sql`${t.family} IN (${familyValues})`,
    ),
    p.check(
      "corpus_index_route_seedings_index_shape",
      sql`${t.indexId} ~ '^[a-z0-9_]+$'`,
    ),
    p.check(
      "corpus_index_route_seedings_pass_shape",
      sql`${t.passNumber} > 0 AND ${t.seededAt} >= ${t.passStartedAt}`,
    ),
    ...globalCaseLawPolicies(),
    // Row security is forced: the owner (the maintenance lane's root handle,
    // and the status trigger's function) reaches the rows through this policy.
    p.pgPolicy("corpus_index_route_seeding_owner_access", {
      for: "all",
      to: "public",
      using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_route_seedings'::regclass)`,
      withCheck: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.corpus_index_route_seedings'::regclass)`,
    }),
  ],
);
