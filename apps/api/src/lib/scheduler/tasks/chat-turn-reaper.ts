import { panic, Result } from "better-result";
import { and, asc, lte, sql } from "drizzle-orm";

import { mapWithConcurrency } from "@stll/concurrency";

import { lifecycleIn } from "@/api/db/literal-comparison";
import { chatTurns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import type { ChatRunPings } from "@/api/lib/chat/chat-run-pings";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import type { TimestampIdCursor } from "@/api/lib/db-pagination";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { brandPersistedChatTurnId } from "@/api/lib/safe-id-boundaries";
import { walkDueRows } from "@/api/lib/scheduler/due-row-walk";
import {
  schedulerFailureCause,
  SchedulerTaskFailure,
} from "@/api/lib/scheduler/types";
import type { SchedulerDb, SchedulerTask } from "@/api/lib/scheduler/types";

export const REAP_OWNERLESS_CHAT_TURNS_TASK =
  "chat.reapOwnerlessTurns" as const;

/**
 * The statuses whose lease decides whether the turn goes on: a running turn's
 * owner renews it, and a handed-over turn must be adopted before it lapses.
 */
const LEASED_UNSETTLED_STATUSES = ["running", "handed-over"] as const;

/** Turns ended per run; a larger backlog goes on in its continuation. */
const REAP_BATCH_SIZE = 100;
const REAP_CONCURRENCY = 4;

const leaseCursor = createTimestampIdCursorCodec({
  column: chatTurns.leaseExpiresAt,
  brandId: brandPersistedChatTurnId,
});

const readLapsedTurns = async (
  db: SchedulerDb,
  after: TimestampIdCursor<SafeId<"chatTurn">> | null,
) =>
  await readCursorPage(
    db
      .select({
        id: chatTurns.id,
        leaseExpiresAt: leaseCursor.cursorValue.as("lease_expires_at_cursor"),
        threadId: chatTurns.threadId,
      })
      .from(chatTurns)
      .where(
        and(
          lifecycleIn(chatTurns.status, LEASED_UNSETTLED_STATUSES),
          lte(chatTurns.leaseExpiresAt, sql<Date>`now()`),
          after === null
            ? undefined
            : leaseCursor.keysetAfter({
                cursor: after,
                idColumn: chatTurns.id,
                direction: "ascending",
              }),
        ),
      )
      .orderBy(asc(chatTurns.leaseExpiresAt), asc(chatTurns.id)),
    {
      limit: REAP_BATCH_SIZE,
      cursorForItem: ({ id, leaseExpiresAt }) =>
        leaseCursor.encode(leaseExpiresAt, id),
    },
  );

/**
 * End every running chat turn whose owner stopped renewing its lease (its
 * process died or hung), and every handed-over turn nobody adopted by its
 * lease, as `owner-lost`, through the same settlement a new
 * message on the thread would apply. Each turn ends in its own short
 * transaction under its thread lock, so a live owner renewing at that moment
 * either keeps the turn or loses it, never half of it. A turn that cannot be
 * ended fails the run after the others had their turn.
 *
 * Crosses organizations by design, so it runs on the scheduler's system
 * connection; it reads turn ids only and writes through the turn's own
 * settlement.
 */
export const createReapOwnerlessChatTurnsTask =
  (
    reapOwnerlessChatTurnOnTx: (args: {
      pings: ChatRunPings;
      threadId: SafeId<"chatThread">;
      tx: Transaction;
    }) => Promise<void>,
  ): SchedulerTask =>
  async (context) => {
    const { db, logger, signal } = context;
    if (signal.aborted) {
      panic("SchedulerAborted");
    }
    const counts = { expired: 0, visited: 0 };
    const failures: Error[] = [];
    await walkDueRows({
      context,
      decodeCursor: leaseCursor.decode,
      readPage: async (after) => await readLapsedTurns(db, after),
      work: async (lapsed) => {
        counts.expired += lapsed.length;
        await mapWithConcurrency({
          items: lapsed,
          limit: REAP_CONCURRENCY,
          operation: async ({ threadId }) => {
            if (signal.aborted) {
              return;
            }
            const reaped = await Result.tryPromise({
              try: async () =>
                await withChatRunPings(
                  async (pings) =>
                    await withAggregateTransaction(
                      db,
                      async (tx) =>
                        await reapOwnerlessChatTurnOnTx({
                          pings,
                          threadId,
                          tx,
                        }),
                    ),
                ),
              catch: schedulerFailureCause,
            });
            if (Result.isError(reaped)) {
              failures.push(reaped.error);
              return;
            }
            counts.visited += 1;
          },
        });
      },
    });
    logger.info("scheduler.chat_turns_reaped", {
      "chatTurns.expired": counts.expired,
      "chatTurns.failed": failures.length,
      "chatTurns.threadsVisited": counts.visited,
    });
    const firstFailure = failures.at(0);
    return firstFailure === undefined
      ? Result.ok(undefined)
      : Result.err(
          new SchedulerTaskFailure({
            cause: firstFailure,
            message: "Chat turns without an owner could not be ended",
            nextRun: "continuation",
          }),
        );
  };
