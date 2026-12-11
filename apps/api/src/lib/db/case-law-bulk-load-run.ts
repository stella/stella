import { panic } from "better-result";
import * as v from "valibot";

import type { OnlineMigrationConnection } from "@/api/db/online-migration-connection";

/**
 * The mark of a running bulk load and the fence index maintenance raises
 * against it: one advisory key. A load holds it shared for its whole run on a
 * session it keeps open, so several loads run side by side. A rebuild holds
 * it exclusive while it runs. Both take it without waiting, so a load never
 * starts beside a rebuild and a rebuild never starts beside a load.
 * `lib/db/aggregate-lock.ts` takes and releases it.
 *
 * The maintenance lane cannot say this: a load enters it once per chunk and
 * leaves it between chunks. The load's ledger cannot say it either: its rows
 * are visible to the ingestion role only. An advisory lock conflicts across
 * roles, and Postgres drops it when its session ends, however it ends.
 */
export const CASE_LAW_BULK_LOAD_RUN = {
  domain: "case_law",
  lane: "bulk_load",
} as const;

// The `(int, int)` advisory form stores its halves in classid and objid, with
// objsubid 2. A catalog read only.
const HELD_HERE_SQL = `SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_locks l
   WHERE l.pid = pg_backend_pid()
     AND l.locktype = 'advisory'
     AND l.mode = 'ShareLock'
     AND l.granted
     AND l.database = (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = current_database())
     AND l.classid = hashtext($1)::oid
     AND l.objid = hashtext($2)::oid
     AND l.objsubid = 2
) AS held`;

/**
 * Stops a load whose mark is gone before it writes again. The mark's session
 * may have ended (a network fault, a terminated backend) while the load's
 * other connections live on; from then on nothing fences a rebuild off.
 */
export const assertCaseLawBulkLoadRunHeld = async (
  connection: Pick<OnlineMigrationConnection, "query">,
) => {
  const row = (
    await connection.query(HELD_HERE_SQL, [
      CASE_LAW_BULK_LOAD_RUN.domain,
      CASE_LAW_BULK_LOAD_RUN.lane,
    ])
  ).at(0);
  if (v.parse(v.object({ held: v.boolean() }), row).held) {
    return;
  }
  panic(
    "The bulk load lost its run mark, so index maintenance could start beside it. Stop it, then run the part again: it resumes from its ledger.",
  );
};
