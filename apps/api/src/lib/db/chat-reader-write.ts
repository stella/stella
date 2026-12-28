import { Result } from "better-result";

import { WORKSPACE_ACCESS_MODE } from "@/api/db/rls";
import { runScopedWorkInTransaction } from "@/api/db/scoped";
import {
  setSharedLockTimeout,
  withTightenedSharedStatementTimeout,
} from "@/api/db/shared-pool-timeouts";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isLockWaitRefusal, isPgStatementTimeout } from "@/api/lib/pg-error";
import { lockChatThreadForHistoryRewrite } from "@/api/lib/workspaces/legal-holds/holds";

/**
 * How long a reader's write waits for the chat, fence and row together. The
 * wait holds a connection of the owner pool, which sign-in shares; a turn
 * holds the row for its short writes only.
 */
const READER_WRITE_WAIT_MS = 5000;

const chatBeingUpdated = () =>
  new HandlerError({
    status: 409,
    code: "conflict",
    retryable: true,
    message: "This chat is being updated. Please try again shortly.",
  });

type ReaderWriteOptions<T> = {
  organizationId: SafeId<"organization">;
  run: (tx: Transaction) => Promise<T>;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
  waitMs?: number;
};

/**
 * Runs a reader's write that depends on what a chat draws on, with the chat's
 * row locked. A person who only reads the chat may not lock its row, so the
 * owner connection takes the hold fence and that lock, and nothing else:
 * `run` works in the reader's own role and row policies, in the same
 * transaction. A wait past `waitMs` refuses the write, to be tried again.
 */
export const runReaderWriteOnLockedThreadOnTx = async <T>({
  organizationId,
  run,
  threadId,
  tx,
  userId,
  waitMs = READER_WRITE_WAIT_MS,
}: ReaderWriteOptions<T>): Promise<T> => {
  // Each later wait of the transaction has the limit of its own.
  await setSharedLockTimeout(tx, waitMs);
  const locked = await Result.tryPromise({
    try: async () =>
      // The fence and the row are one statement, so one deadline covers both.
      await withTightenedSharedStatementTimeout(
        tx,
        waitMs,
        async () =>
          await lockChatThreadForHistoryRewrite({
            organizationId,
            threadId,
            tx,
          }),
      ),
    catch: (error) => error,
  });
  if (Result.isError(locked)) {
    abortTransaction(
      isLockWaitRefusal(locked.error) || isPgStatementTimeout(locked.error)
        ? chatBeingUpdated()
        : locked.error,
    );
  }
  const written = await Result.tryPromise({
    try: async () =>
      await runScopedWorkInTransaction({
        tx,
        organizationId,
        userId,
        workspaceScope: {
          type: WORKSPACE_ACCESS_MODE.membership,
          serverValidatedWorkspaceIds: [],
        },
        fn: run,
      }),
    catch: (error) => error,
  });
  return Result.isError(written)
    ? abortTransaction(
        isLockWaitRefusal(written.error) ? chatBeingUpdated() : written.error,
      )
    : written.value;
};
