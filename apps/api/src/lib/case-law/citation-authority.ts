/**
 * Materialize the citation-authority ranking signal onto
 * `case_law_decisions.citation_authority` (and `citation_count`).
 *
 * This is the query-independent half of the case-law ranking. It is the same
 * value the search SQL used to compute inline per query with a LATERAL over
 * the citation graph:
 *
 *   authority = ln(1 + weightedCitationSum)
 *
 * where each incoming citation contributes
 * `polarityWeight(polarity) * citingCourtWeight(citing) * 1/(1 + ageYears(citing))`.
 * See citation-score.ts for the reference TS implementation; this SQL must
 * stay equal to `citationScore(...)` evaluated at the same instant.
 *
 * Because the value decays with time (the citing decision's age references
 * "now"), it is a point-in-time snapshot refreshed on a schedule — the search
 * blend tolerates being stale by up to one refresh interval. Pass a fixed
 * `now` to make the computation deterministic (used by tests to assert
 * equality against `citationScore`).
 *
 * **It runs in bounded batches, and it has to.** The whole-corpus form was one
 * UPDATE over every decision, which on a corpus of this size outruns the
 * statement timeout and rolls back: it spent the work and kept none of it,
 * every time, forever. A batch is a keyset slice of the primary key, so its
 * statement finishes whatever the corpus grows to.
 *
 * **A pass writes only what moved.** Most decisions are cited by nothing and
 * hold the zeroes a recompute would write again, and a cited one decays by a
 * sliver per pass. A row is written when its count changed or its value moved
 * by more than `CITATION_AUTHORITY_WRITE_TOLERANCE`; anything else would
 * rewrite the row, and every index on it, to say what it already says. For
 * the same reason nothing is stamped on the row: the sweep's position lives
 * in `case_law_citation_authority_sweep`, not on the decisions it visits.
 *
 * **It never waits for a decision another writer holds.** Such a decision is
 * skipped and keeps its stored value until the next pass; the sweep records
 * which ones, so a decision every pass skips is reported by id.
 *
 * Court weights are passed in via `courtWeightEntries` rather than loaded
 * internally: this keeps the function a `tx`-in/count-out unit that is safe to
 * exercise against a pglite fixture in tests. Production callers load the
 * current DB-seeded weights with `loadCitationCourtWeightEntries()` below
 * before calling in; there is no built-in list behind them, so an unseeded
 * registry weighs every citing court at the default.
 */

import { panic, Result } from "better-result";
import type { SQL } from "drizzle-orm";
import { sql } from "drizzle-orm";

import {
  afterStatementTimeout,
  initialBatchState,
  isHeldTooLong,
  nextBatch,
} from "@stll/db-load-gate/health";
import type {
  BatchState,
  HealthConfig,
  Verdict,
} from "@stll/db-load-gate/health";
import { Temporal } from "@stll/time";

