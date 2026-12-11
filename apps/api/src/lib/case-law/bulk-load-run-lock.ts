import { panic } from "better-result";
import * as v from "valibot";

/**
 * The mark of a running bulk load: a session-level advisory lock a load
 * holds, shared, from its first read to its exit, so several loads may run
 * while anyone else can see that one does. `holdCaseLawBulkLoadRun` in
 * `lib/db/aggregate-lock.ts` takes it.
 *
 * The maintenance lane cannot say this: a load enters it once per chunk and
 * leaves it between chunks. The load's ledger cannot say it either: its rows
 * are visible to the ingestion role only. `pg_locks` is visible to every role,
 * and Postgres drops the lock when the load's session ends, however it ends.
 */
export const CASE_LAW_BULK_LOAD_RUN = {
  domain: "case_law",
  lane: "bulk_load",
} as const;

const KEY = [CASE_LAW_BULK_LOAD_RUN.domain, CASE_LAW_BULK_LOAD_RUN.lane];

// The `(int, int)` advisory form stores its halves in classid and objid, with
// objsubid 2. Catalog reads only.
const HOLDER_PREDICATE = `l.locktype = 'advisory'
     AND l.granted
     AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
     AND l.classid = hashtext($1)::oid
     AND l.objid = hashtext($2)::oid
     AND l.objsubid = 2`;

/** Whether any session marks a running load. */
export const CASE_LAW_BULK_LOAD_RUNNING = {
  sql: `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_locks l WHERE ${HOLDER_PREDICATE}) AS running`,
  params: KEY,
} as const;

const HELD_HERE_SQL = `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_locks l
    WHERE l.pid = pg_backend_pid() AND ${HOLDER_PREDICATE}) AS held`;

/**
 * Stops a load whose mark is gone before it writes again. The mark's session
 * may have ended (a network fault, a terminated backend) while the load's
 * other connections live on; from then on nothing shows a load running.
 */
export const assertCaseLawBulkLoadRunHeld = async (connection: {
  query: (query: string, params?: readonly string[]) => Promise<unknown[]>;
}) => {
  const row = (await connection.query(HELD_HERE_SQL, KEY)).at(0);
  if (v.parse(v.object({ held: v.boolean() }), row).held) {
    return;
  }
  panic(
    "The bulk load lost its run mark; nothing shows it running. Stop it, then run the part again: it resumes from its ledger.",
  );
};
