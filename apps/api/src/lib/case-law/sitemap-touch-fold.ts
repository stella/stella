import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import {
  caseLawDecisions,
  caseLawSitemapShardFiles,
  caseLawSitemapShards,
  caseLawSitemapTouches,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { decisionDateSortKeySql } from "@/api/lib/case-law/decision-date-order";
import { publishedCaseLawDecisionFor } from "@/api/lib/case-law/published-decisions-sql";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { redistributableCaseLawSourceSqlFor } from "@/api/lib/case-law/redistribution-sql";
import {
  decisionMonthSqlFor,
  decisionYearSqlFor,
  sitemapDocumentRepresentativeFor,
  sitemapLastModifiedSqlFor,
} from "@/api/lib/case-law/sitemap-shard-sql";
import {
  caseLawSitemapTouchClaimLock,
  tryLockCaseLawSitemapSnapshot,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";

/** The most touches one fold claims: each is a few primary-key probes. */
export const SITEMAP_TOUCH_FOLD_BATCH_LIMIT = 2048;

/**
 * The oldest queued touches, each with whether its fold may take it now.
 *
 * A writer holds its decision's row lock from its update until it commits,
 * and its trigger queues the decision while holding it. Claiming a decision
 * takes a share lock on that row without waiting:
 * - granted: no writer is in flight on the decision, and every later writer
 *   waits for this fold to commit. The fold's next statement therefore reads
 *   every committed write, and a later write finds the touch deleted and
 *   queues a new one.
 * - skipped: a writer is in flight, so its write may not be visible yet. The
 *   touch stays queued for a later fold, which sees that write committed.
 * A decision no longer present has nothing to fold, so its touch may go.
 * The fold never waits on a decision, so it cannot deadlock with a writer.
 */
export const sitemapTouchClaimSql = (limit: number): SQL => sql`
  WITH batch AS MATERIALIZED (
    SELECT ${caseLawSitemapTouches.id} AS id, ${caseLawSitemapTouches.decisionId} AS decision_id
    FROM ${caseLawSitemapTouches}
    ORDER BY ${caseLawSitemapTouches.id}
    LIMIT ${limit}
  ), claimed AS MATERIALIZED (
    SELECT claim.id
    FROM ${caseLawDecisions} AS claim
    WHERE claim.id = ANY(ARRAY(SELECT decision_id FROM batch))
    ORDER BY claim.id
    ${caseLawSitemapTouchClaimLock()}
  ), present AS MATERIALIZED (
    SELECT stored.id
    FROM ${caseLawDecisions} AS stored
    WHERE stored.id = ANY(ARRAY(SELECT decision_id FROM batch))
  )
  SELECT batch.id::text AS touch_id, batch.decision_id::text AS decision_id,
    (claimed.id IS NOT NULL OR present.id IS NULL) AS foldable
  FROM batch
  LEFT JOIN claimed ON claimed.id = batch.decision_id
  LEFT JOIN present ON present.id = batch.decision_id
  ORDER BY batch.id
`;

/** An array literal, built only from identifiers the claim validated. */
const arrayLiteral = (values: readonly string[]) => `{${values.join(",")}}`;

/** The listed representative of a touched decision's language group. */
const REPRESENTATIVE = "sitemap_listed";

/** A re-versioned shard, as its file is keyed. */
const shardFileKeySchema = v.object({
  country: v.string(),
  year: v.string(),
  month: v.string(),
  bucket: v.string(),
});
type SitemapShardFileKey = v.InferOutput<typeof shardFileKeySchema>;
const REPRESENTATIVE_SOURCE = "sitemap_listed_source";
const representativeDecision = {
  decisionDate: sql.raw(`${REPRESENTATIVE}.decision_date`),
};

/**
 * Re-version the shards listing the claimed decisions, raise their last
 * modification and delete the touches, in one statement; it returns the
 * re-versioned shards, whose files `sitemapTouchedFilesDeleteSql` deletes
 * next.
 *
 * A touch is queued only for a published decision whose write moved nothing
 * a shard counts, so the decision's shard and every shard's size are as the
 * last recount left them; only `updated_at` (and with it what a file states
 * for the decision: its slug, number or court, which change only with it)
 * can have advanced. The statement reads each claimed decision as it is now:
 * - Its listed document is the decision itself when it is its group's
 *   representative, else the group's representative in its country (the
 *   eligible version with the lowest id, as `sitemapDocumentRepresentativeFor`
 *   decides), whose file lists it as a language alternate, possibly in
 *   another month.
 * - The shard listing that document gets a new row version, and its last
 *   modification rises to a touched representative's `updated_at`, exactly as
 *   a recount would. A non-representative counts for no shard's last
 *   modification, so it only re-versions its group's shard.
 * - The shard's file is then deleted, so the shard read reads the decisions
 *   until the renderer writes the file again. A render that read before the
 *   touched write finds its shard at another version and stores nothing; one
 *   still holding the row (`caseLawSitemapShardRenderLock`) is waited for,
 *   and its file deleted after it by the next statement. Every shard row is
 *   held before any file is.
 * A decision that has since moved or left is the subject of a logged month,
 * whose recount writes its shards whole; a shard not listed yet waits for
 * that recount too. A document's range is fixed by its date and id, which a
 * touch does not change, so the range listing it is the one whose bounds hold
 * its key. The fold never counts a month.
 */
// sql-perf-allow: bounded by the fold batch (SITEMAP_TOUCH_FOLD_BATCH_LIMIT touches by key), one returned row per re-versioned shard.
export const sitemapTouchFoldSql = ({
  touchIds,
  decisionIds,
}: {
  touchIds: readonly string[];
  decisionIds: readonly string[];
}): SQL => sql`
  WITH touched AS MATERIALIZED (
    SELECT
      ${caseLawDecisions.country} AS country,
      ${caseLawDecisions.languageGroupKey} AS group_key,
      ${decisionYearSqlFor(caseLawDecisions)} AS year,
      ${decisionMonthSqlFor(caseLawDecisions)} AS month,
      ${decisionDateSortKeySql(caseLawDecisions.decisionDate)} AS key_date,
      ${caseLawDecisions.id} AS key_id,
      ${sitemapDocumentRepresentativeFor(caseLawDecisions)} AS representative,
      ${sitemapLastModifiedSqlFor(caseLawDecisions)} AS last_modified_at
    FROM ${caseLawDecisions}
    INNER JOIN ${caseLawSources} ON ${caseLawSources.id} = ${caseLawDecisions.sourceId}
    WHERE ${caseLawDecisions.id} = ANY(${arrayLiteral(decisionIds)}::uuid[])
      AND ${publishedCaseLawDecisionFor(caseLawDecisions)}
      AND ${redistributableCaseLawSource}
    GROUP BY 1, 2, 3, 4, 5, 6, 7
  ), listed AS MATERIALIZED (
    SELECT country, year, month, key_date, key_id, last_modified_at AS raise_to
    FROM touched
    WHERE representative
    UNION ALL
    -- A version that is not its group's representative is listed under the
    -- representative: one probe of the group index per touched version.
    SELECT touched.country, listing.year, listing.month, listing.key_date,
      listing.key_id, NULL::timestamptz
    FROM touched
    CROSS JOIN LATERAL (
      SELECT
        ${decisionYearSqlFor(representativeDecision)} AS year,
        ${decisionMonthSqlFor(representativeDecision)} AS month,
        ${decisionDateSortKeySql(representativeDecision.decisionDate)} AS key_date,
        ${sql.raw(REPRESENTATIVE)}.id AS key_id
      FROM ${publishedCaseLawDecisions} AS ${sql.raw(REPRESENTATIVE)}
      INNER JOIN ${caseLawSources} AS ${sql.raw(REPRESENTATIVE_SOURCE)}
        ON ${sql.raw(REPRESENTATIVE_SOURCE)}.id = ${sql.raw(REPRESENTATIVE)}.source_id
      WHERE ${sql.raw(REPRESENTATIVE)}.country = touched.country
        AND ${sql.raw(REPRESENTATIVE)}.language_group_key = touched.group_key
        AND ${sql.raw(redistributableCaseLawSourceSqlFor(REPRESENTATIVE_SOURCE))}
      ORDER BY ${sql.raw(REPRESENTATIVE)}.id
      LIMIT 1
    ) AS listing
    WHERE NOT touched.representative
  ), targets AS MATERIALIZED (
    -- A month lists either its "all" row or ranges that partition it, so at
    -- most one row holds the key. The probe walks one month's rows of the
    -- primary key, a handful of pages however large the month.
    SELECT shard_row.row_id, shard_row.last_modified_at,
      max(listed.raise_to) AS raise_to
    FROM listed
    CROSS JOIN LATERAL (
      SELECT shard.ctid AS row_id, shard.last_modified_at
      FROM ${caseLawSitemapShards} AS shard
      WHERE shard.country = listed.country
        AND shard.year = listed.year
        AND shard.month = listed.month
        AND (shard.range_start_date IS NULL
          OR (shard.range_start_date, shard.range_start_id) <= (listed.key_date, listed.key_id))
        AND (shard.range_end_date IS NULL
          OR (listed.key_date, listed.key_id) < (shard.range_end_date, shard.range_end_id))
      LIMIT 1
    ) AS shard_row
    GROUP BY 1, 2
  ), versioned AS (
    -- The snapshot fence excludes every other shard writer, so the row ids
    -- read above still name the rows this statement writes. Every target
    -- gets a new version, raised or not.
    UPDATE ${caseLawSitemapShards} AS shard
    SET last_modified_at = GREATEST(shard.last_modified_at, (
      SELECT targets.raise_to FROM targets WHERE targets.row_id = shard.ctid
    ))
    WHERE shard.ctid = ANY(ARRAY(SELECT row_id FROM targets))
    RETURNING shard.country, shard.year, shard.month, shard.bucket
  ), retired AS (
    DELETE FROM ${caseLawSitemapTouches}
    WHERE ${caseLawSitemapTouches.id} = ANY(${arrayLiteral(touchIds)}::bigint[])
    RETURNING 1
  )
  SELECT (SELECT count(*)::int FROM retired) AS retired,
    (SELECT count(*)::int FROM targets
      WHERE targets.raise_to > targets.last_modified_at) AS raised,
    (SELECT coalesce(json_agg(json_build_object(
        'country', country, 'year', year, 'month', month, 'bucket', bucket
      )), '[]'::json) FROM versioned) AS versioned
`;

/**
 * Delete the sitemap files of the shard rows a fold re-versioned
 * (`sitemapTouchFoldSql`), as a statement of its own after the fold's.
 * Every part of one statement reads one snapshot, so a delete inside the
 * fold would miss a file a renderer inserted while the fold waited on that
 * renderer's lock on the shard row, and the file would outlive the touch.
 * This statement's snapshot is taken after that wait, so it sees the file.
 * No file for these rows can be written between the two statements: the
 * fold holds the rows it updated, and a render's write skips a held row.
 */
export const sitemapTouchedFilesDeleteSql = (
  keys: readonly SitemapShardFileKey[],
): SQL => sql`
  WITH dropped AS (
    DELETE FROM ${caseLawSitemapShardFiles}
    WHERE (country, year, month, bucket) IN (
      SELECT country, year, month, bucket
      FROM jsonb_to_recordset(${JSON.stringify(keys)}::text::jsonb)
        AS versioned(country text, year text, month text, bucket text)
    )
    RETURNING 1
  )
  SELECT count(*)::int AS dropped FROM dropped
`;

const claimRowSchema = v.object({
  touch_id: v.pipe(v.string(), v.regex(/^[1-9][0-9]*$/u)),
  decision_id: v.pipe(v.string(), v.uuid()),
  foldable: v.boolean(),
});

const foldRowSchema = v.object({
  retired: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  raised: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  versioned: v.array(shardFileKeySchema),
});

const droppedRowSchema = v.object({
  dropped: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type SitemapTouchFold =
  /** Nothing queued; no lock was taken. */
  | { status: "empty" }
  /** A recount or a removal holds the shard fence; nothing was read. */
  | { status: "held" }
  | {
      status: "folded";
      /** Touches folded and deleted. */
      folded: number;
      /** Touches left queued behind a writer still in flight. */
      retained: number;
      /** Shard rows whose last modification rose. */
      raised: number;
      /** Sitemap files deleted for their shard to be rendered again. */
      dropped: number;
      /** The batch was full, so more may be queued behind it. */
      full: boolean;
    };

/**
 * Fold one batch of at most `limit` queued touches inside the caller's
 * transaction, which must commit before the claimed share locks are useful
 * to anyone else. The shard fence is taken without waiting and skipped when
 * nothing is queued.
 */
export const foldCaseLawSitemapTouches = async (
  tx: Parameters<typeof tryLockCaseLawSitemapSnapshot>[0],
  limit: number,
): Promise<SitemapTouchFold> => {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > SITEMAP_TOUCH_FOLD_BATCH_LIMIT
  ) {
    return panic(
      `Sitemap touch fold batch must be between 1 and ${SITEMAP_TOUCH_FOLD_BATCH_LIMIT}`,
    );
  }
  const queued = v.parse(
    v.object({ queued: v.boolean() }),
    executedRows(
      await tx.execute(
        sql`SELECT EXISTS (SELECT 1 FROM ${caseLawSitemapTouches}) AS queued`,
      ),
    ).at(0),
  ).queued;
  if (!queued) {
    return { status: "empty" };
  }
  if (!(await tryLockCaseLawSitemapSnapshot(tx))) {
    return { status: "held" };
  }
  const claimed = executedRows(
    await tx.execute(sitemapTouchClaimSql(limit)),
  ).map((row) => v.parse(claimRowSchema, row));
  const foldable = claimed.filter((row) => row.foldable);
  const retained = claimed.length - foldable.length;
  const full = claimed.length === limit;
  if (foldable.length === 0) {
    return {
      status: "folded",
      folded: 0,
      retained,
      raised: 0,
      dropped: 0,
      full,
    };
  }
  const folded = v.parse(
    foldRowSchema,
    executedRows(
      await tx.execute(
        sitemapTouchFoldSql({
          touchIds: foldable.map((row) => row.touch_id),
          decisionIds: foldable.map((row) => row.decision_id),
        }),
      ),
    ).at(0),
  );
  const dropped =
    folded.versioned.length === 0
      ? 0
      : v.parse(
          droppedRowSchema,
          executedRows(
            await tx.execute(sitemapTouchedFilesDeleteSql(folded.versioned)),
          ).at(0),
        ).dropped;
  return {
    status: "folded",
    folded: folded.retired,
    retained,
    raised: folded.raised,
    dropped,
    full,
  };
};

/**
 * The queue's depth, read no further than `cap` rows, for the run's log line.
 */
export const readSitemapTouchDepth = async (
  db: { execute: (statement: SQL) => PromiseLike<unknown> },
  cap: number,
): Promise<number> =>
  v.parse(
    v.object({ depth: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
    executedRows(
      await db.execute(sql`
        SELECT count(*)::int AS depth
        FROM (SELECT 1 FROM ${caseLawSitemapTouches} LIMIT ${cap}) AS queued
      `),
    ).at(0),
  ).depth;
