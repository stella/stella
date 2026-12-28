import { inArray } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { packKeyOfPointerSql } from "@/api/lib/legal-search/corpus-pack-pointer-sql";

import { caseLawSources } from "./case-law";
import {
  caseLawIngestionOnlyPolicies,
  jsonb,
  ownerPolicy,
  safeUuid,
  sql,
  timestamptz,
} from "./common";

/** Lifecycle states of a fixed-list case-law re-read run. */
export const CASE_LAW_REREAD_RUN_STATUSES = [
  "active",
  "paused",
  "completed",
  "stopped",
] as const;

export type CaseLawRereadRunStatus =
  (typeof CASE_LAW_REREAD_RUN_STATUSES)[number];

/**
 * States of one listed decision inside a sealed re-read run.
 * At every instant: `listed_count = pending + done + unchanged + refused + moved`.
 */
export const CASE_LAW_REREAD_ITEM_STATES = [
  "pending",
  "done",
  "unchanged",
  "refused",
  "moved",
] as const;

export type CaseLawRereadItemState =
  (typeof CASE_LAW_REREAD_ITEM_STATES)[number];

/** Why a kept prior-row snapshot on a re-read item was cleared. */
export const CASE_LAW_REREAD_PRIOR_CLEAR_REASONS = [
  "erased",
  "withdrawn",
  "retired",
  "missing",
  "expired",
] as const;

export type CaseLawRereadPriorClearReason =
  (typeof CASE_LAW_REREAD_PRIOR_CLEAR_REASONS)[number];

/**
 * Snapshot of the replaced row, including any inline payload, kept on the
 * re-read item until retention expires or the decision is erased, withdrawn,
 * retired, or removed.
 *
 * Requires all three corpus object addresses (`textS3Key`, `normalizedS3Key`,
 * `astS3Key`); inline-only decisions have none and are refused before the
 * write.
 */
export type CaseLawRereadPriorState = {
  /** PostgreSQL JSON text preserves timestamp precision and 64-bit counters. */
  decisionState: string;
  textS3Key: string;
  normalizedS3Key: string;
  astS3Key: string;
  sourceRawS3Key: string | null;
  parsedSourceRawS3Key: string | null;
  contentHash: string | null;
  caseNumber: string;
  caseNumberType: string;
  ecli: string | null;
  court: string;
  courtId: string | null;
  decisionDate: string | null;
  decisionType: string | null;
  sourceDocumentId: string | null;
  judge: string | null;
  identifiers: readonly { type: string; value: string }[];
  parserVersion: number | null;
  observationOrder: string | null;
  newObservationOrder: string | null;
};

/**
 * A sealed, fixed-list re-read run for one case-law source. Once `sealed_at`
 * is stamped, migration-owned triggers reject item additions, individual item
 * removals, and unsealing; the owner role may still delete a whole run, which
 * cascades to its items.
 */
export const caseLawRereadRuns = p.pgTable(
  "case_law_reread_runs",
  {
    id: safeUuid<"caseLawRereadRun">("id").primaryKey(),
    /** Source whose stored decisions this run re-reads. */
    sourceId: safeUuid<"caseLawSource">("source_id")
      .notNull()
      .references(() => caseLawSources.id, { onDelete: "restrict" }),
    /** Optional cap on processed items before an explicit restart is required. */
    stopAfter: p.integer("stop_after"),
    parserVersion: p.integer("parser_version").notNull(),
    settledCount: p.integer("settled_count").notNull().default(0),
    technicalStreak: p.integer("technical_streak").notNull().default(0),
    stopReason: p.text("stop_reason"),
    status: p
      .varchar({ length: 16, enum: CASE_LAW_REREAD_RUN_STATUSES })
      .default("active")
      .notNull(),
    /** Total number of items written into this run before sealing. */
    listedCount: p.integer("listed_count").notNull(),
    /** Timestamp when the run list was sealed against membership changes. */
    sealedAt: timestamptz("sealed_at"),
    createdAt: timestamptz("created_at").defaultNow().notNull(),
  },
  (t) => [
    p.index("case_law_reread_runs_source_idx").on(t.sourceId, t.createdAt),
    p.check(
      "case_law_reread_runs_status_values",
      sql`${inArray(
        t.status,
        CASE_LAW_REREAD_RUN_STATUSES.map((status) => sql.raw(`'${status}'`)),
      )} AND (${t.status} = 'stopped') = (${t.stopReason} IS NOT NULL)`,
    ),
    p.check(
      "case_law_reread_runs_stop_after_positive",
      sql`${t.stopAfter} IS NULL OR ${t.stopAfter} > 0`,
    ),
    p.check(
      "case_law_reread_runs_listed_count_nonnegative",
      sql`${t.listedCount} >= 0`,
    ),
    ownerPolicy("case_law_reread_runs"),
    ...caseLawIngestionOnlyPolicies(),
  ],
);