import { createDatabaseLoadVerdictReader } from "@/api/db/backfill-runtime";
import type { IngestionScopedDb } from "@/api/db/safe-db-types";
import { caseLawCitationAuthoritySweep } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { CITATION_AUTHORITY_SWEEP_SCOPE } from "@/api/lib/case-law/citation-authority-sweep-scope";
import {
  courtWeightSql,
  polarityWeightSql,
} from "@/api/lib/case-law/citation-score";
import {
  DECISION_INSTANCE_COLUMN,
  decisionInstanceProjectionSql,
  flattenCourtWeightEntries,
} from "@/api/lib/case-law/court-weights";
import type { CourtWeightEntry } from "@/api/lib/case-law/court-weights";
import {
  DECISION_ABSORBED_ROWS_MAX,
  decisionAbsorbedIntoSql,
} from "@/api/lib/case-law/decision-absorption";
import {
  canonicalWorkCitationSql,
  DECISION_WORK_MANIFESTATIONS_MAX,
  decisionWorkIdArraySql,
  workAnchoredCitationsSql,
} from "@/api/lib/case-law/decision-work";
import { loadLocalCourtWeights } from "@/api/lib/case-law/local-case-law-config";
import { redistributableCaseLawSourceSqlFor } from "@/api/lib/case-law/redistribution";
import {
  lockFreeCaseLawDecisionRows,
  tryLockCaseLawKey,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { setCorpusBackfillStatementTimeout } from "@/api/lib/legal-search/backfill-statement-timeout";
import { logger } from "@/api/lib/observability/logger";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";
import { schedulerBackfillConfig } from "@/api/lib/scheduler/backfill-config";
import { isRecord } from "@/api/lib/type-guards";

type CitationAuthorityTx = {
  execute: (query: SQL) => Promise<unknown>;
};

/**
 * The rows absorbed into any of `versionIds` (a `uuid[]` expression), as a
 * `uuid[]`. An absorbed row keeps its id, so citations that still name it
 * are citations of the work it went into, as `readDecisionWork` counts them
 * for the reader. It seeks `case_law_decisions_absorbed_into_idx` once per
 * version and takes only rows the corpus does not publish, which an
 * absorbed row never is.
 */
const absorbedIntoArraySql = (versionIds: SQL): SQL => sql`ARRAY(
  SELECT absorbed.id
    FROM case_law_decisions absorbed
   WHERE ${decisionAbsorbedIntoSql(sql`absorbed.metadata`)} = ANY(${versionIds}::text[])
     AND NOT EXISTS (
       SELECT 1 FROM case_law_published_decisions published
        WHERE published.id = absorbed.id
     )
   ORDER BY absorbed.id
   LIMIT ${DECISION_WORK_MANIFESTATIONS_MAX * DECISION_ABSORBED_ROWS_MAX}
)`;

const SECONDS_PER_YEAR = 365.25 * 86_400;

const firstNumber = (result: unknown, key: string): number => {
  const row = executedRows(result).at(0);
  if (!isRecord(row)) {
    return 0;
  }
  const value = Number(row[key] ?? 0);
  return Number.isFinite(value) ? value : 0;
};

/** Decision ids a statement returned as one comma-separated text. */
const decisionIdList = (value: unknown): SafeId<"caseLawDecision">[] =>
  typeof value === "string" && value.length > 0
    ? value.split(",").map(brandPersistedCaseLawDecisionId)
    : [];

/**
 * The weights a production caller passes as `courtWeightEntries`. Flattened
 * across every jurisdiction rather than scoped to one, because the *citing*
 * court decides the contribution and citation graphs cross borders.
 *
 * It lives here, with the option it satisfies, so a caller does not have to
 * reach into the registry to answer a question only this module asks.
 */
export const loadCitationCourtWeightEntries = async (): Promise<
  CourtWeightEntry[]
> => flattenCourtWeightEntries(await loadLocalCourtWeights());

/** The SQL aliases a contribution expression may read. */
type CitationContributionAliases = {
  /** The citation row. */
  citation: string;
  /**
   * The decision that made the citation: a row carrying its `country`,
   * `court`, `court_id`, `decision_date`, and its stated instance as
   * `DECISION_INSTANCE_COLUMN` (`decisionInstanceProjectionSql`).
   */
  citing: string;
};

type CitationContributionOptions = {
  aliases: CitationContributionAliases;
  /** The instant the batch is evaluated at. */
  now: SQL;
  courtWeightEntries: readonly CourtWeightEntry[];
};

/**
 * What one incoming citation adds to a decision's weighted sum.
 *
 * A seam, not an abstraction for its own sake: the polarity term below landed
 * as a change to this expression alone, leaving the aggregate, the batching
 * and the equality test against `citationScore` untouched.
 *
 * The polarity weighting is binary for the reason a graded one was rejected.
 * `case_law_citations.polarity` is populated for almost nothing, so any scheme
 * that moved unclassified citations off full weight would express "classified
 * citations rank below unclassified ones" rather than "endorsements rank above
 * criticism". Zeroing negative treatments alone leaves every unclassified
 * citation exactly where it was.
 */
export type CitationContributionWeight = (
  options: CitationContributionOptions,
) => SQL;

/**
 * Polarity, court authority, and a hyperbolic decay on the citing decision's
 * age. Mirrors `polarityWeight(...) * courtWeight(...) * recencyFactor(...)`
 * in citation-score.ts, which is the equality the tests assert.
 */
export const citationContributionWeight: CitationContributionWeight = ({
  aliases,
  courtWeightEntries,
  now,
}) =>
  sql`(${sql.raw(polarityWeightSql(`${aliases.citation}.polarity`))})
      * (${courtWeightSql({
        countryColumn: `${aliases.citing}.country`,
        courtColumn: `${aliases.citing}.court`,
        courtIdColumn: `${aliases.citing}.court_id`,
        instanceColumn: `${aliases.citing}.${DECISION_INSTANCE_COLUMN}`,
        entries: courtWeightEntries,
      })})
      * (1.0 / (1 + COALESCE(
          extract(
            epoch FROM (
              ${now} - (${sql.raw(aliases.citing)}.decision_date::timestamp AT TIME ZONE 'UTC')
            )
          ) / ${SECONDS_PER_YEAR},
          1.0
        )))`;

/**
 * How far a stored value may sit from the recomputed one before the row is
 * rewritten, on the `ln(1 + sum)` scale: a thousandth of a log unit is a 0.1%
 * change in the weighted sum. A changed count is always written.
 *
 * The bound is what keeps decay from rewriting every cited decision on every
 * pass. Decay moves a value continuously, so without it a pass would always
 * find a difference in the last bits; with it a value is rewritten once its
 * drift is large enough to matter to a ranking that is already allowed to be
 * one refresh stale.
 */
export const CITATION_AUTHORITY_WRITE_TOLERANCE = 1e-3;

/**
 * The instant a batch evaluates decay at.
 *
 * `database` reads PostgreSQL's clock, which is what the continuous sweep
 * wants. `pinned` fixes it, so every batch of an operator's pass ranks its
 * first decision and its last on identical terms, and a test can compare
 * against `citationScore` at the same instant.
 */
type CitationAuthorityInstant =
  { type: "database" } | { type: "pinned"; at: Date };

const instantSql = (instant: CitationAuthorityInstant): SQL => {
  switch (instant.type) {
    case "database":
      return sql`now()`;
    case "pinned":
      return sql`${instant.at.toISOString()}::timestamptz`;
    default: {
      instant satisfies never;
      return panic(`Unhandled sweep instant: ${JSON.stringify(instant)}`);
    }
  }
};

/** What a decision's value is computed from, besides the graph itself. */
type CitationAuthorityValueOptions = {
  now: CitationAuthorityInstant;
  courtWeightEntries: readonly CourtWeightEntry[];
  /** Defaults to `citationContributionWeight`. */
  contributionWeight?: CitationContributionWeight | undefined;
};

export type CitationAuthorityBatchOptions = CitationAuthorityValueOptions & {
  /** Keyset position: the last decision id already examined, or null. */
  after: string | null;
  /** Decisions per statement. The bound the statement timeout is judged on. */
  limit: number;
};

export type CitationAuthorityBatch = {
  /** Decisions the batch examined; fewer than `limit` ends the pass. */
  scanned: number;
  /** Of those, how many were rewritten because their value moved. */
  written: number;
  /**
   * Of those, the ones whose value moved while another transaction held the
   * row, in id order. They keep their stored value until a later pass.
   */
  skipped: readonly SafeId<"caseLawDecision">[];
  /** Of those examined, how many hold at least one counted citation. */
  cited: number;
  /** The last decision examined: the next batch's `after`. */
  lastId: string | null;
};

/**
 * Whether any citation has resolved to a target decision. Until one has, a
 * recompute walks the corpus to find nothing to write; the daemon sleeps
 * through that regime instead. Served by the partial cited-decision index, so
 * the probe is O(1).
 */
export const hasResolvedCitations = async (
  tx: CitationAuthorityTx,
): Promise<boolean> => {
  const result = await tx.execute(
    sql`SELECT 1 AS one FROM case_law_citations WHERE cited_decision_id IS NOT NULL AND kind = 'precedent' LIMIT 1`,
  );
  return executedRows(result).length > 0;
};

/**
 * The common table expressions that compute `agg (decision_id, authority,
 * cnt)` for the decisions `batch` selects the ids of.
 *
 * The aggregate keeps the shape the whole-corpus statement had, with the batch
 * as its driving side: the citation join is nested inside the LEFT JOIN so a
 * citation whose citing decision is gone, or whose source is not
 * redistributable, contributes nothing AND is not counted. Those are the same
 * row being absent, and separating them would change the count.
 *
 * The count and the score are the work's: every incoming precedent citation
 * of any language version of the decision, each counted once however many
 * versions of the citing judgment print it (`decision-work.ts`). Every version
 * of a work computes the same member set, so every version holds the same
 * value once the pass has reached it; a pass is therefore also the backfill
 * when the rule changes.
 *
 * The citing side carries the same two public gates as the search lateral that
 * scores a page live: a decision the corpus does not publish does not weigh on
 * one it does. A listing-only citing row that is later enriched re-enters the
 * count when the sweep next reaches its targets.
 */
const authorityValuesSql = (
  batch: SQL,
  {
    contributionWeight = citationContributionWeight,
    courtWeightEntries,
    now,
  }: CitationAuthorityValueOptions,
): SQL => {
  const contribution = contributionWeight({
    aliases: { citation: "edge", citing: "edge" },
    now: instantSql(now),
    courtWeightEntries,
  });
  return sql`
    batch AS (${batch}),
    batch_versions AS (
      SELECT b.id AS decision_id,
             ${decisionWorkIdArraySql(sql`b.id`)} AS version_ids
        FROM batch b
    ),
    batch_absorbed AS (
      SELECT bv.decision_id,
             bv.version_ids,
             ${absorbedIntoArraySql(sql`bv.version_ids`)} AS absorbed_ids
        FROM batch_versions bv
    ),
    batch_work AS (
      SELECT ba.decision_id,
             ba.version_ids || ba.absorbed_ids AS work_ids,
             ba.absorbed_ids
        FROM batch_absorbed ba
    ),
    agg AS (
      SELECT bw.decision_id,
             ln(1 + coalesce(sum(
               CASE WHEN edge.id IS NULL THEN 0 ELSE ${contribution} END
             ), 0)) AS authority,
             count(edge.id)::int AS cnt
        FROM batch_work bw
        LEFT JOIN LATERAL (
          SELECT anchored.id,
                 anchored.polarity,
                 citing_d.country,
                 citing_d.court,
                 citing_d.court_id,
                 ${sql.raw(decisionInstanceProjectionSql("citing_d", courtWeightEntries))},
                 citing_d.decision_date
            FROM ${workAnchoredCitationsSql({
              direction: "incoming",
              workIds: sql`bw.work_ids`,
            })}
            JOIN case_law_published_decisions citing_d
              ON citing_d.id = anchored.citing_decision_id
            JOIN case_law_sources citing_src
              ON citing_src.id = citing_d.source_id
             AND ${sql.raw(redistributableCaseLawSourceSqlFor("citing_src"))}
           -- Procedural references name the judgment under review, not an
           -- authority being invoked; counting them would rank a decision by
           -- how often it was appealed.
           WHERE anchored.kind = 'precedent'
             -- Each citation of the work once, whichever version of the
             -- citing judgment printed it and whichever version of this
             -- one, or row absorbed into it, the citation names.
             AND ${canonicalWorkCitationSql({
               direction: "incoming",
               workIds: sql`bw.work_ids`,
               absorbedIds: sql`bw.absorbed_ids`,
               row: {
                 citingDecisionId: sql`anchored.citing_decision_id`,
                 citedDecisionId: sql`anchored.cited_decision_id`,
                 kind: sql`anchored.kind`,
                 citationText: sql`anchored.citation_text`,
               },
             })}
        ) edge ON true
       GROUP BY bw.decision_id
    )`;
};

/** Whether the value `agg` holds for decision `d` is worth a write. */
const authorityMovedSql = sql`(
  d.citation_count IS DISTINCT FROM agg.cnt
  OR abs(d.citation_authority - agg.authority)
       > ${CITATION_AUTHORITY_WRITE_TOLERANCE}::double precision
)`;

/**
 * Compute these decisions' values and write the ones that moved, in one
 * statement. The caller holds the rows, or names a single one, so the
 * statement's plan never decides the order rows are locked in.
 */
const writeMovedAuthority = async (
  tx: CitationAuthorityTx,
  decisionIds: readonly SafeId<"caseLawDecision">[],
  values: CitationAuthorityValueOptions,
): Promise<number> => {
  if (decisionIds.length === 0) {
    return 0;
  }
  // audit: skip — recomputes derived public case-law citation authority
  const result: unknown = await tx.execute(sql`
    WITH ${authorityValuesSql(
      sql`
        SELECT d.id
          FROM case_law_decisions d
         WHERE d.id = ANY(string_to_array(${decisionIds.join(",")}, ',')::uuid[])`,
      values,
    )},
    updated AS (
      UPDATE case_law_decisions d
         SET citation_authority = agg.authority,
             citation_count = agg.cnt
        FROM agg
       WHERE agg.decision_id = d.id
         AND ${authorityMovedSql}
      RETURNING d.id
    )
    SELECT count(*)::int AS written FROM updated
  `);
  return firstNumber(result, "written");
};

/**
 * Recompute one decision, for a writer that just changed its incoming
 * citations. It waits for the row, so it belongs under the citation graph.
 */
export const recomputeDecisionCitationAuthority = async (
  tx: CitationAuthorityTx,
  {
    decisionId,
    ...values
  }: CitationAuthorityValueOptions & {
    decisionId: SafeId<"caseLawDecision">;
  },
): Promise<void> => {
  await setCorpusBackfillStatementTimeout(tx);
  await writeMovedAuthority(tx, [decisionId], values);
};

/**
 * Recompute the next keyset slice of the corpus, writing only what moved.
 *
 * Every batch row is compared, including a decision with no citations at all:
 * that is what resets a decision whose last citation went away.
 *
 * The batch runs outside the citation graph, so it never waits for a decision
 * while it holds others. The first statement only finds what moved; the rows
 * no other transaction holds are then locked, and the rest are reported as
 * `skipped`. What is written is computed again under those locks, so it holds
 * every change that committed since the first statement; a later one is the
 * next pass's, as it is for a decision the pass already left.
 */
export const recomputeCitationAuthorityBatch = async (
  tx: CitationAuthorityTx,
  { after, limit, ...values }: CitationAuthorityBatchOptions,
): Promise<CitationAuthorityBatch> => {
  // Omitted rather than bound as `$1 IS NULL OR ...`: an OR on a parameter is
  // not an index condition, and the first batch would filter from the start
  // of the primary key instead of ranging over it.
  const afterClause = after === null ? sql`` : sql`WHERE d.id > ${after}::uuid`;

  await setCorpusBackfillStatementTimeout(tx);
  const result: unknown = await tx.execute(sql`
    WITH ${authorityValuesSql(
      sql`
        SELECT d.id
          FROM case_law_decisions d
         ${afterClause}
         ORDER BY d.id
         LIMIT ${limit}`,
      values,
    )}
    SELECT (SELECT count(*) FROM batch)::int AS scanned,
           (SELECT count(*) FROM agg WHERE agg.cnt > 0)::int AS cited,
           (SELECT b.id::text FROM batch b ORDER BY b.id DESC LIMIT 1)
             AS last_id,
           (SELECT string_agg(d.id::text, ',' ORDER BY d.id)
              FROM agg
              JOIN case_law_decisions d ON d.id = agg.decision_id
             WHERE ${authorityMovedSql}) AS moved
  `);
  const row = executedRows(result).at(0);
  const lastId = isRecord(row) ? row["last_id"] : null;
  const moved = decisionIdList(isRecord(row) ? row["moved"] : null);

  const held = await lockFreeCaseLawDecisionRows({ tx, decisionIds: moved });
  const written = await writeMovedAuthority(
    tx,
    moved.filter((id) => held.has(id)),
    values,
  );
  return {
    scanned: firstNumber(result, "scanned"),
    written,
    skipped: moved.filter((id) => !held.has(id)),
    cited: firstNumber(result, "cited"),
    lastId: typeof lastId === "string" && lastId.length > 0 ? lastId : null,
  };
};

type CitationAuthoritySweepBatchOptions = {
  /** Decisions per batch. */
  limit: number;
  /** How long after a pass began the next one is due. */
  intervalMs: number;
  courtWeightEntries: readonly CourtWeightEntry[];
};

export type CitationAuthoritySweepStep =
  /** The last pass began less than an interval ago and has finished. */
  | { type: "current" }
  /** No citation has resolved yet: a pass would walk the corpus writing zeroes. */
  | { type: "idle" }
  | {
      type: "advanced";
      batch: CitationAuthorityBatch;
      /** This batch reached the end of the corpus, closing the pass. */
      passComplete: boolean;
      /** Skipped by this batch and by the pass before it. */
      skippedAgain: readonly SafeId<"caseLawDecision">[];
      /**
       * Decisions the sweep skipped when it last reached them; on the batch
       * that closes a pass, how many that pass skipped.
       */
      skippedTotal: number;
    };

type SweepPosition = {
  cursor: string | null;
  /** Whether a new pass may start: the last one began an interval ago. */
  due: boolean;
  /** Decisions the sweep skipped when it last reached them. */
  skipped: readonly SafeId<"caseLawDecision">[];
};

const readSweepPosition = async (
  tx: CitationAuthorityTx,
  intervalMs: number,
): Promise<SweepPosition> => {
  // Due is decided by PostgreSQL's clock, which also stamps the pass start,
  // so a host clock running ahead cannot start passes back to back.
  const result: unknown = await tx.execute(sql`
    SELECT cursor_decision_id::text AS cursor,
           array_to_string(skipped_decision_ids, ',') AS skipped,
           (pass_started_at IS NULL
             OR pass_started_at <= now() - make_interval(secs => ${intervalMs / 1000}))
             AS due
      FROM ${caseLawCitationAuthoritySweep}
     WHERE scope = ${CITATION_AUTHORITY_SWEEP_SCOPE.GLOBAL}
  `);
  const row = executedRows(result).at(0);
  if (!isRecord(row)) {
    return { cursor: null, due: true, skipped: [] };
  }
  const cursor = row["cursor"];
  return {
    cursor: typeof cursor === "string" && cursor.length > 0 ? cursor : null,
    due: row["due"] === true,
    skipped: decisionIdList(row["skipped"]),
  };
};

type WriteSweepPositionOptions = {
  cursor: string | null;
  passStarted: boolean;
  skipped: readonly SafeId<"caseLawDecision">[];
};

const writeSweepPosition = async (
  tx: CitationAuthorityTx,
  { cursor, passStarted, skipped }: WriteSweepPositionOptions,
): Promise<void> => {
  // audit: skip — background ranking bookkeeping, not a user action
  await tx.execute(sql`
    INSERT INTO ${caseLawCitationAuthoritySweep}
      (scope, cursor_decision_id, skipped_decision_ids, pass_started_at, updated_at)
    VALUES (
      ${CITATION_AUTHORITY_SWEEP_SCOPE.GLOBAL},
      ${cursor}::uuid,
      string_to_array(${skipped.join(",")}, ',')::uuid[],
      now(),
      now()
    )
    ON CONFLICT (scope) DO UPDATE
      SET cursor_decision_id = EXCLUDED.cursor_decision_id,
          skipped_decision_ids = EXCLUDED.skipped_decision_ids,
          pass_started_at = ${
            passStarted
              ? sql`EXCLUDED.pass_started_at`
              : sql`${caseLawCitationAuthoritySweep.passStartedAt}`
          },
          updated_at = EXCLUDED.updated_at
  `);
};

/**
 * Advance the continuous sweep by one batch, or report that another writer
 * holds it. Only the governed sweep below calls it.
 *
 * The lock, the position read, the batch and the position write are one
 * transaction, so two replicas cannot persist positions out of order, and a
 * batch whose writes roll back takes its position with it. The lock is
 * transaction-scoped and therefore per batch: a rolling deployment costs one
 * batch's contention rather than a pass.
 *
 * A pass starts from the beginning of the corpus once the last one began an
 * interval ago, and ends on the batch that comes back short. Between passes
 * the step reports `current` and writes nothing; a pass that would start
 * before any citation has resolved reports `idle` and writes nothing.
 */
const tryAdvanceCitationAuthoritySweep = async (
  tx: CitationAuthorityTx,
  { courtWeightEntries, intervalMs, limit }: CitationAuthoritySweepBatchOptions,
): Promise<CitationAuthoritySweepStep | null> => {
  if (
    !(await tryLockCaseLawKey({
      tx,
      namespace: "citationAuthority",
      key: "sweep",
    }))
  ) {
    return null;
  }
  const position = await readSweepPosition(tx, intervalMs);
  const passStarted = position.cursor === null;
  if (passStarted && !position.due) {
    return { type: "current" };
  }
  // Probed inside the admitted batch, so a stopped database holds the sweep
  // through the governor rather than failing here first.
  if (passStarted && !(await hasResolvedCitations(tx))) {
    return { type: "idle" };
  }
  const batch = await recomputeCitationAuthorityBatch(tx, {
    after: position.cursor,
    limit,
    now: { type: "database" },
    courtWeightEntries,
  });
  const passComplete = batch.scanned < limit;
  const cursor = passComplete ? null : batch.lastId;
  // The batch answers for every decision between the two positions, and the
  // last one for everything after its start. Lowercase UUID text sorts as the
  // ids do.
  const outsideBatch = position.skipped.filter(
    (id) =>
      (position.cursor !== null && id <= position.cursor) ||
      (cursor !== null && id > cursor),
  );
  const skipped = [...outsideBatch, ...batch.skipped];
  await writeSweepPosition(tx, { cursor, passStarted, skipped });
  const skippedBefore = new Set(position.skipped);
  return {
    type: "advanced",
    batch,
    passComplete,
    skippedAgain: batch.skipped.filter((id) => skippedBefore.has(id)),
    skippedTotal: skipped.length,
  };
};

export type CitationAuthoritySweepTurn =
  /** The load governor holds the sweep; nothing ran. Ask again at `holdUntil`. */
  | {
      type: "held";
      verdict: Verdict;
      holdUntil: number;
      /** The hold has lasted past the governor's limit and needs a look. */
      heldTooLong: boolean;
    }
  /** An admitted batch ran; `step` is null when another process holds the sweep. */
  | {
      type: "ran";
      step: CitationAuthoritySweepStep | null;
      size: number;
      /** The governor's gap before the next batch. */
      sleepMs: number;
    }
  /** An admitted batch failed and rolled back with its position. */
  | { type: "failed"; cause: unknown }
  /**
   * The governor stopped the sweep: its smallest batch kept timing out past
   * every hold. Nothing runs again in this process.
   */
  | {
      type: "stopped";
      reason: "statement_timeout_at_min_size";
      timeouts: number;
      /** The timeout that stopped it. */
      cause: unknown;
    };

type CitationAuthoritySweepOptions = {
  /**
   * Runs one batch in a transaction of its own; null when another replica
   * holds the sweep's lock.
   */
  runBatch: (
    work: (
      tx: CitationAuthorityTx,
    ) => Promise<CitationAuthoritySweepStep | null>,
  ) => Promise<CitationAuthoritySweepStep | null>;
  /** The shared load governor's verdict, read before every batch. */
  readVerdict: () => Promise<Verdict>;
  config: HealthConfig;
  /** Decisions in the first batch; the governor sizes the ones after it. */
  initialSize: number;
  /** How long after a pass began the next one is due. */
  intervalMs: number;
  clock: () => number;
};

/**
 * The continuous sweep under the shared load governor: every batch is
 * admitted by a fresh verdict, a stopped or unreadable database holds the
 * sweep with a growing backoff, a degraded one halves the batch and doubles
 * the gap, and the batch size follows the time each batch takes. A statement
 * timeout shrinks the next batch; at the minimum size it holds the sweep, and
 * past the governor's holds it stops it. The governor's state lives with the
 * process: a new process starts from the initial size and the next verdict.
 */
export const createCitationAuthoritySweep = ({
  runBatch,
  readVerdict,
  config: baseConfig,
  initialSize,
  intervalMs,
  clock,
}: CitationAuthoritySweepOptions) => {
  const config: HealthConfig = {
    ...baseConfig,
    minSize: Math.min(initialSize, baseConfig.minSize),
    maxSize: Math.max(initialSize, baseConfig.maxSize),
  };
  let state: BatchState = { ...initialBatchState(config), size: initialSize };
  let lastDurationMs: number | null = null;
  // Once the governor stops the sweep, every later turn reports that stop.
  let stopped: Extract<CitationAuthoritySweepTurn, { type: "stopped" }> | null =
    null;
  return async (
    loadCourtWeightEntries: () => Promise<readonly CourtWeightEntry[]>,
  ): Promise<CitationAuthoritySweepTurn> => {
    if (stopped !== null) {
      return stopped;
    }
    const verdict = await readVerdict();
    // A statement-timeout hold runs nothing until it ends, whatever the load;
    // a load hold asks the verdict again on every turn.
    if (
      state.holdCause === "statement_timeout" &&
      state.holdUntil !== null &&
      clock() < state.holdUntil
    ) {
      return {
        type: "held",
        verdict,
        holdUntil: state.holdUntil,
        heldTooLong: isHeldTooLong(state, clock(), config),
      };
    }
    const decision = nextBatch({
      state,
      verdict,
      lastDurationMs,
      config,
      clock,
    });
    if (decision.action === "hold") {
      state = decision.state;
      // A hold sizes nothing, so the last batch's duration stays for the
      // batch that runs once the hold ends.
      return {
        type: "held",
        verdict: decision.verdict,
        holdUntil: decision.holdUntil,
        heldTooLong: isHeldTooLong(state, clock(), config),
      };
    }
    lastDurationMs = null;
    let startedAt = clock();
    const ran = await Result.tryPromise(async () => {
      const courtWeightEntries = await loadCourtWeightEntries();
      // The batch's own time, without the weights' cache miss.
      startedAt = clock();
      return await runBatch(
        async (tx) =>
          await tryAdvanceCitationAuthoritySweep(tx, {
            limit: decision.size,
            intervalMs,
            courtWeightEntries,
          }),
      );
    });
    // A run decision lasts only once its batch completes, as a backfill's
    // does with its transaction: a failed batch leaves the state it was
    // admitted from, so no failure clears the timeout count.
    if (Result.isError(ran)) {
      const cause = ran.error.cause;
      if (isPgError(cause, PG_ERROR.QUERY_CANCELED)) {
        // A larger batch shrinks, the smallest one holds, then stops.
        const judged = afterStatementTimeout({
          admittedFrom: state,
          ranSize: decision.size,
          verdict,
          config,
          clock,
        });
        if (judged.action === "stop") {
          stopped = {
            type: "stopped",
            reason: judged.reason,
            timeouts: judged.timeouts,
            cause,
          };
          return stopped;
        }
        state = judged.state;
      }
      return { type: "failed", cause };
    }
    // Only a batch that scanned clears the timeout count and measures the
    // batch. A poll between passes or a lost lock ran no batch: the run
    // decision's load judgement lasts, but a timeout episode in progress
    // keeps its count, start and hold count.
    if (ran.value?.type === "advanced") {
      state = decision.state;
      lastDurationMs = clock() - startedAt;
    } else if (state.minSizeTimeouts > 0) {
      const { minSizeTimeouts, heldSince, holdCount } = state;
      state = { ...decision.state, minSizeTimeouts, heldSince, holdCount };
    } else {
      state = decision.state;
    }
    return {
      type: "ran",
      step: ran.value,
      size: decision.size,
      sleepMs: decision.sleepMs,
    };
  };
};

/**
 * The governor's limits for authority batches. A batch holds the rows it
 * writes until its transaction commits, so the whole transaction is what is
 * timed: the size grows only while batches stay under the target, and one
 * decision with many citations can still take a small batch past it.
 */
export const citationAuthorityBatchConfig = (
  config: HealthConfig,
): HealthConfig => ({ ...config, targetDurationMs: 50, minSize: 10 });

type CitationAuthoritySweepRuntimeOptions = Pick<
  CitationAuthoritySweepOptions,
  "initialSize" | "intervalMs"
>;

/**
 * The sweep on the ingestion role, admitted batch by batch by the shared
 * load governor with the deferrable floors the scheduler backfills use.
 */
export const createCitationAuthoritySweepRuntime = (
  db: IngestionScopedDb,
  { initialSize, intervalMs }: CitationAuthoritySweepRuntimeOptions,
) => {
  const config = citationAuthorityBatchConfig(schedulerBackfillConfig());
  const clock = () => Temporal.Now.instant().epochMilliseconds;
  const readVerdict = createDatabaseLoadVerdictReader({
    db: { transaction: db },
    tableName: "case_law_decisions",
    config,
    clock,
    warn: logger.warn,
  });
  return createCitationAuthoritySweep({
    runBatch: async (work) => await db(work),
    readVerdict: async () => await readVerdict(),
    config,
    initialSize,
    intervalMs,
    clock,
  });
};

/** Remove cached contributions before the graph drops a decision's edges. */
export const invalidateRemovedCitationAuthorityTx = async (
  tx: CitationAuthorityTx,
  decisionId: SafeId<"caseLawDecision">,
): Promise<void> => {
  // audit: skip — derived ranking invalidation belongs to the canonical removal audit.
  // Counts are per work, so every version of the removed decision's work and
  // of each work it cites holds its contribution. Their counts are unknown
  // until the sweep counts them again, which zero would not say.
  await tx.execute(sql`
    UPDATE case_law_decisions
    SET citation_authority = 0, citation_count = NULL
    WHERE id IN (
      SELECT unnest(${decisionWorkIdArraySql(sql`touched.id`)})
        FROM (
          SELECT ${decisionId}::uuid AS id
          UNION
          SELECT anchored.cited_decision_id
            FROM ${workAnchoredCitationsSql({
              direction: "outgoing",
              workIds: decisionWorkIdArraySql(sql`${decisionId}::uuid`),
            })}
           WHERE anchored.cited_decision_id IS NOT NULL
        ) touched
    )
  `);
};
