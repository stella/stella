import { panic, Result } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import { CHAT_THREAD_NOT_FOUND_ERROR_CODE } from "@stll/api-contract";
import {
  CHAT_THREAD_PIN_STATE,
  CHAT_THREAD_READ_STATE,
  type ChatThreadPinState,
  type ChatThreadReadState,
} from "@stll/api-contract/chat-thread-state";

import {
  chatThreadReaderStates,
  chatThreads,
  chatTurns,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { sharedWithReaderPredicate } from "@/api/handlers/chat/thread-shares/access";
import type { SafeId } from "@/api/lib/branded-types";
import { NEWEST_CHAT_TURN_FIRST } from "@/api/lib/chat/turn-order";
import type { ChatTurnStatus } from "@/api/lib/chat/turn-status";
import { DatabaseError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { PG_ERROR } from "@/api/lib/pg-error";

// A chat's per-reader states (read or unread, pinned or not), as the chats
// list derives them and as the reader's own writes change them.

/** Turn statuses that leave an answer for the reader to read. */
const ANSWERED_TURN_STATUSES = [
  "completed",
  "failed",
] as const satisfies readonly ChatTurnStatus[];

/**
 * The thread's latest answer, by one backward step through
 * chat_turns_thread_ordinal_uidx per row; a later turn stopped or
 * interrupted before answering leaves it in place. Correlated with the
 * chat_threads row of the statement it is used in.
 */
const latestAnswer = new QueryBuilder()
  .select({ settledAt: chatTurns.settledAt })
  .from(chatTurns)
  .where(
    and(
      eq(chatTurns.organizationId, chatThreads.organizationId),
      eq(chatTurns.userId, chatThreads.userId),
      eq(chatTurns.threadId, chatThreads.id),
      sql`${chatTurns.status} IN (${sql.join(
        ANSWERED_TURN_STATUSES.map((status) => sql`${status}`),
        sql`, `,
      )})`,
    ),
  )
  .orderBy(() => [...NEWEST_CHAT_TURN_FIRST])
  .limit(1);

/** The latest answer as a lateral join, for a read over many threads. */
export const LATEST_ANSWER = latestAnswer.as("latest_answer");

/**
 * Whether the reader has an answer to read; null last_read_at is an explicit
 * "mark unread". Both sides are columns compared in the database at their
 * stored precision. The one rule for the list's readState and for the
 * read-state write's condition, so the two cannot disagree.
 */
const unreadGiven = (
  latestAnswerSettledAt: SQLWrapper,
  lastReadAt: SQLWrapper,
) =>
  sql<boolean>`coalesce(${lastReadAt} IS NULL OR ${latestAnswerSettledAt}::timestamptz > ${lastReadAt}::timestamptz, false)`;

/** Unread, in a query that lateral-joins {@link LATEST_ANSWER}. */
export const UNREAD_BESIDE_LATEST_ANSWER = unreadGiven(
  LATEST_ANSWER.settledAt,
  chatThreads.lastReadAt,
);

/** Unread, in a statement over chat_threads alone (an update's condition). */
export const UNREAD = unreadGiven(latestAnswer, chatThreads.lastReadAt);

// A thread shared with the reader keeps the reader's own states in
// `chat_thread_reader_states`, by the same rules: no row is a thread the
// reader never marked read and never pinned.

/** The reader's own state row of the `chat_threads` row in the statement. */
export const sharedReaderStateJoin = (userId: SafeId<"user">): SQL =>
  and(
    eq(chatThreadReaderStates.threadId, chatThreads.id),
    eq(chatThreadReaderStates.userId, userId),
  ) ?? sql`false`;

/** Unread for the reader of a shared thread, beside {@link LATEST_ANSWER}. */
export const SHARED_UNREAD_BESIDE_LATEST_ANSWER = unreadGiven(
  LATEST_ANSWER.settledAt,
  chatThreadReaderStates.lastReadAt,
);

/** Unread for the reader of a shared thread, over chat_threads joined to their state. */
const SHARED_UNREAD = unreadGiven(
  latestAnswer,
  chatThreadReaderStates.lastReadAt,
);

type SharedReaderStateWrite = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  /** The thread shared with the reader, in the scope the request named. */
  thread: SQL;
  transition:
    | { state: "readState"; to: ChatThreadReadState }
    | { state: "pinState"; to: ChatThreadPinState };
};

/**
 * Change the reader's own state of a thread shared with them, never the
 * owner's. Reads the state it replaces with the thread itself, so a thread
 * not shared with the reader (any more) is `missing` and writes nothing, and
 * a state the reader already holds is `unchanged`. Concurrent writes of the
 * same state converge on the primary key.
 */
export const writeSharedReaderState = async ({
  tx,
  organizationId,
  threadId,
  userId,
  thread,
  transition,
}: SharedReaderStateWrite): Promise<ReaderStateWrite> => {
  const [current] = await tx
    .select({
      unread: SHARED_UNREAD,
      pinnedAt: chatThreadReaderStates.pinnedAt,
    })
    .from(chatThreads)
    .leftJoin(chatThreadReaderStates, sharedReaderStateJoin(userId))
    .where(thread)
    .limit(1);
  if (current === undefined) {
    return "missing";
  }
  const key = { threadId, organizationId, userId };
  switch (transition.state) {
    case "readState": {
      const read = transition.to === CHAT_THREAD_READ_STATE.read;
      if (read !== current.unread) {
        return "unchanged";
      }
      // The write's own clock, not the transaction's start: it is later than
      // every answer the probe above saw settle.
      const lastReadAt = read ? sql<Date>`clock_timestamp()` : null;
      // audit: skip - per-reader read marker written on every open; no content, scope or access changes
      await tx
        .insert(chatThreadReaderStates)
        .values({ ...key, lastReadAt })
        .onConflictDoUpdate({
          target: [
            chatThreadReaderStates.threadId,
            chatThreadReaderStates.userId,
          ],
          set: { lastReadAt },
        });
      return "changed";
    }
    case "pinState": {
      const pin = transition.to === CHAT_THREAD_PIN_STATE.pinned;
      if (pin === (current.pinnedAt !== null)) {
        return "unchanged";
      }
      const pinnedAt = pin ? sql<Date>`now()` : null;
      // audit: skip - the reader's own list order; the handler records the pin change
      await tx
        .insert(chatThreadReaderStates)
        .values({ ...key, pinnedAt })
        .onConflictDoUpdate({
          target: [
            chatThreadReaderStates.threadId,
            chatThreadReaderStates.userId,
          ],
          set: { pinnedAt },
        });
      return "changed";
    }
    default:
      transition satisfies never;
      return panic("Unhandled reader state transition");
  }
};

type ReaderThread = {
  organizationId: SafeId<"organization">;
  scope:
    | { scope: "global" }
    | { scope: "workspace"; workspaceId: SafeId<"workspace"> };
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

/** The reader's own thread, in the scope the request named. */
export const readerThreadPredicate = ({
  organizationId,
  scope,
  threadId,
  userId,
}: ReaderThread): SQL =>
  and(
    eq(chatThreads.id, threadId),
    eq(chatThreads.organizationId, organizationId),
    eq(chatThreads.userId, userId),
    scope.scope === "workspace"
      ? eq(chatThreads.workspaceId, scope.workspaceId)
      : isNull(chatThreads.workspaceId),
  ) ?? sql`false`;

/** A thread shared with the reader (never their own), in the scope the request named. */
export const sharedReaderThreadPredicate = ({
  organizationId,
  scope,
  threadId,
  userId,
}: ReaderThread): SQL =>
  and(
    eq(chatThreads.id, threadId),
    sharedWithReaderPredicate({ organizationId, userId }),
    scope.scope === "workspace"
      ? eq(chatThreads.workspaceId, scope.workspaceId)
      : isNull(chatThreads.workspaceId),
  ) ?? sql`false`;

/**
 * What a reader-state write did. `unchanged` is the thread already in the
 * requested state: the request succeeds, writes nothing and tells no device.
 */
export type ReaderStateWrite = "changed" | "missing" | "unchanged";

/**
 * A shared thread deleted between a reader-state write's probe and its
 * insert fails the row's foreign key: that thread is missing, exactly as if
 * the probe had not found it, and nothing was written.
 */
export const missingWhenThreadGone = <E>(
  written: Result<ReaderStateWrite, E>,
): Result<ReaderStateWrite, E> =>
  Result.isError(written) &&
  DatabaseError.is(written.error) &&
  written.error.code === PG_ERROR.FOREIGN_KEY_VIOLATION
    ? Result.ok("missing")
    : written;

/**
 * Run a reader-state transition that is conditional on the state it replaces,
 * so a request that changes nothing matches no row, and concurrent writers
 * each see the state the one before them left. Only when it changed no row
 * does the same transaction ask whether the thread exists in that scope at
 * all, which tells an already-held state from a thread that is not there.
 */
export const writeReaderState = async ({
  thread,
  transition,
  tx,
}: {
  thread: SQL;
  transition: () => Promise<readonly unknown[]>;
  tx: Transaction;
}): Promise<ReaderStateWrite> => {
  const changed = await transition();
  if (changed.length > 0) {
    return "changed";
  }
  const [existing] = await tx
    .select({ id: chatThreads.id })
    .from(chatThreads)
    .where(thread)
    .limit(1);
  return existing === undefined ? "missing" : "unchanged";
};

export const readerThreadNotFoundError = () =>
  new HandlerError({
    status: 404,
    code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
    message: "Chat thread not found",
    hint: "List your chats with chat.threads.list and pass a matter chat's matterId with it.",
  });
