import { sql } from "drizzle-orm";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";

import type { TransactionOf } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { withQueryPerfRollback } from "./rollback";

/**
 * Rows a statement touched in one relation, read from PostgreSQL's
 * per-transaction counters. Every executor node that reads a relation counts
 * there, wherever it runs: a statement inside a plpgsql function counts the
 * same as one sent by the client, which a plan read from the outside (a
 * Function Scan) cannot show.
 */
export type RelationWork =
  | {
      kind: "table";
      relation: string;
      /** Live tuples returned by sequential scans (`seq_tup_read`). */
      seqTupRead: number;
      /** Live tuples fetched through an index or a bitmap (`idx_tup_fetch`). */
      idxTupFetch: number;
      inserted: number;
      updated: number;
      deleted: number;
      touched: number;
    }
  | {
      kind: "index";
      relation: string;
      /**
       * Index entries returned by scans of this index, dead ones included. An
       * index-only scan reads the heap for none of them, so this is the only
       * counter that sees its work.
       */
      entriesRead: number;
      touched: number;
    };

export type WorkMeasurement<T> = {
  value: T;
  /** Relations the run touched, most touched first. */
  relations: RelationWork[];
  /** Every table counter and every index entry read, summed. */
  touched: number;
};

const count = v.pipe(v.number(), v.integer(), v.minValue(0));

const TableCounters = v.object({
  oid: v.string(),
  relation: v.string(),
  seqTupRead: count,
  idxTupFetch: count,
  inserted: count,
  updated: count,
  deleted: count,
});

const IndexCounters = v.object({
  oid: v.string(),
  relation: v.string(),
  entriesRead: count,
});

type Snapshot = {
  tables: Map<string, v.InferOutput<typeof TableCounters>>;
  indexes: Map<string, v.InferOutput<typeof IndexCounters>>;
};

/**
 * The transaction's counters for every user relation that has any. The
 * catalogs read here are system relations, so taking a snapshot moves no
 * counter it reports. Counters are cumulative within the transaction (and
 * may carry counts not yet flushed from earlier ones), so only the difference
 * of two snapshots is a measurement.
 */
const snapshot = async (
  tx: Pick<TransactionOf<GatedTestDb>, "execute">,
): Promise<Snapshot> => {
  const tables = v.parse(
    v.array(TableCounters),
    executedRows(
      await tx.execute(sql`SELECT counters.relid::text AS oid,
          quote_ident(counters.schemaname) || '.' || quote_ident(counters.relname) AS relation,
          counters.seq_tup_read::float8 AS "seqTupRead",
          coalesce(counters.idx_tup_fetch, 0)::float8 AS "idxTupFetch",
          counters.n_tup_ins::float8 AS inserted,
          counters.n_tup_upd::float8 AS updated,
          counters.n_tup_del::float8 AS deleted
        FROM pg_catalog.pg_stat_xact_user_tables counters
        WHERE counters.seq_tup_read + coalesce(counters.idx_tup_fetch, 0)
          + counters.n_tup_ins + counters.n_tup_upd + counters.n_tup_del > 0`),
    ),
  );
  // No per-transaction view lists indexes; the function the per-index view
  // reads `idx_tup_read` from has a per-transaction twin.
  const indexes = v.parse(
    v.array(IndexCounters),
    executedRows(
      await tx.execute(sql`SELECT entry.oid, entry.relation, entry.read AS "entriesRead"
        FROM (
          SELECT index_class.oid::text AS oid,
            quote_ident(namespace.nspname) || '.' || quote_ident(index_class.relname) AS relation,
            pg_catalog.pg_stat_get_xact_tuples_returned(index_class.oid)::float8 AS read
          FROM pg_catalog.pg_class index_class
          JOIN pg_catalog.pg_namespace namespace ON namespace.oid = index_class.relnamespace
          WHERE index_class.relkind IN ('i', 'I')
            AND namespace.nspname NOT IN ('pg_catalog', 'information_schema')
            AND namespace.nspname !~ '^pg_toast'
        ) entry
        WHERE entry.read > 0`),
    ),
  );
  return {
    tables: new Map(tables.map((row) => [row.oid, row])),
    indexes: new Map(indexes.map((row) => [row.oid, row])),
  };
};

const tableWork = (
  before: Snapshot["tables"],
  after: Snapshot["tables"],
): RelationWork[] =>
  [...after.values()].flatMap(
    ({
      oid,
      relation,
      seqTupRead,
      idxTupFetch,
      inserted,
      updated,
      deleted,
    }) => {
      const earlier = before.get(oid);
      const delta = {
        seqTupRead: seqTupRead - (earlier?.seqTupRead ?? 0),
        idxTupFetch: idxTupFetch - (earlier?.idxTupFetch ?? 0),
        inserted: inserted - (earlier?.inserted ?? 0),
        updated: updated - (earlier?.updated ?? 0),
        deleted: deleted - (earlier?.deleted ?? 0),
      };
      const touched =
        delta.seqTupRead +
        delta.idxTupFetch +
        delta.inserted +
        delta.updated +
        delta.deleted;
      return touched > 0
        ? [{ kind: "table" as const, relation, ...delta, touched }]
        : [];
    },
  );

const indexWork = (
  before: Snapshot["indexes"],
  after: Snapshot["indexes"],
): RelationWork[] =>
  [...after.values()].flatMap(({ oid, relation, entriesRead }) => {
    const read = entriesRead - (before.get(oid)?.entriesRead ?? 0);
    return read > 0
      ? [
          {
            kind: "index" as const,
            relation,
            entriesRead: read,
            touched: read,
          },
        ]
      : [];
  });

/**
 * Runs `run` in a transaction that is always rolled back and returns the rows
 * it touched per relation: tuples read by sequential scans, tuples fetched
 * through indexes, index entries read, and tuples inserted, updated and
 * deleted. The counts depend on the plan and the data alone, not on the
 * machine, its cache or its load, so a budget over them is deterministic
 * where elapsed time is not.
 */
export const measureWork = async <T>(
  database: Pick<GatedTestDb, "transaction">,
  run: (tx: TransactionOf<GatedTestDb>) => Promise<T>,
): Promise<WorkMeasurement<T>> =>
  await withQueryPerfRollback(database, async (tx) => {
    const before = await snapshot(tx);
    const value = await run(tx);
    const after = await snapshot(tx);
    const relations = [
      ...tableWork(before.tables, after.tables),
      ...indexWork(before.indexes, after.indexes),
    ].toSorted(
      (left, right) =>
        right.touched - left.touched ||
        compareCodeUnit(left.relation, right.relation),
    );
    return {
      value,
      relations,
      touched: relations.reduce((total, { touched }) => total + touched, 0),
    };
  });
