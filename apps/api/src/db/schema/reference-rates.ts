import * as p from "drizzle-orm/pg-core";

import { globalCaseLawPolicies, sql, timestamptz } from "./common";

/** Why the last refresh of a series stored nothing. */
export const REFERENCE_RATE_REFRESH_FAILURE_CODES = [
  "fetch-failed",
  "parse-failed",
  "history-diverged",
  "unexpected-error",
] as const;

export type ReferenceRateRefreshFailureCode =
  (typeof REFERENCE_RATE_REFRESH_FAILURE_CODES)[number];

/**
 * One official interest-rate series a statute refers to (the ČNB two-week repo
 * rate, the ECB main refinancing rate). The row records where the history is
 * read from and how far the stored history is known to be complete: through
 * the Prague day of `lastSuccessAt`.
 */
export const referenceRateSeries = p.pgTable(
  "reference_rate_series",
  {
    /** The series id from `REFERENCE_RATE_SERIES`, such as `cz-cnb-repo`. */
    id: p.text().primaryKey(),
    /** The publisher document the history is read from. */
    sourceUrl: p.text("source_url").notNull(),
    lastCheckedAt: timestamptz("last_checked_at"),
    /** When the publisher last returned a history this store accepted. */
    lastSuccessAt: timestamptz("last_success_at"),
    lastFailureAt: timestamptz("last_failure_at"),
    lastFailureCode: p.text("last_failure_code", {
      enum: REFERENCE_RATE_REFRESH_FAILURE_CODES,
    }),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
    updatedAt: timestamptz("updated_at").defaultNow().notNull(),
  },
  (table) => [
    p.check(
      "reference_rate_series_failure_code_allowed",
      sql`${table.lastFailureCode} IS NULL OR ${table.lastFailureCode} IN (${sql.join(
        REFERENCE_RATE_REFRESH_FAILURE_CODES.map((code) => sql`${code}`),
        sql`, `,
      )})`,
    ),
    p.check(
      "reference_rate_series_failure_pair",
      sql`(${table.lastFailureAt} IS NULL) = (${table.lastFailureCode} IS NULL)`,
    ),
    ...globalCaseLawPolicies(),
  ],
);

/**
 * One change of an official rate as its publisher lists it: the rate in
 * percent per year that applies from `effectiveFrom` until the next change.
 */
export const referenceRateChanges = p.pgTable(
  "reference_rate_changes",
  {
    seriesId: p
      .text("series_id")
      .notNull()
      .references(() => referenceRateSeries.id, { onDelete: "restrict" }),
    /** The first day the rate applies, as the publisher dates it. */
    effectiveFrom: p.date("effective_from").notNull(),
    /** Percent per year, exactly as published. */
    ratePercent: p
      .numeric("rate_percent", { precision: 9, scale: 4 })
      .notNull(),
    /** When this change was first read from the publisher. */
    fetchedAt: timestamptz("fetched_at").notNull(),
  },
  (table) => [
    p.primaryKey({
      name: "reference_rate_changes_pkey",
      columns: [table.seriesId, table.effectiveFrom],
    }),
    p.check(
      "reference_rate_changes_rate_range",
      sql`${table.ratePercent} > -100 AND ${table.ratePercent} < 100`,
    ),
    ...globalCaseLawPolicies(),
  ],
);