/**
 * One listed decision in a sealed re-read run. Carries no foreign key to
 * `case_law_decisions` so the listed id and outcome outlive a deleted decision.
 */
export const caseLawRereadItems = p.pgTable(
  "case_law_reread_items",
  {
    /** Owning re-read run; deleting the whole run cascades to its items. */
    runId: safeUuid<"caseLawRereadRun">("run_id")
      .notNull()
      .references(() => caseLawRereadRuns.id, { onDelete: "cascade" }),
    /** Deterministic 1-based position within the run. */
    seq: p.integer("seq").notNull(),
    /** Listed decision id; intentionally unreferenced so deletion does not cascade. */
    decisionId: safeUuid<"caseLawDecision">("decision_id").notNull(),
    inputDigest: p.text("input_digest").notNull(),
    outputDigest: p.text("output_digest").notNull(),
    attempts: p.integer("attempts").notNull().default(0),
    settleNo: p.integer("settle_no"),
    /** Current outcome state of this item. */
    state: p
      .varchar({ length: 16, enum: CASE_LAW_REREAD_ITEM_STATES })
      .default("pending")
      .notNull(),
    /** Machine-readable refusal reason when `state = 'refused'`. */
    refusalReason: p.varchar("refusal_reason", { length: 64 }),
    /** Lease expiry while a worker is actively processing a pending item. */
    leaseUntil: timestamptz("lease_until"),
    /** Replaced row and related records; cleared on erasure, withdrawal, or expiry. */
    priorSnapshot: jsonb("prior_state").$type<CaseLawRereadPriorState>(),
    /** Held prior text object key (indexed for corpus cleaner holds). */
    priorTextS3Key: p.text("prior_text_s3_key"),
    /** Held prior normalized sections object key (indexed for corpus cleaner holds). */
    priorNormalizedS3Key: p.text("prior_normalized_s3_key"),
    /** Held prior AST object key (indexed for corpus cleaner holds). */
    priorAstS3Key: p.text("prior_ast_s3_key"),
    /** Retention deadline after which `prior_state` is cleared. */
    priorExpiresAt: timestamptz("prior_expires_at"),
    /** When `prior_state` was cleared. */
    priorClearedAt: timestamptz("prior_cleared_at"),
    /** Why `prior_state` was cleared. */
    priorClearReason: p.varchar("prior_clear_reason", {
      length: 16,
      enum: CASE_LAW_REREAD_PRIOR_CLEAR_REASONS,
    }),
    /** When this item left the `pending` state. */
    completedAt: timestamptz("completed_at"),
  },
  (t) => [
    p.primaryKey({
      name: "case_law_reread_items_pk",
      columns: [t.runId, t.seq],
    }),
    p
      .uniqueIndex("case_law_reread_items_run_decision_uidx")
      .on(t.runId, t.decisionId),
    p
      .index("case_law_reread_items_pending_idx")
      .on(t.runId, t.seq)
      .where(sql`${t.state} = 'pending'`),
    p
      .index("case_law_reread_items_prior_decision_idx")
      .on(t.decisionId)
      .where(sql`${t.priorSnapshot} IS NOT NULL`),
    p
      .index("case_law_reread_items_prior_expires_idx")
      .on(t.priorExpiresAt, t.runId, t.seq)
      .where(sql`${t.priorSnapshot} IS NOT NULL`),
    p
      .index("case_law_reread_items_prior_text_pack_idx")
      .on(packKeyOfPointerSql(t.priorTextS3Key))
      .where(sql`${packKeyOfPointerSql(t.priorTextS3Key)} IS NOT NULL`),
    p
      .index("case_law_reread_items_prior_normalized_pack_idx")
      .on(packKeyOfPointerSql(t.priorNormalizedS3Key))
      .where(sql`${packKeyOfPointerSql(t.priorNormalizedS3Key)} IS NOT NULL`),
    p
      .index("case_law_reread_items_prior_ast_pack_idx")
      .on(packKeyOfPointerSql(t.priorAstS3Key))
      .where(sql`${packKeyOfPointerSql(t.priorAstS3Key)} IS NOT NULL`),
    p.uniqueIndex("case_law_reread_items_settle_idx").on(t.runId, t.settleNo),
    p
      .index("case_law_reread_items_lease_idx")
      .on(t.runId, t.leaseUntil)
      .where(sql`${t.leaseUntil} IS NOT NULL`),
    p.check("case_law_reread_items_seq_positive", sql`${t.seq} > 0`),
    p.check(
      "case_law_reread_items_state_values",
      inArray(
        t.state,
        CASE_LAW_REREAD_ITEM_STATES.map((state) => sql.raw(`'${state}'`)),
      ),
    ),
    p.check(
      "case_law_reread_items_refusal_reason_matches_state",
      sql`(${t.state} = 'refused') = (${t.refusalReason} IS NOT NULL)`,
    ),
    p.check(
      "case_law_reread_items_lease_only_while_pending",
      sql`${t.leaseUntil} IS NULL OR ${t.state} = 'pending'`,
    ),
    p.check(
      "case_law_reread_items_completed_at_matches_state",
      sql`(${t.state} = 'pending') = (${t.completedAt} IS NULL)`,
    ),
    p.check(
      "case_law_reread_items_prior_expires_matches_state",
      sql`(${t.priorSnapshot} IS NULL) = (${t.priorExpiresAt} IS NULL)`,
    ),
    p.check(
      "case_law_reread_items_prior_keys_match_state",
      sql`(
        (${t.state} = 'done') = (${t.priorClearedAt} IS NOT NULL)
        AND ${t.priorSnapshot} IS NULL AND ${t.priorTextS3Key} IS NULL
        AND ${t.priorNormalizedS3Key} IS NULL AND ${t.priorAstS3Key} IS NULL
      ) OR (
        ${t.state} = 'done' AND ${t.priorSnapshot} IS NOT NULL
        AND ${t.priorTextS3Key} IS NOT NULL AND ${t.priorNormalizedS3Key} IS NOT NULL
        AND ${t.priorAstS3Key} IS NOT NULL
        AND ${t.priorSnapshot} @> jsonb_build_object(
          'textS3Key', ${t.priorTextS3Key},
          'normalizedS3Key', ${t.priorNormalizedS3Key},
          'astS3Key', ${t.priorAstS3Key}
        )
      )`,
    ),
    p.check(
      "case_law_reread_items_prior_clear_whole",
      sql`(${t.priorClearedAt} IS NULL) = (${t.priorClearReason} IS NULL)`,
    ),
    p.check(
      "case_law_reread_items_prior_not_both_present_and_cleared",
      sql`${t.priorSnapshot} IS NULL OR ${t.priorClearedAt} IS NULL`,
    ),
    p.check(
      "case_law_reread_items_prior_clear_reason_values",
      sql`${t.priorClearReason} IS NULL OR ${inArray(
        t.priorClearReason,
        CASE_LAW_REREAD_PRIOR_CLEAR_REASONS.map((reason) =>
          sql.raw(`'${reason}'`),
        ),
      )}`,
    ),
    // Forced row security binds the non-superuser owner role and owner-run triggers.
    ownerPolicy("case_law_reread_items"),
    ...caseLawIngestionOnlyPolicies(),
  ],
);
