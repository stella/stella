import { Result, UnhandledException } from "better-result";
import type { InferErr, InferOk } from "better-result";
import { DrizzleQueryError, TransactionRollbackError } from "drizzle-orm";

import type {
  SafeDb,
  SafeDbError,
  SafeDbOrTx,
  SafeDbRetryConfig,
  ScopedDb,
} from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { withAggregateSavepoint } from "@/api/lib/db/aggregate-lock";
import { abortTransaction, boxRefusal } from "@/api/lib/db/transaction-abort";
import type { RefusalBox } from "@/api/lib/db/transaction-abort";
import {
  DatabaseError,
  DatabaseRlsError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import {
  getPgDriverErrorCode,
  getPgErrorCode,
  PG_ERROR,
} from "@/api/lib/pg-error";

export { abortTransaction };
export type { SafeDb, SafeDbError, SafeDbOrTx, SafeDbRetryConfig, ScopedDb };

export const defaultDatabaseRetry: SafeDbRetryConfig = {
  retry: {
    times: 3,
    delayMs: 100,
    backoff: "exponential",
    shouldRetry: (error) =>
      DatabaseError.is(error) &&
      (error.code === PG_ERROR.SERIALIZATION_FAILURE ||
        error.code === PG_ERROR.DEADLOCK_DETECTED),
  },
};

export const toSafeDbError = (cause: unknown): SafeDbError => {
  const code = getPgErrorCode(cause);
  const driverCode = getPgDriverErrorCode(cause);

  if (code === PG_ERROR.INSUFFICIENT_PRIVILEGE) {
    return new DatabaseRlsError({
      code,
      message: "Database row-level security rejected the request",
      cause,
    });
  }

  // A SQLSTATE is proof the database rejected the work, whether or not the
  // driver error reached here inside a `DrizzleQueryError`: only failures
  // raised during prepared-query execution are wrapped, while the transaction
  // lifecycle rejects with the bare driver error. Classifying on the wrapper
  // alone files a `COMMIT`-time serialization failure or deadlock as an
  // unhandled exception, which then never matches the retry predicate in
  // `safe-db.ts` that exists for exactly those codes. The wrapper still
  // classifies a query failure that carries no SQLSTATE.
  if (
    code !== undefined ||
    driverCode !== undefined ||
    cause instanceof DrizzleQueryError
  ) {
    return new DatabaseError({
      message: "Database query failed",
      cause,
      code,
    });
  }

  return new UnhandledException({ cause });
};

/** The same scoped handle, failing with a `Result` instead of a throw. */
export const safeDbFromScoped =
  (scopedDb: ScopedDb): SafeDb =>
  async <T>(run: (tx: Transaction) => Promise<T>) =>
    await Result.tryPromise({
      try: async () => await scopedDb(run),
      catch: toSafeDbError,
    });

/**
 * Recover the failure a transaction callback threw to abort itself.
 *
 * Returning a failure value from a transaction callback commits everything the
 * callback has already written, so a business failure found mid-transaction
 * has to throw instead. The scoped factories wrap anything the callback throws
 * that is not a driver error in `UnhandledException`, so the thrown
 * `HandlerError` travels as its cause and this returns it unchanged; a genuine
 * database failure passes through as the error it already was.
 */
export const transactionAbortError = (
  error: SafeDbError,
): HandlerError | SafeDbError =>
  HandlerError.is(error.cause) ? error.cause : error;

/**
 * Run a transaction whose callback aborts by throwing.
 *
 * Same contract as calling the handle directly, except a `HandlerError` thrown
 * to abort arrives as the failure instead of the `UnhandledException` the
 * scoped factory wrapped it in, so `yield* Result.await(...)` answers with the
 * handler's own status and message rather than a 500.
 */
export const abortableTx = async <T>(
  safeDb: SafeDb,
  fn: (tx: Transaction) => Promise<T>,
  retry?: SafeDbRetryConfig,
): Promise<Result<T, HandlerError | SafeDbError>> =>
  (await safeDb(fn, retry)).mapError(transactionAbortError);

export const withScopedTx = async <T>(
  handle: SafeDbOrTx,
  fn: (tx: Transaction) => Promise<T>,
): Promise<Result<T, SafeDbError>> =>
  handle.tx ? Result.ok(await fn(handle.tx)) : await handle.safeDb(fn);

/**
 * Roll back a savepoint when a typed refusal follows database writes. The
 * refusal comes back as the result's error, whatever its type.
 *
 * The signature reads the callback's whole Result (`InferOk`/`InferErr`), so
 * refusals of different statuses or classes in one callback join into a
 * union instead of the first one fixing the error type.
 */
export function withResultSavepoint<R extends Result<unknown, unknown>>(
  tx: Transaction,
  run: (savepoint: Transaction) => Promise<R>,
): Promise<Result<InferOk<R>, InferErr<R> | SafeDbError>>;
export async function withResultSavepoint(
  tx: Transaction,
  run: (savepoint: Transaction) => Promise<Result<unknown, unknown>>,
): Promise<Result<unknown, unknown>> {
  let box: RefusalBox | undefined;
  const result = await Result.tryPromise(
    async () =>
      await withAggregateSavepoint(tx, async (savepoint) => {
        const outcome = await run(savepoint);
        if (outcome.isErr()) {
          box = boxRefusal(outcome.error);
          return savepoint.rollback();
        }
        return outcome.value;
      }),
  );
  if (
    result.isErr() &&
    result.error.cause instanceof TransactionRollbackError &&
    box !== undefined
  ) {
    return Result.err(box.refusal);
  }
  return result;
}

/**
 * Abort the database transaction when its callback returns a typed failure,
 * which comes back as the result's error, whatever its type. A `HandlerError`
 * thrown deeper in the callback to abort arrives as itself (`abortableTx`).
 * The signature reads the callback's whole Result, as `withResultSavepoint`.
 */
export function resultTx<R extends Result<unknown, unknown>>(
  safeDb: SafeDb,
  run: (tx: Transaction) => Promise<R>,
  retry?: SafeDbRetryConfig,
): Promise<Result<InferOk<R>, InferErr<R> | HandlerError | SafeDbError>>;
export async function resultTx(
  safeDb: SafeDb,
  run: (tx: Transaction) => Promise<Result<unknown, unknown>>,
  retry?: SafeDbRetryConfig,
): Promise<Result<unknown, unknown>> {
  let box: RefusalBox | undefined;
  const result = await abortableTx(
    safeDb,
    async (tx) => {
      // A retried callback answers afresh.
      box = undefined;
      const outcome = await run(tx);
      if (outcome.isErr()) {
        box = boxRefusal(outcome.error);
        abortTransaction(box);
      }
      return outcome.value;
    },
    retry,
  );
  // The scoped factory wraps the thrown box as the failure's cause.
  return result.mapError((error) =>
    box !== undefined && error.cause === box ? box.refusal : error,
  );
}

/**
 * `resultTx` on a handle that may already hold the caller's transaction, as
 * `withScopedTx`. There the callback's Result comes back as it is and nothing
 * is thrown: the transaction's owner decides what a refusal rolls back.
 */
export function withScopedResultTx<R extends Result<unknown, unknown>>(
  handle: SafeDbOrTx,
  run: (tx: Transaction) => Promise<R>,
): Promise<Result<InferOk<R>, InferErr<R> | HandlerError | SafeDbError>>;
export async function withScopedResultTx(
  handle: SafeDbOrTx,
  run: (tx: Transaction) => Promise<Result<unknown, unknown>>,
): Promise<Result<unknown, unknown>> {
  return handle.tx ? await run(handle.tx) : await resultTx(handle.safeDb, run);
}
