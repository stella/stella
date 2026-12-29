import { Result } from "better-result";
import { and, asc, eq, ne, sql } from "drizzle-orm";

import { QUEUED_MESSAGE_FILES_ON_REMOVE } from "@stll/api-contract/chat-queue";

import { chatQueuedMessages, chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { ErasureActor } from "@/api/lib/account-deletion-steps";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { namesDeletedAccount } from "@/api/lib/db/account-row";
import {
  lockIdleChatThreadsOnTx,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { endQueuedMessagesOnTx } from "@/api/lib/db/chat-queue-gate";
import { readLeading } from "@/api/lib/db/read-bounded";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { shareLegalHoldFences } from "@/api/lib/workspaces/legal-holds/holds";

/** Chats one run tries at most. */
const DELETED_ACCOUNTS_CHATS = 100;

/** A chat whose messages did not end; a later run tries it again. */
const deletedAccountQueueFailed = failureSink({
  event: "chat.queue.deleted_account_messages_failed",
  expected: [],
});

const ofDeletedAccounts = (tx: Transaction) =>
  namesDeletedAccount(tx, chatQueuedMessages.userId);

type QueueOfDeletedAccount = {
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
};

/** One chat in its own transaction; none ended while the chat is in use. */
const endInOneChat = async (
  db: SchedulerDb,
  { organizationId, threadId }: QueueOfDeletedAccount,
  actor: ErasureActor,
): Promise<number> =>
  await withAggregateTransaction(db, async (tx) => {
    await shareLegalHoldFences({ tx, organizationIds: [organizationId] });
    const idle = await lockIdleChatThreadsOnTx({ tx, threadIds: [threadId] });
    if (idle.length === 0) {
      return 0;
    }
    const ended = await endQueuedMessagesOnTx({
      filesOnRemove: QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
      organizationId,
      threadId,
      tx,
      which: ofDeletedAccounts(tx),
    });
    if (ended.length > 0) {
      await recordAuditGroups({
        tx,
        groups: [
          {
            bindings: { ...actor, organizationId, workspaceId: null },
            events: [
              {
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
                resourceId: threadId,
                metadata: {
                  change: "deleted-account-queued-messages-ended",
                  queuedMessageIds: ended.map(({ id }) => id),
                },
              },
            ],
          },
        ],
      });
    }
    return ended.length;
  });

type EndQueuedMessagesOfDeletedAccountsOptions = {
  actor: ErasureActor;
  chatsPerRun?: number;
  /** Another one for each run: it decides the order the chats are tried in. */
  order: string;
  signal: AbortSignal;
};

/**
 * End what deleted accounts still have queued in chats other people own: such
 * a message is never sent, and the messages behind it wait for it. A deletion
 * ends its own; this finds those of accounts deleted before it did. A message
 * a legal hold retains is kept beside the queue. A chat in use is left for a
 * later run, and one that fails is reported and leaves the others to go. Every
 * run tries the chats in another order, so those that stay cannot keep the
 * rest from their turn. Answers how many messages ended and chats failed.
 */
export const endQueuedMessagesOfDeletedAccounts = async (
  db: SchedulerDb,
  {
    actor,
    chatsPerRun = DELETED_ACCOUNTS_CHATS,
    order,
    signal,
  }: EndQueuedMessagesOfDeletedAccountsOptions,
): Promise<{ ended: number; failed: number }> => {
  const chats = await withAggregateTransaction(
    db,
    async (tx) =>
      // due-rows: every message found is ended
      await readLeading(
        tx
          .select({
            organizationId: chatQueuedMessages.organizationId,
            threadId: chatQueuedMessages.threadId,
          })
          .from(chatQueuedMessages)
          .innerJoin(
            chatThreads,
            eq(chatThreads.id, chatQueuedMessages.threadId),
          )
          .where(
            and(
              ofDeletedAccounts(tx),
              ne(chatThreads.userId, chatQueuedMessages.userId),
            ),
          )
          .groupBy(
            chatQueuedMessages.organizationId,
            chatQueuedMessages.threadId,
          )
          .orderBy(
            sql`sha256(convert_to(${chatQueuedMessages.threadId}::text || ${order}::text, 'UTF8'))`,
            asc(chatQueuedMessages.threadId),
          ),
        chatsPerRun,
      ),
  );
  let ended = 0;
  let failed = 0;
  for (const chat of chats) {
    signal.throwIfAborted();
    const outcome = await Result.tryPromise({
      // db-await-in-loop: one transaction per chat of a bounded batch, so a failing one undoes only its own work
      try: async () => await endInOneChat(db, chat, actor),
      catch: (error) => error,
    });
    if (Result.isOk(outcome)) {
      ended += outcome.value;
      continue;
    }
    signal.throwIfAborted();
    observeFailure(outcome.error, {
      sink: deletedAccountQueueFailed,
      ctx: { organizationId: chat.organizationId, threadId: chat.threadId },
    });
    failed += 1;
  }
  return { ended, failed };
};
