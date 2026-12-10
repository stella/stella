import { panic } from "better-result";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { executedRows } from "@/api/lib/db/executed-rows";

/**
 * The database's write counters at one moment: the WAL position, and the
 * tuples inserted and updated in every user table since the statistics were
 * last reset. Two readings bracket a chunk; their difference is what the
 * database wrote while it ran, the chunk's own writes and any other writer's.
 * Tuple counters are flushed by each backend at its transaction's end, at
 * most about once a second, so a chunk's tuples can land in the next
 * chunk's reading; the run's totals are exact.
 */
type WriteCounters = {
  walLsn: bigint;
  tuplesInserted: bigint;
  tuplesUpdated: bigint;
};

const COUNTERS_ROW = v.object({
  lsn: v.pipe(v.string(), v.regex(/^[0-9A-F]{1,8}\/[0-9A-F]{1,8}$/u)),
  inserted: v.pipe(v.string(), v.regex(/^[0-9]+$/u)),
  updated: v.pipe(v.string(), v.regex(/^[0-9]+$/u)),
});

/** A WAL position (`16/B374D848`) as its byte offset. */
const lsnBytes = (lsn: string): bigint => {
  const [high, low] = lsn.split("/");
  if (high === undefined || low === undefined) {
    return panic(`${lsn} is not a WAL position`);
  }
  return BigInt(`0x${high}`) * 2n ** 32n + BigInt(`0x${low}`);
};

export const readWriteCounters = async (
  read: ScopedDb,
): Promise<WriteCounters> => {
  const rows = await read(
    async (tx) =>
      await tx.execute(sql`
        SELECT pg_current_wal_lsn()::text AS lsn,
               COALESCE(sum(n_tup_ins), 0)::text AS inserted,
               COALESCE(sum(n_tup_upd), 0)::text AS updated
          FROM pg_stat_user_tables
      `),
  );
  const row = v.parse(COUNTERS_ROW, executedRows(rows).at(0));
  return {
    walLsn: lsnBytes(row.lsn),
    tuplesInserted: BigInt(row.inserted),
    tuplesUpdated: BigInt(row.updated),
  };
};

/** What the database wrote between two readings. */
export type WriteDelta = {
  walBytes: number;
  tuplesInserted: number;
  tuplesUpdated: number;
};

export const writeDelta = (
  before: WriteCounters,
  after: WriteCounters,
): WriteDelta => ({
  walBytes: Number(after.walLsn - before.walLsn),
  // Counters fall only when statistics are reset; a reset reads as nothing.
  tuplesInserted: Math.max(
    0,
    Number(after.tuplesInserted - before.tuplesInserted),
  ),
  tuplesUpdated: Math.max(
    0,
    Number(after.tuplesUpdated - before.tuplesUpdated),
  ),
});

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
