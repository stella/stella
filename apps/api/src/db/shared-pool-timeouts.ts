import { panic, Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  clampSharedPoolTimeout,
  parsePostgresTimeoutMs,
  resolveSharedPoolTimeoutPolicy,
} from "@/api/db/shared-pool-timeout-policy";
import { envDbTimeouts } from "@/api/env-db-timeouts";
import { SITEMAP_SHARD_READ_DEADLINE_MS } from "@/api/lib/case-law/sitemap-shard-budget";
import { executedRows } from "@/api/lib/db/executed-rows";

/**
 * Request budgets only; background and authenticated reads retain their
 * policy. A sitemap read ends well before the web server stops waiting for
 * it, so it never outlives the request that asked for it.
 */
export const PUBLIC_READ_STATEMENT_TIMEOUT_MS = {
  browse: 30_000,
  search: 30_000,
  aggregate: 30_000,
  sitemap: SITEMAP_SHARD_READ_DEADLINE_MS,
} as const;

export const sharedPoolTimeoutPolicy = resolveSharedPoolTimeoutPolicy({
  idleTimeoutSeconds: envDbTimeouts.DATABASE_POOL_IDLE_TIMEOUT_S,
  requestedStatementTimeoutMs: envDbTimeouts.DATABASE_STATEMENT_TIMEOUT_MS,
});

type TimeoutTransaction = { execute: (query: SQL) => Promise<unknown> };

const effectiveTimeout = (requestedMs: number): number =>
  clampSharedPoolTimeout(requestedMs, sharedPoolTimeoutPolicy);

type SharedQueryTimeouts = {
  statementTimeoutMs: number;
  lockTimeoutMs?: number;
};

export const setSharedQueryTimeouts = async (
  query: (
    statement: string,
    parameters?: readonly (string | number | null)[],
  ) => Promise<unknown>,
  { statementTimeoutMs, lockTimeoutMs }: SharedQueryTimeouts,
): Promise<void> => {
  const statementTimeout = `${effectiveTimeout(statementTimeoutMs)}ms`;
  if (lockTimeoutMs === undefined) {
    await query("SELECT set_config('statement_timeout', $1, true)", [
      statementTimeout,
    ]);
    return;
  }
  await query(
    "SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $2, true)",
    [statementTimeout, `${effectiveTimeout(lockTimeoutMs)}ms`],
  );
};

export const setSharedStatementTimeout = async (
  tx: TimeoutTransaction,
  requestedMs: number,
): Promise<void> => {
  await tx.execute(
    sql`SELECT set_config('statement_timeout', ${`${effectiveTimeout(requestedMs)}ms`}, true)`,
  );
};

/** Compose with other transaction-local settings. A captured value can be
 * disabled or exceed today's pool cap and must be restored verbatim. */
export const sharedLockTimeoutSql = (
  setting: { requestedMs: number } | { restore: string },
) => {
  const value =
    "restore" in setting
      ? setting.restore
      : `${effectiveTimeout(setting.requestedMs)}ms`;
  return sql`set_config('lock_timeout', ${value}, true)`;
};

export const setSharedLockTimeout = async (
  tx: TimeoutTransaction,
  requestedMs: number,
): Promise<void> => {
  await tx.execute(sql`SELECT ${sharedLockTimeoutSql({ requestedMs })}`);
};

/**
 * Local `lock_timeout` expression for a single statement on a shared-pool
 * session, clamped to the shared pool policy. Appends the parameter value to
 * `values`.
 */
export const sharedLocalLockTimeoutExpression = (
  requestedMs: number,
  values: string[],
): string => {
  values.push(`${String(effectiveTimeout(requestedMs))}ms`);
  return `set_config('lock_timeout', $${String(values.length)}::text, true)`;
};

/** Bound the lifetime of a transaction that owns a work-unit fence. */
export const setSharedTransactionLifetime = async (
  tx: TimeoutTransaction,
  requestedMs: number,
): Promise<void> => {
  await tx.execute(
    sql`SELECT set_config('transaction_timeout', ${`${effectiveTimeout(requestedMs)}ms`}, true)`,
  );
};

