/**
 * Which sessions wait on a lock a test holds.
 *
 * The Postgres suites share one server: other suites run at the same time,
 * each in a database of its own, and `pg_locks` lists every session on the
 * server. A wait read as "some lock is not granted" is therefore satisfied by
 * any other session's wait, before the session the test started has reached
 * the lock at all. The question a test asks is narrower: is a session waiting
 * on a lock that this test's holder holds? `pg_blocking_pids` answers it, and
 * this module is the one place that query lives. The
 * `test-timing/no-unpinned-lock-wait` lint rule rejects a test's read of
 * ungranted locks that names no session.
 */
import { panic } from "better-result";

import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

/** The `pg_locks.locktype` values a test's holder can make a session wait on. */
export type HeldLockType = "advisory" | "relation" | "transactionid" | "tuple";

/**
 * Runs SQL text on the holder's own session and returns what the driver
 * returns: a Bun client's `unsafe`, a Drizzle transaction's `execute` of
 * `sql.raw`, or a raw connection's `query`, as long as it is the session that
 * holds the lock.
 */
export type HolderQuery = (text: string) => Promise<unknown>;

// The lock types come from a closed union, so they are spelled inline and the
// query needs no parameters: every driver shape runs it as plain text.
const lockTypeFilter = (locktypes: readonly HeldLockType[]): string =>
  locktypes.length === 0
    ? ""
    : `AND waiting.locktype IN (${locktypes.map((type) => `'${type}'`).join(", ")})`;

const heldLockWaitersSql = (locktypes: readonly HeldLockType[]): string =>
  `SELECT count(DISTINCT waiting.pid)::integer AS waiters
  FROM pg_catalog.pg_locks AS waiting
  WHERE NOT waiting.granted ${lockTypeFilter(locktypes)}
    AND pg_catalog.pg_backend_pid() = ANY (pg_catalog.pg_blocking_pids(waiting.pid))`;

/**
 * Counts the sessions waiting on a lock the holder holds, read on the
 * holder's own session. Another session's wait elsewhere on the server is
 * never counted: a session is counted only when Postgres names the holder
 * among the sessions blocking it. `locktypes` narrows the waits counted to
 * the lock the test means (an advisory gate, a row's transaction lock); left
 * empty, every lock the holder holds counts.
 */
export const countHeldLockWaiters = async (
  onHolder: HolderQuery,
  { locktypes = [] }: { readonly locktypes?: readonly HeldLockType[] } = {},
): Promise<number> => {
  const row = executedRows(await onHolder(heldLockWaitersSql(locktypes))).at(0);
  const waiters = isRecord(row) ? row["waiters"] : undefined;
  return typeof waiters === "number"
    ? waiters
    : panic(`pg_locks returned a malformed waiter count: ${String(waiters)}`);
};
