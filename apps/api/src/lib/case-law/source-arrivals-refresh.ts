import { panic } from "better-result";
import { eq, sql, type SQLWrapper } from "drizzle-orm";

import { caseLawSourceArrivals } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { SOURCE_ARRIVALS_WINDOW_MS } from "@/api/lib/case-law/source-arrivals-window";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";

/** The connection the scheduler task opens; the refresh owns its transaction. */
type RefreshDb = {
  transaction: <Value>(
    run: (tx: Transaction) => Promise<Value>,
  ) => Promise<Value>;
};

const sourceArrivalsWindowSql = (since: Date, until: Date) => sql`
  d.created_at >= ${since.toISOString()}::timestamptz
  AND d.created_at < ${until.toISOString()}::timestamptz
`;

/**
 * One source's published arrivals in `[since, until)`.
 *
 * `case_law_decisions_source_arrivals_published_idx` is `(source_id, created_at)`,
 * partial on the publication gate, so the window is an index range and is
 * counted off the index. It still visits the heap for every page not yet
 * marked all-visible, and a week of bulk ingest is exactly the freshly
 * written, not yet vacuumed range. The ingestion invariant uses this for a
 * single source; the all-source refresh scans the window once below.
 */
export const sourceArrivalsCountSql = ({
  since,
  sourceId,
  until,
}: {
  since: Date;
  /** The outer query's source id column the count correlates with. */
  sourceId: SQLWrapper;
  until: Date;
}) =>
  // sql-perf-allow: index case_law_decisions_source_arrivals_published_idx, one created_at range per source
  sql`
  SELECT count(*)::integer AS added_last_week
  FROM case_law_published_decisions d
  WHERE d.source_id = ${sourceId}
    AND ${sourceArrivalsWindowSql(since, until)}
`;

/**
 * Read the date range once before joining sources. A per-source range revisits
 * the same heap pages for each source when recent inserts are interleaved and
 * their pages are not yet all-visible.
 */
export const sourceArrivalsRefreshQuery = (now: Date) => sql`
  SELECT s.id AS source_id, coalesce(recent.added_last_week, 0) AS added_last_week
  FROM case_law_sources s
  LEFT JOIN (
    SELECT d.source_id, count(*)::integer AS added_last_week
    FROM case_law_published_decisions d
    WHERE ${sourceArrivalsWindowSql(
      new Date(now.getTime() - SOURCE_ARRIVALS_WINDOW_MS),
      now,
    )}
    GROUP BY d.source_id
  ) AS recent ON recent.source_id = s.id
`;

/**
 * Replace every source's weekly arrivals atomically. Every source is counted,
 * withheld ones included: the reader's row policy decides what is published,
 * so a policy change takes effect on the next read, not the next refresh.
 */
export const refreshCaseLawSourceArrivals = async (
  db: RefreshDb,
  { now, signal }: { now: Date; signal?: AbortSignal },
) =>
  await withAggregateTransaction(db, async (tx) => {
    await tx.delete(caseLawSourceArrivals).where(sql`true`);
    await tx.execute(sql`
      INSERT INTO ${caseLawSourceArrivals}
        (source_id, added_last_week, counted_at)
      SELECT source_id, added_last_week, ${now.toISOString()}::timestamptz
      FROM (${sourceArrivalsRefreshQuery(now)}) AS counted
    `);

    const [summary] = await tx
      .select({ sources: sql<number>`count(*)::int` })
      .from(caseLawSourceArrivals);
    if (!summary) {
      panic("Source arrivals refresh aggregate returned no row.");
    }
    signal?.throwIfAborted();
    return { sources: summary.sources };
  });

/** A changed source has no arrivals snapshot until its next recount. */
export const invalidateCaseLawSourceArrivalsTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
): Promise<void> => {
  // audit: skip — arrivals invalidation belongs to the canonical removal audit.
  await tx
    .delete(caseLawSourceArrivals)
    .where(eq(caseLawSourceArrivals.sourceId, sourceId));
};
