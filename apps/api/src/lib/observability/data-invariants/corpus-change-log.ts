import { panic } from "better-result";
import { sql } from "drizzle-orm";

import {
  DATA_INVARIANT_ID,
  type DataInvariant,
  type DataInvariantReadDb,
  judgeDataInvariant,
} from "@/api/lib/observability/data-invariants/invariant";
import { emitCorpusChangeLogMetric } from "@/api/lib/observability/request-metrics";

/**
 * About 100 bytes per row with its key entry, so about 10M rows: ten times
 * the window the routes keep once they prune.
 */
export const CORPUS_CHANGE_LOG_MAX_BYTES = 1024 ** 3;

type CorpusChangeLogReading = {
  bytes: number;
  estimatedRows: number;
  appendedRows: number;
};

/**
 * Catalog reads only: the table's bytes with its index and toast, the
 * planner's row estimate (no count over the log), and the last sequence
 * value drawn (0 before the first row).
 */
const readCorpusChangeLog = async (
  db: DataInvariantReadDb,
): Promise<CorpusChangeLogReading> =>
  await db(async (tx) => {
    const [row] = await tx
      .select({
        bytes: sql<number>`pg_catalog.pg_total_relation_size(c.oid)::float8`,
        estimatedRows: sql<number>`greatest(c.reltuples, 0)::float8`,
        appendedRows: sql<number>`coalesce(pg_catalog.pg_sequence_last_value(pg_catalog.pg_get_serial_sequence('public.corpus_change_log', 'seq')::regclass), 0)::float8`,
      })
      .from(sql`pg_catalog.pg_class AS c`)
      .where(sql`c.oid = 'public.corpus_change_log'::regclass`);
    return row ?? panic("The corpus change log has no catalog row");
  });

/**
 * The corpus change log stays below its byte bound: routes prune it once
 * every live route proves a horizon, and a bulk load adds about one row per
 * decision before they can. Every check emits the log's bytes, estimated
 * rows and appended rows, so the append rate shows before the bound is near.
 */
export const corpusChangeLogSizeInvariant = ({
  db,
}: {
  db: DataInvariantReadDb;
}): DataInvariant<
  "log-oversized",
  typeof DATA_INVARIANT_ID.corpusChangeLogSize
> => ({
  id: DATA_INVARIANT_ID.corpusChangeLogSize,
  owner: "legal-search",
  severity: "warning",
  check: async () => {
    const reading = await readCorpusChangeLog(db);
    emitCorpusChangeLogMetric(reading);
    return judgeDataInvariant(
      1,
      reading.bytes > CORPUS_CHANGE_LOG_MAX_BYTES
        ? [
            {
              target: "corpus_change_log",
              reason: "log-oversized" as const,
              observed: reading.bytes,
              expected: `at most ${CORPUS_CHANGE_LOG_MAX_BYTES} bytes; check that every live route proves a horizon, and raise the bound before a bulk load`,
            },
          ]
        : [],
    );
  },
});
