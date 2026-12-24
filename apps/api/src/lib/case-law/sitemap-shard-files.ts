import { panic, Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { PUBLIC_CASE_LAW_PAGE_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { DAY_IN_MS } from "@stll/time";

import {
  caseLawSitemapShardFiles,
  caseLawSitemapShards,
} from "@/api/db/schema";
import { withTightenedSharedStatementTimeout } from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import { SITEMAP_RANGE_ROWS_CEILING } from "@/api/lib/case-law/sitemap-shard-budget";
import {
  decodeSitemapShardBody,
  encodeSitemapShardBody,
  servableSitemapShardFileFormats,
  SITEMAP_SHARD_FILE_FORMAT,
  sitemapShardChangePendingSql,
  sitemapShardFileFormat,
  sitemapShardFileMatchesSql,
} from "@/api/lib/case-law/sitemap-shard-file";
import type { SitemapShardBuilds } from "@/api/lib/case-law/sitemap-shard-file";
import { renderSitemapShardBody } from "@/api/lib/case-law/sitemap-shard-render";
import type {
  SitemapShardState,
  SitemapShardStatementRunner,
} from "@/api/lib/case-law/sitemap-shard-render";
import {
  caseLawSitemapShardFileOrphanClaimLock,
  caseLawSitemapShardRenderLock,
  withAggregateSavepoint,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";

/**
 * How old a file may grow while its shard row stays the same. A recount
 * deletes its month's files and rewrites the rows, and a touch fold deletes
 * the file listing each touched decision, alternates in another month
 * included (`sitemapTouchFoldSql`); a logged change keeps its month's files
 * from being served until its recount. Between a touch and its fold a file
 * can lag by the fold's cadence. The age bounds what no trigger reports, a
 * statement that changes a listed column but leaves `updated_at` as it was,
 * and renders every file once more a week: a few renders an hour on top of
 * the changed shards.
 */
export const SITEMAP_SHARD_FILE_MAX_AGE_MS = 7 * DAY_IN_MS;

/**
 * The most shards one plan names. Each is then rendered in a transaction of
 * its own; a plan is a hint, and every write checks its shard again.
 */
export const SITEMAP_SHARD_FILE_PLAN_LIMIT = 16;

/**
 * The most shards a run hands the next one as failed, to be taken after
 * every other shard. More failures than this in one run leave the rest in
 * their usual order.
 */
export const SITEMAP_SHARD_FILE_DEFERRED_LIMIT = 64;

/** Files of shards no longer listed, deleted per plan. */
const SITEMAP_SHARD_FILE_ORPHAN_DELETE_LIMIT = 512;

/** Why a shard is rendered, in the order the renderer takes them. */
const SITEMAP_SHARD_FILE_RENDER_REASONS = [
  "missing",
  "stale",
  "outdated",
  "aged",
] as const;

const shard = alias(caseLawSitemapShards, "shard");
const file = alias(caseLawSitemapShardFiles, "file");
/** The aliased relations as a FROM item; their columns render qualified by the alias. */
const shardFrom = sql`${caseLawSitemapShards} AS ${sql.identifier("shard")}`;
const fileFrom = sql`${caseLawSitemapShardFiles} AS ${sql.identifier("file")}`;
/**
 * The shard row version a plan read: every update, recount and removal
 * writes a new one, so a write that finds the same version finds the row the
 * render read for.
 */
const shardVersion = sql`${sql.identifier("shard")}.xmin`;

const sameShard = sql`${file.country} = ${shard.country}
  AND ${file.year} = ${shard.year}
  AND ${file.month} = ${shard.month}
  AND ${file.bucket} = ${shard.bucket}`;

const shardKeyText = sql`(${shard.country} || '|' || ${shard.year} || '|' || ${shard.month} || '|' || ${shard.bucket})`;

/** A shard's key as the run lists shards it will not try again. */
export const sitemapShardKeyText = ({
  country,
  year,
  month,
  bucket,
}: Pick<SitemapShardState, "bucket" | "country" | "month" | "year">) =>
  `${country}|${year}|${month}|${bucket}`;

const publicCountries = sql.join(
  PUBLIC_CASE_LAW_PAGE_COUNTRIES.map((country) => sql`${country}`),
  sql`, `,
);

/**
 * A shard the renderer may render: a public country's, within what one read
 * may serve (the shard read refuses a larger one without reading it), with
 * no change logged for its month that a recount has yet to follow (its
 * recount rewrites the row, so a render now would be discarded), and not one
 * this run already skips.
 */
const renderableShard = (skipped: readonly string[]): SQL =>
  sql`${shard.country} IN (${publicCountries})
    AND ${shard.total} <= ${SITEMAP_RANGE_ROWS_CEILING}
    AND NOT ${sitemapShardChangePendingSql(shard)}
    ${
      skipped.length === 0
        ? sql``
        : sql`AND ${shardKeyText} NOT IN (${sql.join(
            skipped.map((key) => sql`${key}`),
            sql`, `,
          )})`
    }`;

/**
 * Whether a shard is one an earlier run failed to render: such shards are
 * still rendered, after every other candidate, so a shard that fails each run
 * costs the run its time last instead of first.
 */
const deferredShard = (deferred: readonly string[]): SQL =>
  deferred.length === 0
    ? sql`false`
    : sql`${shardKeyText} IN (${sql.join(
        deferred.map((key) => sql`${key}`),
        sql`, `,
      )})`;

const shardState = sql`${shard.country} AS country, ${shard.year} AS year,
  ${shard.month} AS month, ${shard.bucket} AS bucket, ${shard.total} AS total,
  ${shardVersion}::text AS version,
  ${shard.lastModifiedAt} AS last_modified_order,
  ${shard.rangeStartDate}::text AS range_start_date,
  ${shard.rangeStartId}::text AS range_start_id,
  ${shard.rangeEndDate}::text AS range_end_date,
  ${shard.rangeEndId}::text AS range_end_id`;

/**
 * The next shards to render, at most `limit`: first listed shards with no
 * file, newest last modification first; then files that may not be served,
 * rendered for another state of their shard (range, count or last
 * modification) or by a build that is not known to answer alike; then the
 * files an earlier of `builds` stored, which are served meanwhile; then the
 * oldest files past `renderedBefore`. Shards in `deferred` come after all of
 * those. Each comes with the row version it was read at. A month with a
 * logged change waits for its recount.
 *
 * A shard with no servable file is served by reading its decisions, so the
 * order only decides which shards stop doing that first. A month a write logs is
 * recounted with its files deleted, and most such writes raise the month's
 * last modification, so these come before the cold backlog of a first fill.
 * Each pass reads the whole shard snapshot (one row per listed shard, a few
 * thousand) with one primary-key probe of the files and of the change log
 * per row, so the top-N sort by last modification needs no index of its own.
 * It locks nothing. Exported for the plan contract.
 *
 * A pass asks only what its file was rendered for: `renderableShard` has
 * already left out every shard with a pending change, so the two together are
 * what the shard read asks (`sitemapShardFileServableSql`), and the change log
 * is probed once per row.
 */
export const sitemapShardFileCandidatesSql = ({
  builds,
  deferred,
  limit,
  renderedBefore,
  skipped,
}: {
  builds: SitemapShardBuilds;
  deferred: readonly string[];
  limit: number;
  renderedBefore: Date;
  skipped: readonly string[];
}): SQL => {
  const servableFormats = servableSitemapShardFileFormats(builds);
  const currentFormat = sitemapShardFileFormat(builds.renderSourceSha256);
  return sql`
  WITH missing AS MATERIALIZED (
    SELECT 'missing' AS reason, NULL::timestamptz AS rendered_at,
      ${deferredShard(deferred)} AS deferred, ${shardState}
    FROM ${shardFrom}
    WHERE ${renderableShard(skipped)}
      AND NOT EXISTS (SELECT 1 FROM ${fileFrom} WHERE ${sameShard})
    ORDER BY deferred, ${shard.lastModifiedAt} DESC, ${shard.country}, ${shard.year}, ${shard.month}, ${shard.bucket}
    LIMIT ${limit}
  ), stale AS MATERIALIZED (
    SELECT 'stale' AS reason, ${file.renderedAt} AS rendered_at,
      ${deferredShard(deferred)} AS deferred, ${shardState}
    FROM ${shardFrom}
    INNER JOIN ${fileFrom} ON ${sameShard}
    WHERE ${renderableShard(skipped)}
      AND NOT ${sitemapShardFileMatchesSql(file, shard, servableFormats)}
    ORDER BY deferred, ${shard.country}, ${shard.year}, ${shard.month}, ${shard.bucket}
    LIMIT ${limit}
  ), outdated AS MATERIALIZED (
    SELECT 'outdated' AS reason, ${file.renderedAt} AS rendered_at,
      ${deferredShard(deferred)} AS deferred, ${shardState}
    FROM ${shardFrom}
    INNER JOIN ${fileFrom} ON ${sameShard}
    WHERE ${renderableShard(skipped)}
      AND ${sitemapShardFileMatchesSql(file, shard, servableFormats)}
      AND ${file.bodyFormat} <> ${currentFormat}
    ORDER BY deferred, ${file.renderedAt}, ${shard.country}, ${shard.year}, ${shard.month}, ${shard.bucket}
    LIMIT ${limit}
  ), aged AS MATERIALIZED (
    SELECT 'aged' AS reason, ${file.renderedAt} AS rendered_at,
      ${deferredShard(deferred)} AS deferred, ${shardState}
    FROM ${shardFrom}
    INNER JOIN ${fileFrom} ON ${sameShard}
    WHERE ${renderableShard(skipped)}
      AND ${sitemapShardFileMatchesSql(file, shard, [currentFormat])}
      AND ${file.renderedAt} < ${renderedBefore.toISOString()}::timestamptz
    ORDER BY deferred, ${file.renderedAt}, ${shard.country}, ${shard.year}, ${shard.month}, ${shard.bucket}
    LIMIT ${limit}
  )
  SELECT candidate.*
  FROM (
    SELECT * FROM missing
    UNION ALL SELECT * FROM stale
    UNION ALL SELECT * FROM outdated
    UNION ALL SELECT * FROM aged
  ) AS candidate
  ORDER BY
    candidate.deferred,
    CASE candidate.reason WHEN 'missing' THEN 0 WHEN 'stale' THEN 1 WHEN 'outdated' THEN 2 ELSE 3 END,
    candidate.rendered_at NULLS FIRST,
    candidate.last_modified_order DESC,
    candidate.country, candidate.year, candidate.month, candidate.bucket
  LIMIT ${limit}
`;
};

/**
 * Delete at most `limit` files no public listed shard names: its row was
 * dropped by a cut, or its country left the public list. A file another
 * transaction holds (a recount deleting its month's files) is skipped rather
 * than waited for.
 */
const sitemapShardFileOrphansDeleteSql = (limit: number): SQL =>
  // sql-perf-allow: small table case_law_sitemap_shard_files, one row per listed shard, probed by the shard primary key
  sql`
  WITH orphaned AS MATERIALIZED (
    SELECT ${file.country} AS country, ${file.year} AS year,
      ${file.month} AS month, ${file.bucket} AS bucket
    FROM ${fileFrom}
    WHERE ${file.country} NOT IN (${publicCountries})
      OR NOT EXISTS (SELECT 1 FROM ${shardFrom} WHERE ${sameShard})
    ORDER BY 1, 2, 3, 4
    LIMIT ${limit}
    ${caseLawSitemapShardFileOrphanClaimLock()}
  ), deleted AS (
    DELETE FROM ${caseLawSitemapShardFiles}
    WHERE (country, year, month, bucket) IN (
      SELECT country, year, month, bucket FROM orphaned
    )
    RETURNING 1
  )
  SELECT count(*)::int AS deleted FROM deleted
`;

const rangeText = v.nullable(v.string());
const candidateRowSchema = v.object({
  reason: v.picklist(SITEMAP_SHARD_FILE_RENDER_REASONS),
  country: v.string(),
  year: v.string(),
  month: v.string(),
  bucket: v.string(),
  total: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  version: v.pipe(v.string(), v.regex(/^\d+$/u)),
  range_start_date: rangeText,
  range_start_id: rangeText,
  range_end_date: rangeText,
  range_end_id: rangeText,
});
type CandidateRow = v.InferOutput<typeof candidateRowSchema>;

const rangeBound = (
  date: string | null,
  id: string | null,
): SitemapShardState["range"]["start"] => {
  if (date === null && id === null) {
    return null;
  }
  if (date === null || id === null) {
    return panic("A sitemap range bound must name both its date and its id");
  }
  return { date, id };
};

/** A shard a plan named, as its row was when the plan read it. */
export type SitemapShardFileCandidate = {
  reason: (typeof SITEMAP_SHARD_FILE_RENDER_REASONS)[number];
  /** `sitemapShardKeyText` of the shard. */
  key: string;
  /** The shard row's version (`xmin`) the plan read. */
  version: string;
  state: SitemapShardState;
};

const candidateOf = (row: CandidateRow): SitemapShardFileCandidate => {
  const state: SitemapShardState = {
    country: row.country,
    year: row.year,
    month: row.month,
    bucket: row.bucket,
    total: row.total,
    range: {
      start: rangeBound(row.range_start_date, row.range_start_id),
      end: rangeBound(row.range_end_date, row.range_end_id),
    },
  };
  return {
    reason: row.reason,
    key: sitemapShardKeyText(state),
    version: row.version,
    state,
  };
};

type RenderTransaction = Pick<Transaction, "execute" | "select">;
type SavepointRenderTransaction = Pick<
  Transaction,
  "execute" | "select" | "transaction"
>;

export type SitemapShardFilePlan = {
  /** The shards to render next, in order, each in its own transaction. */
  candidates: SitemapShardFileCandidate[];
  /** Files deleted because no public listed shard names them. */
  deleted: number;
  /** The plan took all it could, so more may wait behind it. */
  full: boolean;
};

/**
 * Delete files no listed shard names and name the next `limit` shards to
 * render, the `deferred` ones after all others. A short transaction: it reads
 * the shard snapshot and the files, and holds only the orphan files it
 * deletes until it commits.
 */
export const planCaseLawSitemapShardFileRenders = async (
  tx: RenderTransaction,
  {
    builds,
    deferred,
    limit,
    now,
    skipped,
  }: {
    builds: SitemapShardBuilds;
    deferred: readonly string[];
    limit: number;
    now: Date;
    skipped: readonly string[];
  },
): Promise<SitemapShardFilePlan> => {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > SITEMAP_SHARD_FILE_PLAN_LIMIT
  ) {
    return panic(
      `Sitemap file render plan must name between 1 and ${String(SITEMAP_SHARD_FILE_PLAN_LIMIT)} shards`,
    );
  }
  if (deferred.length > SITEMAP_SHARD_FILE_DEFERRED_LIMIT) {
    return panic(
      `Sitemap file render plan defers at most ${String(SITEMAP_SHARD_FILE_DEFERRED_LIMIT)} shards`,
    );
  }
  const candidates = executedRows(
    await tx.execute(
      sitemapShardFileCandidatesSql({
        builds,
        deferred,
        limit,
        renderedBefore: new Date(now.getTime() - SITEMAP_SHARD_FILE_MAX_AGE_MS),
        skipped,
      }),
    ),
  ).map((row) => candidateOf(v.parse(candidateRowSchema, row)));
  const { deleted } = v.parse(
    v.object({ deleted: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
    executedRows(
      await tx.execute(
        sitemapShardFileOrphansDeleteSql(
          SITEMAP_SHARD_FILE_ORPHAN_DELETE_LIMIT,
        ),
      ),
    ).at(0),
  );
  return {
    candidates,
    deleted,
    full:
      candidates.length === limit ||
      deleted === SITEMAP_SHARD_FILE_ORPHAN_DELETE_LIMIT,
  };
};

/** An encoded body did not decode back to the body it encodes. */
class SitemapShardFileEncodingError extends TaggedError(
  "SitemapShardFileEncodingError",
)<{ message: string; shard: string }> {}

export type SitemapShardFileRead =
  | { type: "refused" }
  | { type: "body"; body: Buffer }
  /** The run's time was spent between two of the render's statements. */
  | { type: "stopped" };

/**
 * Runs each of a render's statements while the run has time left
 * (`remainingMs`), under a statement timeout no longer than that time, and
 * declines the next one once it has none: a render stops between statements
 * rather than holding the run past its budget.
 */
const runSitemapShardStatementsWithin =
  (
    tx: RenderTransaction,
    remainingMs: () => number,
  ): SitemapShardStatementRunner<{ type: "stopped" }> =>
  async (statement) => {
    const remaining = remainingMs();
    if (remaining <= 0) {
      return { type: "stopped" };
    }
    // Rounded up, so a statement the run's time cancels ends at or past the
    // deadline: the caller then reads no time left and answers `stopped`,
    // and only a cancel by a tighter timeout of its own is `timedOut`.
    return {
      type: "ran",
      value: await withTightenedSharedStatementTimeout(
        tx,
        Math.ceil(remaining),
        statement,
      ),
    };
  };

/**
 * Read one planned shard's decisions with the shard read's own render and
 * encode its answer, while the run has time left (`remainingMs`,
 * `runSitemapShardStatementsWithin`). Takes no row lock: a write that changes
 * the shard meanwhile is caught by the write (`writeSitemapShardFile`). An
 * encoding that does not decode back to the same body is never stored: it
 * rejects the enclosing transaction, so the route's unreadable-file branch
 * stays one that should not happen.
 */
export const readSitemapShardFileBody = async (
  tx: RenderTransaction,
  candidate: SitemapShardFileCandidate,
  remainingMs: () => number,
): Promise<SitemapShardFileRead> => {
  const render = await renderSitemapShardBody(
    tx,
    candidate.state,
    runSitemapShardStatementsWithin(tx, remainingMs),
  );
  switch (render.type) {
    case "invalidShard":
      return panic(`Listed sitemap shard ${candidate.key} names no month`);
    case "capacityExceeded":
      return { type: "refused" };
    case "stopped":
      return { type: "stopped" };
    case "body": {
      const body = encodeSitemapShardBody(render.body);
      const decoded = decodeSitemapShardBody(body);
      if (decoded === null || !Bun.deepEquals(decoded, render.body)) {
        return abortTransaction(
          new SitemapShardFileEncodingError({
            message: `Sitemap shard ${candidate.key} body does not decode back to itself; nothing was stored`,
            shard: candidate.key,
          }),
        );
      }
      return { type: "body", body };
    }
    default:
      render satisfies never;
      return panic("Unknown sitemap shard render");
  }
};

/**
 * Store `body` for `candidate` in one statement, only while its shard row is
 * still the version the plan read and its month has no change logged since:
 * otherwise nothing is written and the shard is planned again later. The
 * stored state is the row's own, so the file is current for exactly that row.
 * The row is taken with `caseLawSitemapShardRenderLock` for this statement
 * only: a recount, removal or fold writing it is never waited for, and waits
 * for no more than this statement's commit before deleting the file.
 */
const sitemapShardFileWriteSql = ({
  candidate,
  body,
  renderedAt,
}: {
  candidate: SitemapShardFileCandidate;
  body: Buffer;
  renderedAt: Date;
}): SQL => sql`
  WITH current AS MATERIALIZED (
    SELECT ${shard.country} AS country, ${shard.year} AS year,
      ${shard.month} AS month, ${shard.bucket} AS bucket, ${shard.total} AS total,
      ${shard.lastModifiedAt} AS last_modified_at,
      ${shard.rangeStartDate} AS range_start_date, ${shard.rangeStartId} AS range_start_id,
      ${shard.rangeEndDate} AS range_end_date, ${shard.rangeEndId} AS range_end_id
    FROM ${shardFrom}
    WHERE ${shard.country} = ${candidate.state.country}
      AND ${shard.year} = ${candidate.state.year}
      AND ${shard.month} = ${candidate.state.month}
      AND ${shard.bucket} = ${candidate.state.bucket}
      AND ${shardVersion} = ${candidate.version}::xid
      AND NOT ${sitemapShardChangePendingSql(shard)}
    ${caseLawSitemapShardRenderLock()}
  )
  INSERT INTO ${caseLawSitemapShardFiles} (
    country, year, month, bucket, total, last_modified_at,
    range_start_date, range_start_id, range_end_date, range_end_id,
    body_format, body, rendered_at
  )
  SELECT country, year, month, bucket, total, last_modified_at,
    range_start_date, range_start_id, range_end_date, range_end_id,
    ${SITEMAP_SHARD_FILE_FORMAT}, ${sql.param(body, caseLawSitemapShardFiles.body)},
    ${renderedAt.toISOString()}::timestamptz
  FROM current
  ON CONFLICT (country, year, month, bucket) DO UPDATE SET
    total = excluded.total,
    last_modified_at = excluded.last_modified_at,
    range_start_date = excluded.range_start_date,
    range_start_id = excluded.range_start_id,
    range_end_date = excluded.range_end_date,
    range_end_id = excluded.range_end_id,
    body_format = excluded.body_format,
    body = excluded.body,
    rendered_at = excluded.rendered_at
  RETURNING 1 AS written
`;

/** Whether the file was written; see `sitemapShardFileWriteSql`. */
export const writeSitemapShardFile = async (
  tx: RenderTransaction,
  options: {
    candidate: SitemapShardFileCandidate;
    body: Buffer;
    renderedAt: Date;
  },
): Promise<boolean> => {
  const written = executedRows(
    await tx.execute(sitemapShardFileWriteSql(options)),
  );
  return written.length > 0;
};

export type SitemapShardFileRender =
  | { outcome: "refused" | "superseded" | "written" }
  /** The shard's read or write ran past the statement timeout; nothing was stored. */
  | { outcome: "timedOut"; cause: unknown }
  /**
   * The run's time was spent before the shard's read and write finished: between two
   * of its statements, or by the statement timeout its remaining time set.
   * Nothing was stored.
   */
  | { outcome: "stopped" };

/**
 * Render one planned shard: read its decisions, then write the file if its
 * shard is unchanged (`writeSitemapShardFile`). The caller runs each in a
 * transaction of its own, so no shard row is held while decisions are read.
 *
 * The read runs in a savepoint, within the run's remaining time
 * (`remainingMs`). One that runs past the statement timeout rolls back to it
 * and is answered as this shard's outcome, and the transaction commits: a
 * slow shard is that shard's failure, not a sign of load for the whole run,
 * which the governor reads from its own indicators. A read the run's time
 * ended, between statements or by the timeout that time set, is `stopped`.
 */
export const renderCaseLawSitemapShardFile = async (
  tx: SavepointRenderTransaction,
  {
    candidate,
    now,
    remainingMs,
  }: {
    candidate: SitemapShardFileCandidate;
    now: Date;
    remainingMs: () => number;
  },
): Promise<SitemapShardFileRender> => {
  const read = await Result.tryPromise({
    try: async () =>
      await withAggregateSavepoint(
        tx,
        async (savepoint: SavepointRenderTransaction) =>
          await readSitemapShardFileBody(savepoint, candidate, remainingMs),
      ),
    catch: (cause: unknown) => cause,
  });
  if (read.isErr()) {
    if (isPgError(read.error, PG_ERROR.QUERY_CANCELED)) {
      return remainingMs() <= 0
        ? { outcome: "stopped" }
        : { outcome: "timedOut", cause: read.error };
    }
    // Any other failure rolls the shard's transaction back whole.
    return abortTransaction(read.error);
  }
  if (read.value.type === "refused") {
    return { outcome: "refused" };
  }
  if (read.value.type === "stopped") {
    return { outcome: "stopped" };
  }
  const { body } = read.value;
  // The write is one of the render's statements too: it starts only while
  // the run has time left and runs under that time, in a savepoint so a
  // timeout is this shard's outcome rather than the transaction's.
  const write = await Result.tryPromise({
    try: async () =>
      await withAggregateSavepoint(
        tx,
        async (savepoint: SavepointRenderTransaction) =>
          await runSitemapShardStatementsWithin(
            savepoint,
            remainingMs,
          )(
            async () =>
              await writeSitemapShardFile(savepoint, {
                candidate,
                body,
                renderedAt: now,
              }),
          ),
      ),
    catch: (cause: unknown) => cause,
  });
  if (write.isErr()) {
    if (isPgError(write.error, PG_ERROR.QUERY_CANCELED)) {
      return remainingMs() <= 0
        ? { outcome: "stopped" }
        : { outcome: "timedOut", cause: write.error };
    }
    return abortTransaction(write.error);
  }
  if (write.value.type === "stopped") {
    return { outcome: "stopped" };
  }
  return { outcome: write.value.value ? "written" : "superseded" };
};
