import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

const RETRY_INTERVAL_MS = 250;
const DEFAULT_TIMEOUT_MS = 30_000;

/** The server test database or a PGlite one: the helper only executes SQL. */
type VisibilityDb = { execute: (query: SQL) => PromiseLike<unknown> };

type VisibilityOptions = {
  readonly db: VisibilityDb;
  /** Resolved through the session's search_path. */
  readonly table: string;
  readonly timeoutMs?: number;
};

type PageCounts = { readonly pages: number; readonly allVisible: number };

const readPageCounts = async (
  db: VisibilityDb,
  table: string,
): Promise<PageCounts> => {
  const row = executedRows(
    await db.execute(sql`SELECT relpages, relallvisible
      FROM pg_class WHERE oid = ${table}::regclass`),
  ).at(0);
  if (
    !isRecord(row) ||
    typeof row["relpages"] !== "number" ||
    typeof row["relallvisible"] !== "number"
  ) {
    return panic(`Missing page counts for ${table}`);
  }
  return { pages: row["relpages"], allVisible: row["relallvisible"] };
};

/**
 * A VACUUM that can leave every page all-visible. By default VACUUM skips the
 * indexes while fewer than 2 % of a table's pages hold dead rows; their
 * pointers then stay, and however often it runs, those pages are never marked.
 */
export const vacuumWithIndexCleanup = (
  table: string,
  { analyze }: { analyze: boolean },
): SQL =>
  sql`VACUUM (INDEX_CLEANUP ON${analyze ? sql`, ANALYZE` : sql``}) ${sql.identifier(table)}`;

/**
 * Vacuums `table` until every page is all-visible, the precondition for an
 * index-only scan to report zero heap fetches.
 *
 * VACUUM marks a page all-visible only once no open snapshot in the database
 * can still see its rows as in progress, so a concurrent suite's transaction
 * defers the mark. This retries until those snapshots end and fails with the
 * page counts when they outlast `timeoutMs`, rather than letting a plan
 * assertion fail on visibility state.
 */
export const vacuumUntilAllVisible = async ({
  db,
  table,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: VisibilityOptions): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  // VACUUM marks a page only once the commit of its rows is flushed, which a
  // server with synchronous_commit off leaves to its WAL writer.
  await db.execute(
    sql`SELECT pg_logical_emit_message(false, 'flush', '', true)`,
  );
  for (;;) {
    await db.execute(vacuumWithIndexCleanup(table, { analyze: true }));
    const counts = await readPageCounts(db, table);
    if (counts.allVisible === counts.pages) {
      return;
    }
    if (performance.now() >= deadline) {
      return panic(
        `Visibility precondition: ${table} has ${counts.allVisible} of ${counts.pages} pages all-visible after ${timeoutMs} ms; an open or prepared transaction in this database, or a replication slot, may hold back VACUUM`,
      );
    }
    await Bun.sleep(RETRY_INTERVAL_MS);
  }
};
