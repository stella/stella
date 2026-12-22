import { Result } from "better-result";
import type { InferErr, InferOk } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";

type CommitFileCopyOptions<R extends Result<unknown, unknown>> = {
  safeDb: SafeDb;
  /**
   * Whether the rows this very `write` made are stored. `write` alone decides
   * the type: a declared look-up that reads one field must not widen it.
   */
  isStored: (tx: Transaction, written: NoInfer<InferOk<R>>) => Promise<boolean>;
  deleteCopiedFiles: () => Promise<void>;
};

/**
 * Commit the rows that own files copied beforehand, and settle those files.
 * `write` holds the files' cleanup intents and retires them
 * (`retirePublishedCopyIntentsInTransaction`), so a rollback leaves every file
 * with an owner.
 *
 * A failure raised inside `write` rolled back for certain: the files are
 * orphans and go back at once. A failure after `write` has finished can be a
 * commit whose answer was lost, so the rows are looked up in a fresh
 * transaction, and finding them is success. Not finding them proves nothing,
 * because the commit may still be under way: the files stay for their cleanup
 * intents, which a commit has retired and a rollback has not.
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
  }: CommitFileCopyOptions<Result<unknown, unknown>>,
): Promise<Result<unknown, unknown>> {
  const finished: { written: unknown }[] = [];
  const result = await resultTx(safeDb, async (tx) => {
    // A retried callback starts afresh.
    finished.length = 0;
    const written = await write(tx);
    if (written.isOk()) {
      finished.push({ written: written.value });
    }
    return written;
  });
  if (result.isOk()) {
    return result;
  }
  const outcome = finished.at(0);
  if (outcome === undefined) {
    await deleteCopiedFiles();
    return result;
  }
  const { written } = outcome;
  const stored = await safeDb(async (tx) => await isStored(tx, written));
  return stored.isOk() && stored.value ? Result.ok(written) : result;
}
