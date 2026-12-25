import { Result } from "better-result";
import type { InferErr, InferOk } from "better-result";

import { resultTx } from "@/api/db/safe-db";
import type {
  SafeDb,
  SafeDbError,
  SafeDbRetryConfig,
} from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type CommitFileCopyOptions<R extends Result<unknown, unknown>> = {
  safeDb: SafeDb;
  /**
   * Whether the rows this very `write` made are stored. Pass it inline: a
   * function with declared parameters is checked before `write` gives the type.
   */
  isStored: (tx: Transaction, written: InferOk<R>) => Promise<boolean>;
  deleteCopiedFiles: () => Promise<void>;
  retry?: SafeDbRetryConfig;
};

const copyOutcomeUnknown = (cause: unknown) =>
  new HandlerError({
    status: 500,
    code: "copy_outcome_unknown",
    message: "The copy may already be saved.",
    hint: "Look for the copy before you copy again.",
    cause,
  });

/**
 * Commit the rows that own files copied beforehand, and settle those files.
 * `write` holds the files' cleanup intents and retires them
 * (`retirePublishedCopyIntentsInTransaction`), so a rollback leaves every file
 * with an owner.
 *
 * A failure before `write` ever finished rolled back for certain: the files are
 * orphans and go back at once. A failure after `write` has finished can be a
 * commit whose answer was lost, so the rows are looked up in a fresh
 * transaction, and finding them is success. Not finding them proves nothing,
 * because the commit may still be under way: the files stay for their cleanup
 * intents, which a commit has retired and a rollback has not, and the answer
 * says that the copy may be saved.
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
    retry,
  }: CommitFileCopyOptions<Result<unknown, unknown>>,
): Promise<Result<unknown, unknown>> {
  const finished: { written: unknown }[] = [];
  const result = await resultTx(
    safeDb,
    async (tx) => {
      const written = await write(tx);
      if (written.isOk()) {
        finished.push({ written: written.value });
      }
      return written;
    },
    retry,
  );
  if (result.isOk()) {
    return result;
  }
  // Once an attempt is stored its intents are gone and no later one finishes,
  // so the last to finish is the only one that can be.
  const outcome = finished.at(-1);
  if (outcome === undefined) {
    await deleteCopiedFiles();
    return result;
  }
  const { written } = outcome;
  const stored = await safeDb(async (tx) => await isStored(tx, written));
  return stored.isOk() && stored.value
    ? Result.ok(written)
    : Result.err(copyOutcomeUnknown(result.error));
}
