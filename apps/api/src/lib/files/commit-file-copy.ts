import { Result } from "better-result";
import type { InferErr, InferOk } from "better-result";

import { classifyFailure } from "@stll/errors";

import { defaultDatabaseRetry, resultTx } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  isPgRollbackProven,
  isTransientPgConnectionError,
} from "@/api/lib/pg-error";

type CommitFileCopyOptions<R extends Result<unknown, unknown>> = {
  safeDb: SafeDb;
  /**
   * Whether the rows this very `write` made are stored. Pass it inline: a
   * function with declared parameters is checked before `write` gives the type.
   */
  isStored: (tx: Transaction, written: InferOk<R>) => Promise<boolean>;
  deleteCopiedFiles: () => Promise<void>;
  /** Repeat a write the database rolled back over a conflict with another. */
  retryConflicts?: boolean;
};

const copyOutcomeUnknown = (cause: unknown) =>
  classifyFailure(
    new HandlerError({
      status: 500,
      code: "copy_outcome_unknown",
      message: "The copy may already be saved.",
      hint: "Look for the copy before you copy again.",
      cause,
    }),
    isTransientPgConnectionError(cause)
      ? "pg_connection_lifecycle"
      : "copy_outcome_unknown",
  );

/**
 * Commit the rows that own files copied beforehand, and settle those files.
 * `write` holds the files' cleanup intents and retires them
 * (`retirePublishedCopyIntentsInTransaction`), so a rollback leaves every file
 * with an owner.
 *
 * A failure rolled back for certain when the last `write` did not finish or the
 * database refused its commit: the files are orphans and go back at once. Any
 * other failure can be a commit whose answer was lost, so the rows are looked
 * up in a fresh transaction, and finding them is success. Not finding them
 * proves nothing, because the commit may still be under way: the files stay for
 * their cleanup intents, which a commit has retired and a rollback has not, and
 * the answer says that the copy may be saved.
 */
export function commitFileCopy<R extends Result<unknown, unknown>>(
  write: (tx: Transaction) => Promise<R>,
  options: CommitFileCopyOptions<R>,
): Promise<Result<InferOk<R>, InferErr<R> | HandlerError | SafeDbError>>;
export async function commitFileCopy(
  write: (tx: Transaction) => Promise<Result<unknown, unknown>>,
  {
    safeDb,
    isStored,
    deleteCopiedFiles,
    retryConflicts = false,
  }: CommitFileCopyOptions<Result<unknown, unknown>>,
): Promise<Result<unknown, unknown>> {
  let finished: { written: unknown } | undefined;
  const result = await resultTx(
    safeDb,
    async (tx) => {
      // Only a proven rollback is repeated, so an earlier attempt left nothing.
      finished = undefined;
      const written = await write(tx);
      if (written.isOk()) {
        finished = { written: written.value };
      }
      return written;
    },
    retryConflicts ? defaultDatabaseRetry : undefined,
  );
  if (result.isOk()) {
    return result;
  }
  if (finished === undefined || isPgRollbackProven(result.error)) {
    await deleteCopiedFiles();
    return result;
  }
  const { written } = finished;
  const stored = await safeDb(async (tx) => await isStored(tx, written));
  return stored.isOk() && stored.value
    ? Result.ok(written)
    : Result.err(copyOutcomeUnknown(result.error));
}
