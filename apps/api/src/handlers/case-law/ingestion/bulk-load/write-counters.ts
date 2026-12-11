import { panic } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { executedRows } from "@/api/lib/db/executed-rows";

/**
 * The database's write counters at one moment: the WAL position, and the
 * tuples inserted and updated in every user table since the statistics were
 * last reset, kept as the database prints them. A reading and a later delta
 * bracket a chunk: the delta, taken by the database against the reading, is
 * what it wrote while the chunk ran, the chunk's own writes and any other
 * writer's. The absolute values never become JavaScript numbers, so a
 * long-lived database's WAL position stays exact; only the small deltas do.
 * Tuple counters are flushed by each backend at its transaction's end, at
 * most about once a second, so a chunk's tuples can land in the next
 * chunk's delta. The run's tuple totals and their committed/refused split
 * estimate writes seen in the sampled intervals; flushes outside them may
 * be missed.
 */
type WriteCounters = {
  walLsn: string;
  tuplesInserted: string;
  tuplesUpdated: string;
};

const READING_ROW = v.object({
  walLsn: v.pipe(v.string(), v.regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/u)),
  inserted: v.pipe(v.string(), v.regex(/^[0-9]+$/u)),
  updated: v.pipe(v.string(), v.regex(/^[0-9]+$/u)),
});

export const readWriteCounters = async (
  read: ScopedDb,
): Promise<WriteCounters> => {
  const rows = await read(
    async (tx) =>
      await tx.execute(sql`
        SELECT pg_current_wal_lsn()::text AS "walLsn",
               COALESCE(sum(n_tup_ins), 0)::text AS inserted,
               COALESCE(sum(n_tup_upd), 0)::text AS updated
          FROM pg_stat_user_tables
      `),
  );
  const row = v.parse(READING_ROW, executedRows(rows).at(0));
  return {
    walLsn: row.walLsn,
    tuplesInserted: row.inserted,
    tuplesUpdated: row.updated,
  };
};

/** What the database wrote between two readings. */
export type WriteDelta = {
  walBytes: number;
  tuplesInserted: number;
  tuplesUpdated: number;
};

const DELTA = v.pipe(v.number(), v.safeInteger(), v.minValue(0));

const DELTA_ROW = v.object({
  walBytes: DELTA,
  inserted: DELTA,
  updated: DELTA,
});

/** What the database wrote since `before`, worked out by the database. */
export const readWriteDelta = async (
  read: ScopedDb,
  before: WriteCounters,
): Promise<WriteDelta> => {
  // Counters fall only when statistics are reset; a reset reads as nothing.
  const rows = await read(
    async (tx) =>
      await tx.execute(sql`
        SELECT GREATEST(0, pg_wal_lsn_diff(pg_current_wal_lsn(), ${before.walLsn}::pg_lsn))::float8 AS "walBytes",
               GREATEST(0, COALESCE(sum(n_tup_ins), 0) - ${before.tuplesInserted}::numeric)::float8 AS inserted,
               GREATEST(0, COALESCE(sum(n_tup_upd), 0) - ${before.tuplesUpdated}::numeric)::float8 AS updated
          FROM pg_stat_user_tables
      `),
  );
  const row = v.parse(DELTA_ROW, executedRows(rows).at(0));
  return {
    walBytes: row.walBytes,
    tuplesInserted: row.inserted,
    tuplesUpdated: row.updated,
  };
};

/** The nearest-rank percentile of some durations, or null for none. */
export const percentile = (
  values: readonly number[],
  fraction: number,
): number | null => {
  if (values.length === 0) {
    return null;
  }
  const sorted = values.toSorted((left, right) => left - right);
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[rank - 1] ?? panic("A rank inside the values has a value");
};
