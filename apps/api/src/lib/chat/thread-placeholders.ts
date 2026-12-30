import { panic, Result, TaggedError } from "better-result";
import { asc, eq, sql } from "drizzle-orm";

import { defaultDatabaseRetry, resultTx } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db";
import { chatThreadPlaceholders } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { storePlaceholderOriginsOnTx } from "@/api/lib/chat/placeholder-origins";
import type { ReturnedValues } from "@/api/lib/chat/placeholder-origins";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import type { BoundedReadResult } from "@/api/lib/db/read-bounded";
import { consumeInBatches } from "@/api/lib/destructive-effect-chunks";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

/** What `[label_number]` stands for in one thread. */
export type ThreadPlaceholder = {
  label: string;
  number: number;
  original: string;
};

/** The longest label a thread can store. */
export const PLACEHOLDER_LABEL_LENGTH_MAX =
  chatThreadPlaceholders.label.length ??
  panic("The label column has no length");

const INSERT_BATCH_SIZE = 1000;

/** `original` as a text column gives it back: PostgreSQL keeps no NUL, and
 *  UTF-8 no half of a character. */
export const storedOriginalOf = (original: string): string =>
  original.replaceAll("\0", "\u2400").toWellFormed();

/** The thread's placeholders, by label and number, or that it has more than
 *  one read holds: none is left out unnoticed. */
export const readStoredPlaceholders = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Pick<Transaction, "select">;
}) =>
  await readBounded(
    tx
      .select({
        label: chatThreadPlaceholders.label,
        number: chatThreadPlaceholders.number,
        original: chatThreadPlaceholders.original,
      })
      .from(chatThreadPlaceholders)
      .where(eq(chatThreadPlaceholders.threadId, threadId))
      .orderBy(
        asc(chatThreadPlaceholders.label),
        asc(chatThreadPlaceholders.number),
      ),
    LIMITS.chatThreadPlaceholdersReadMax,
  );

/** One order for every writer, so two of them never wait for each other. */
const byLabelAndNumber = (
  left: ThreadPlaceholder,
  right: ThreadPlaceholder,
): number => {
  if (left.label !== right.label) {
    return left.label < right.label ? -1 : 1;
  }
  return left.number - right.number;
};

class PlaceholderTakenError extends TaggedError("PlaceholderTakenError")<{
  message: string;
}> {}

class PlaceholderLimitError extends TaggedError("PlaceholderLimitError")<{
  message: string;
}> {}

class PlaceholderThreadGoneError extends TaggedError(
  "PlaceholderThreadGoneError",
)<{
  message: string;
}> {}

type StoreThreadPlaceholdersOptions = {
  /** Whether one of `placeholders` names a value the thread does not have under
   *  any label. Only such a value is held to the limit. */
  addsValues: boolean;
  placeholders: readonly ThreadPlaceholder[];
  /** What a service returned under these placeholders or stored ones. */
  returned?: ReturnedValues | undefined;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
};

type StoredPlaceholders = {
  type: "stored";
  /** What is stored of `returned`: nothing where its connection was removed. */
  returned: ReturnedValues | undefined;
};

type StoreThreadPlaceholdersResult = Result<
  | { type: "limit" }
  | StoredPlaceholders
  | { type: "taken"; thread: BoundedReadResult<ThreadPlaceholder> },
  HandlerError | PlaceholderThreadGoneError | SafeDbError
>;

/**
 * Appends `placeholders` to the thread, all of them or none. A stored one
 * never changes: where another request of the thread took a number first, its
 * value stays, nothing is added and everything the thread has comes back. A
 * request that stored some of its own would leave a value under two names.
 * The thread's row is locked first, so the count that decides the limit sees
 * every other writer's names.
 */
export const storeThreadPlaceholders = async ({
  addsValues,
  placeholders,
  returned,
  safeDb,
  threadId,
}: StoreThreadPlaceholdersOptions): Promise<StoreThreadPlaceholdersResult> => {
  const stored = await resultTx(
    safeDb,
    async (tx) => {
      if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
        return Result.err(
          new PlaceholderThreadGoneError({ message: "The thread is gone" }),
        );
      }
      let added = 0;
      await consumeInBatches({
        batchSize: INSERT_BATCH_SIZE,
        consume: async (batch) => {
          // audit: skip — part of the turn that sends the text, which records
          // its own event.
          const rows = await tx
            .insert(chatThreadPlaceholders)
            .values(
              batch.map(({ label, number, original }) => ({
                label,
                number,
                original: storedOriginalOf(original),
                threadId,
              })),
            )
            .onConflictDoNothing()
            .returning({ number: chatThreadPlaceholders.number });
          added += rows.length;
        },
        items: placeholders.toSorted(byLabelAndNumber),
      });
      if (added < placeholders.length) {
        return Result.err(
          new PlaceholderTakenError({ message: "A number was taken" }),
        );
      }
      const result: StoredPlaceholders = {
        returned:
          returned === undefined
            ? undefined
            : await storePlaceholderOriginsOnTx({ ...returned, threadId, tx }),
        type: "stored",
      };
      if (!addsValues) {
        return Result.ok(result);
      }
      const count = await tx.$count(
        chatThreadPlaceholders,
        eq(chatThreadPlaceholders.threadId, threadId),
      );
      return count > LIMITS.chatThreadPlaceholdersMax
        ? Result.err(
            new PlaceholderLimitError({
              message: "The thread is at its limit",
            }),
          )
        : Result.ok(result);
    },
    defaultDatabaseRetry,
  );
  if (Result.isOk(stored)) {
    return Result.ok(stored.value);
  }
  if (PlaceholderLimitError.is(stored.error)) {
    return Result.ok({ type: "limit" });
  }
  if (!PlaceholderTakenError.is(stored.error)) {
    return Result.err(stored.error);
  }
  const thread = await safeDb(
    async (tx) => await readStoredPlaceholders({ threadId, tx }),
    defaultDatabaseRetry,
  );
  return thread.map((read) => ({ type: "taken", thread: read }));
};

/** Gives a member's copy of their own thread the placeholders it has. */
export const copyThreadPlaceholdersOnTx = async ({
  from,
  to,
  tx,
}: {
  from: SafeId<"chatThread">;
  to: SafeId<"chatThread">;
  tx: Transaction;
}) => {
  // audit: skip — part of the fork, which records its own event.
  await tx.insert(chatThreadPlaceholders).select(
    tx
      .select({
        threadId: sql<SafeId<"chatThread">>`${to}::uuid`.as("thread_id"),
        label: chatThreadPlaceholders.label,
        number: chatThreadPlaceholders.number,
        original: chatThreadPlaceholders.original,
        createdAt: chatThreadPlaceholders.createdAt,
      })
      .from(chatThreadPlaceholders)
      .where(eq(chatThreadPlaceholders.threadId, from)),
  );
};