export const setSharedTransactionTimeouts = async (
  tx: TimeoutTransaction,
  { statementTimeoutMs, lockTimeoutMs }: SharedQueryTimeouts,
): Promise<void> => {
  const lock =
    lockTimeoutMs === undefined
      ? sql``
      : sql`, set_config('lock_timeout', ${`${effectiveTimeout(lockTimeoutMs)}ms`}, true)`;
  await tx.execute(sql`SELECT
    set_config('statement_timeout', ${`${effectiveTimeout(statementTimeoutMs)}ms`}, true)
    ${lock}`);
};

type TransactionTimeouts = Required<SharedQueryTimeouts>;

/** The settings a `current_setting` read of both timeouts returned. */
const capturedTransactionTimeouts = (
  captured: unknown,
): TransactionTimeouts => {
  const row = executedRows(captured).at(0);
  if (
    typeof row !== "object" ||
    row === null ||
    !("statement_timeout" in row) ||
    !("lock_timeout" in row) ||
    typeof row.statement_timeout !== "string" ||
    typeof row.lock_timeout !== "string"
  ) {
    panic("PostgreSQL did not return transaction timeouts");
  }
  return {
    statementTimeoutMs: parsePostgresTimeoutMs(row.statement_timeout),
    lockTimeoutMs: parsePostgresTimeoutMs(row.lock_timeout),
  };
};

/** Run `fn`, then put back the captured settings in one statement. */
const restoringTransactionTimeouts = async <T>(
  tx: TimeoutTransaction,
  previous: TransactionTimeouts,
  fn: () => Promise<T>,
): Promise<T> => {
  const outcome = await Result.tryPromise({
    try: async () => await fn(),
    catch: (cause) => cause,
  });
  // Restore only the captured settings, including disabled timeouts. A failed
  // savepoint cleanup may leave the transaction aborted; preserve its error.
  const restoration = await Result.tryPromise({
    try: async () =>
      await tx.execute(sql`SELECT
    set_config('statement_timeout', ${`${previous.statementTimeoutMs}ms`}, true),
    set_config('lock_timeout', ${`${previous.lockTimeoutMs}ms`}, true)`),
    catch: (cause) => cause,
  });
  if (outcome.isErr()) {
    throw outcome.error;
  }
  if (restoration.isErr()) {
    throw restoration.error;
  }
  return outcome.value;
};

/** Restore the captured settings after the caller has settled its savepoint. */
export const withSharedTransactionTimeoutRestoration = async <T>(
  tx: TimeoutTransaction,
  fn: (previous: TransactionTimeouts) => Promise<T>,
): Promise<T> => {
  const previous = capturedTransactionTimeouts(
    await tx.execute(sql`SELECT
      current_setting('statement_timeout') AS statement_timeout,
      current_setting('lock_timeout') AS lock_timeout`),
  );
  return await restoringTransactionTimeouts(
    tx,
    previous,
    async () => await fn(previous),
  );
};

/**
 * Run `fn` under a statement deadline of `requestedMs`, or the
 * transaction's own when that is tighter, then restore the transaction's
 * settings. Capturing them and tightening the deadline is one statement and
 * restoring them is another, so `fn`'s statements carry two around them.
 * Both are transaction-local, as `set_config(..., true)` is.
 */
export const withTightenedSharedStatementTimeout = async <T>(
  tx: TimeoutTransaction,
  requestedMs: number,
  fn: () => Promise<T>,
): Promise<T> => {
  const deadlineMs = effectiveTimeout(requestedMs);
  // The capture is materialized, so it reads the settings before the same
  // row's `set_config` changes them; `pg_settings` gives the deadline in ms.
  const previous = capturedTransactionTimeouts(
    await tx.execute(sql`
      WITH captured AS MATERIALIZED (
        SELECT current_setting('statement_timeout') AS statement_timeout,
               current_setting('lock_timeout') AS lock_timeout,
               (SELECT setting::bigint FROM pg_settings
                 WHERE name = 'statement_timeout') AS statement_timeout_ms
      )
      SELECT captured.statement_timeout,
             captured.lock_timeout,
             set_config(
               'statement_timeout',
               (CASE
                  WHEN captured.statement_timeout_ms > 0
                   AND captured.statement_timeout_ms < ${deadlineMs}::bigint
                  THEN captured.statement_timeout_ms
                  ELSE ${deadlineMs}::bigint
                END)::text || 'ms',
               true
             ) AS tightened
        FROM captured`),
  );
  return await restoringTransactionTimeouts(tx, previous, fn);
};

