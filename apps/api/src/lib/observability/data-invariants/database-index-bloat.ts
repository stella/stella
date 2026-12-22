import { desc, sql } from "drizzle-orm";

import { readBounded } from "@/api/lib/db/read-bounded";
import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantReadDb,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";

type IndexBloatLimits = {
  /** Smaller indexes cost a vacuum little, whatever they hold. */
  minBytes: number;
  /** Above what any B-tree entry takes: one is at most a third of a page. */
  maxBytesPerEntry: number;
};

const INDEX_BLOAT_LIMITS = {
  minBytes: 500_000_000,
  maxBytesPerEntry: 10_000,
} as const satisfies IndexBloatLimits;

/** Far above the number of indexes of that size; past it the check says so. */
const MAX_LARGE_INDEXES = 1000;

/**
 * No large B-tree index is mostly empty pages. A table filled in bulk and then
 * deleted leaves them behind, and only a rebuild gives them back; until then
 * every vacuum of the table reads the whole index.
 *
 * Entries are the index's own count, not the table's rows: a partial index
 * over a drained queue is empty however many rows its table holds. The count
 * is the one the last vacuum or analyze left, and an index neither has counted
 * (`reltuples` below zero) is not judged, nor one still being built (not yet
 * valid), nor another session's temporary one. Catalog reads only.
 */
export const databaseIndexBloatInvariant = ({
  db,
  limits = INDEX_BLOAT_LIMITS,
}: {
  db: DataInvariantReadDb;
  limits?: IndexBloatLimits;
}): DataInvariant<
  "index-mostly-empty" | "large-indexes-overflow",
  typeof DATA_INVARIANT_ID.databaseIndexBloat
> => ({
  id: DATA_INVARIANT_ID.databaseIndexBloat,
  owner: "database",
  severity: "warning",
  check: async () => {
    const bytes = sql<number>`pg_catalog.pg_relation_size(c.oid)::float8`;
    const large = await db(
      async (tx) =>
        await readBounded(
          tx
            .select({
              name: sql<string>`n.nspname || '.' || c.relname`,
              bytes,
              entries: sql<number>`c.reltuples::float8`,
            })
            .from(
              sql`pg_catalog.pg_class AS c
                JOIN pg_catalog.pg_index AS i ON i.indexrelid = c.oid AND i.indisvalid
                JOIN pg_catalog.pg_am AS am ON am.oid = c.relam AND am.amname = 'btree'
                JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace`,
            )
            .where(
              sql`c.relkind = 'i' AND c.relpersistence <> 't' AND c.reltuples >= 0
                AND n.nspname NOT IN ('pg_catalog', 'pg_toast')
                AND ${bytes} > ${limits.minBytes}`,
            )
            .orderBy(desc(bytes))
            .$dynamic(),
          MAX_LARGE_INDEXES,
        ),
    );
    if (large.type === "overflow") {
      return judgeDataInvariant(large.cap, [
        {
          target: "pg_class",
          reason: "large-indexes-overflow",
          observed: null,
          expected: `at most ${large.cap} indexes above ${limits.minBytes} bytes; raise the check's cap`,
        },
      ]);
    }
    return judgeDataInvariant(
      large.rows.length,
      large.rows.flatMap((index) =>
        index.bytes / Math.max(index.entries, 1) > limits.maxBytesPerEntry
          ? [
              {
                target: index.name,
                reason: "index-mostly-empty" as const,
                observed: index.bytes,
                expected: `at most ${limits.maxBytesPerEntry} bytes for each of its ${index.entries} entries; start the space-reclaim launcher (db:drain-pending-online --maintenance-unit=space-reclaim), or run REINDEX INDEX CONCURRENTLY where that launcher does not run and for an index it does not list or has already rebuilt`,
              },
            ]
          : [],
      ),
    );
  },
});
