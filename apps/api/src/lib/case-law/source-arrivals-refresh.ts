import { panic } from "better-result";
import { type SQL, sql, type SQLWrapper } from "drizzle-orm";

import { caseLawSourceArrivals, caseLawSources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  SOURCE_ARRIVALS_COUNT_SPAN_MS,
  SOURCE_ARRIVALS_WINDOW_MS,
} from "@/api/lib/case-law/source-arrivals-window";
import {
  lockCaseLawSourceArrivalsSwap,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The connection the scheduler task opens. The span counts run as their own
 * statements on it; the refresh owns the transaction that swaps the snapshot.
 */
type RefreshDb = {
  execute: (query: SQL) => Promise<unknown>;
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
 * single source; the all-source refresh counts the window span by span below.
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

type ArrivalsSpan = { since: Date; until: Date };

/**
 * The week before `now` as consecutive spans of at most
 * `SOURCE_ARRIVALS_COUNT_SPAN_MS`, oldest first. They tile `[now - week, now)`
 * exactly: no instant is counted twice or left out.
 */
export const sourceArrivalsSpans = (now: Date): readonly ArrivalsSpan[] => {
  const end = now.getTime();
  const spans: ArrivalsSpan[] = [];
  for (
    let since = end - SOURCE_ARRIVALS_WINDOW_MS;
    since < end;
    since += SOURCE_ARRIVALS_COUNT_SPAN_MS
  ) {
    spans.push({
      since: new Date(since),
      until: new Date(Math.min(since + SOURCE_ARRIVALS_COUNT_SPAN_MS, end)),
    });
  }
  return spans;
};

/**
 * Every source's published arrivals in one span. The span is read once and
 * grouped by source: a per-source range would revisit the same heap pages for
 * each source when recent inserts are interleaved and not yet all-visible.
 * A week of bulk ingest is exactly such a range, so the week is never one
 * statement: each span is its own, with a snapshot only as old as the span's
 * count, and none holds vacuum back for the whole week.
 */
export const sourceArrivalsSpanCountQuery = ({ since, until }: ArrivalsSpan) =>
  sql`
  SELECT d.source_id, count(*)::integer AS added
  FROM case_law_published_decisions d
  WHERE ${sourceArrivalsWindowSql(since, until)}
  GROUP BY d.source_id
`;

const spanCountRow = (row: unknown): { sourceId: string; added: number } => {
  if (
    isRecord(row) &&
    typeof row["source_id"] === "string" &&
    typeof row["added"] === "number" &&
    Number.isSafeInteger(row["added"])
  ) {
    return { sourceId: row["source_id"], added: row["added"] };
  }
  return panic("Source arrivals span count returned an unexpected row.");
};

const snapshotRow = (row: unknown): string => {
  if (isRecord(row) && typeof row["snapshot"] === "string") {
    return row["snapshot"];
  }
  return panic("Source arrivals start snapshot returned an unexpected row.");
};

/**
 * Sum the week's spans per source, one statement per span, and the snapshot
 * taken before the first. Every span statement starts later and sees every
 * transaction that snapshot sees, so a removal it sees is reflected in every
 * span; one it does not see may be reflected in some spans and not others.
 */
const countSourceArrivals = async (
  db: Pick<RefreshDb, "execute">,
  { now, signal }: { now: Date; signal: AbortSignal | undefined },
): Promise<{ counts: ReadonlyMap<string, number>; startSnapshot: string }> => {
  const [startSnapshot] = executedRows(
    await db.execute(sql`SELECT pg_current_snapshot()::text AS snapshot`),
  ).map(snapshotRow);
  if (startSnapshot === undefined) {
    return panic("Source arrivals start snapshot returned no row.");
  }
  const counts = new Map<string, number>();
  for (const span of sourceArrivalsSpans(now)) {
    signal?.throwIfAborted();
    const rows = executedRows(
      // db-await-in-loop: 168 fixed one-hour spans, independent of the data; in sequence so no snapshot covers the week
      await db.execute(sourceArrivalsSpanCountQuery(span)),
    );
    for (const { sourceId, added } of rows.map(spanCountRow)) {
      counts.set(sourceId, (counts.get(sourceId) ?? 0) + added);
    }
  }
  return { counts, startSnapshot };
};

/** Whether source `s` has no removal the start snapshot cannot see. */
const removalSeenBy = (startSnapshot: string) => sql`(
  s.arrivals_removed_in IS NULL
  OR pg_visible_in_snapshot(s.arrivals_removed_in, ${startSnapshot}::pg_snapshot)
)`;

const summaryRow = (row: unknown): { sources: number; withheld: number } => {
  if (
    isRecord(row) &&
    typeof row["sources"] === "number" &&
    typeof row["withheld"] === "number"
  ) {
    return { sources: row["sources"], withheld: row["withheld"] };
  }
  return panic("Source arrivals refresh aggregate returned an unexpected row.");
};

/**
 * Replace every source's weekly arrivals atomically. The week is counted span
 * by span first; only the swap is a transaction. Every source is stored,
 * withheld ones included and those without arrivals as zero: the reader's row
 * policy decides what is published, so a policy change takes effect on the
 * next read, not the next refresh.
 *
 * A removal wins over a count taken around it. The counts run outside the
 * fence removals take (`lockCaseLawRemovalSnapshots`), so the swap first
 * takes a lock that fence conflicts with: a removal still in progress
 * commits before the swap reads, and one that starts later waits for the
 * swap and discards what it stored. A source whose latest removal the start
 * snapshot cannot see may have had removed decisions counted, so the swap
 * stores no row for it and its arrivals stay unknown until the next recount,
 * exactly as the removal left them. That removal is recorded on the source
 * (`arrivals_removed_in`), so a source never counted and one just discarded
 * are told apart from stored state.
 */
export const refreshCaseLawSourceArrivals = async (
  db: RefreshDb,
  { now, signal }: { now: Date; signal?: AbortSignal },
) => {
  const { counts, startSnapshot } = await countSourceArrivals(db, {
    now,
    signal,
  });
  signal?.throwIfAborted();
  const counted = JSON.stringify(
    Array.from(counts, ([source_id, added]) => ({ source_id, added })),
  );
  return await withAggregateTransaction(db, async (tx) => {
    // The statements after it see a removal it waited for.
    await lockCaseLawSourceArrivalsSwap(tx);
    await tx.delete(caseLawSourceArrivals).where(sql`true`);
    await tx.execute(sql`
      INSERT INTO ${caseLawSourceArrivals}
        (source_id, added_last_week, counted_at)
      SELECT s.id, coalesce(counted.added, 0), ${now.toISOString()}::timestamptz
      FROM case_law_sources s
      LEFT JOIN jsonb_to_recordset(${counted}::text::jsonb)
        AS counted(source_id uuid, added integer) ON counted.source_id = s.id
      WHERE ${removalSeenBy(startSnapshot)}
    `);

    const [summary] = executedRows(
      await tx.execute(sql`
        SELECT
          (SELECT count(*)::integer FROM ${caseLawSourceArrivals}) AS sources,
          (SELECT count(*)::integer FROM case_law_sources s
            WHERE NOT (${removalSeenBy(startSnapshot)})) AS withheld
      `),
    ).map(summaryRow);
    if (!summary) {
      panic("Source arrivals refresh aggregate returned no row.");
    }
    signal?.throwIfAborted();
    return summary;
  });
};

/**
 * A changed source has no arrivals snapshot until its next recount. The
 * removal's own transaction is recorded on the source, so a recount that
 * began before it commits cannot store a count taken around it.
 */
export const invalidateCaseLawSourceArrivalsTx = async (
  tx: Transaction,
  sourceId: SafeId<"caseLawSource">,
): Promise<void> => {
  // One statement: the stored count and the fence go together or not at all.
  // audit: skip — arrivals invalidation belongs to the canonical removal audit.
  await tx.execute(sql`
    WITH discarded AS (
      DELETE FROM ${caseLawSourceArrivals}
      WHERE ${caseLawSourceArrivals.sourceId} = ${sourceId}
    )
    UPDATE ${caseLawSources}
    SET arrivals_removed_in = pg_current_xact_id()
    WHERE ${caseLawSources.id} = ${sourceId}
  `);
};