type SharedReadGuards = {
  /**
   * The role the transaction runs as from this statement: transaction-local,
   * as `SET LOCAL ROLE`. A role that does not exist or that the login is not
   * a member of fails the statement, so nothing runs under the login instead.
   */
  role?: string;
  statementTimeoutMs: number;
  lockTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
  /**
   * A deadline for the whole transaction, counted from this statement.
   * `statement_timeout` restarts with every statement, so only this bounds
   * a run of statements: past it the server ends the session, whatever the
   * transaction is doing.
   */
  transactionTimeoutMs?: number;
};

/** Install the public read guards together so setup costs one round trip. */
export const setSharedReadTransactionGuards = async (
  tx: TimeoutTransaction,
  {
    role,
    statementTimeoutMs,
    lockTimeoutMs,
    idleInTransactionTimeoutMs,
    transactionTimeoutMs,
  }: SharedReadGuards,
): Promise<void> => {
  const asRole =
    role === undefined ? sql`` : sql`set_config('role', ${role}, true),`;
  const transaction =
    transactionTimeoutMs === undefined
      ? sql``
      : sql`, set_config('transaction_timeout', ${`${effectiveTimeout(transactionTimeoutMs)}ms`}, true)`;
  const lock =
    lockTimeoutMs === undefined
      ? sql``
      : sql`, set_config('lock_timeout', ${`${effectiveTimeout(lockTimeoutMs)}ms`}, true)`;
  const idle =
    idleInTransactionTimeoutMs === undefined
      ? sql``
      : sql`, set_config('idle_in_transaction_session_timeout', ${`${effectiveTimeout(idleInTransactionTimeoutMs)}ms`}, true)`;
  await tx.execute(sql`
    SELECT
      ${asRole}
      set_config('transaction_read_only', 'on', true),
      set_config('statement_timeout', ${`${effectiveTimeout(statementTimeoutMs)}ms`}, true)
      ${lock}
      ${idle}
      ${transaction}
  `);
};

const readCurrentStatementTimeoutMs = async (
  tx: TimeoutTransaction,
): Promise<number> => {
  const row = executedRows(
    await tx.execute(
      sql`SELECT current_setting('statement_timeout') AS statement_timeout`,
    ),
  ).at(0);
  const value =
    typeof row === "object" && row !== null && "statement_timeout" in row
      ? row.statement_timeout
      : undefined;
  if (typeof value !== "string") {
    panic("PostgreSQL did not return statement_timeout");
  }
  return parsePostgresTimeoutMs(value);
};

export const withSharedStatementTimeout = async <T>(
  tx: TimeoutTransaction,
  requestedMs: number,
  fn: () => Promise<T>,
): Promise<T> => {
  const previousMs = await readCurrentStatementTimeoutMs(tx);
  const nestedMs =
    previousMs > 0 ? Math.min(requestedMs, previousMs) : requestedMs;
  await setSharedStatementTimeout(tx, nestedMs);
  const outcome = await fn()
    .then((value) => ({ status: "fulfilled", value }) as const)
    .catch((error: unknown) => ({ status: "rejected", error }) as const);
  // A server cancellation aborts the transaction, so restoration may fail;
  // keep the original query error while its transaction rolls back.
  const restoration = await (async () => {
    if (previousMs === 0 && sharedPoolTimeoutPolicy.idleTimeoutMs === 0) {
      await tx.execute(sql`SELECT set_config('statement_timeout', '0', true)`);
    } else {
      await setSharedStatementTimeout(
        tx,
        previousMs ||
          (sharedPoolTimeoutPolicy.effectiveStatementTimeoutMs ?? requestedMs),
      );
    }
  })()
    .then(() => ({ status: "fulfilled" }) as const)
    .catch((error: unknown) => ({ status: "rejected", error }) as const);
  if (outcome.status === "rejected") {
    throw outcome.error;
  }
  if (restoration.status === "rejected") {
    throw restoration.error;
  }
  return outcome.value;
};
