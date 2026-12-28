import { panic } from "better-result";
import {
  and,
  asc,
  count,
  eq,
  exists,
  getColumnTable,
  inArray,
  min,
  ne,
  not,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { QUEUED_MESSAGE_FILES_ON_REMOVE } from "@stll/api-contract/chat-queue";
import { pushEach } from "@stll/collections";

import {
  chatKeptQueuedMessages,
  chatLocalRunStepContents,
  chatMessageRevisions,
  chatMessageRewrites,
  chatMessages,
  chatQueuedMessages,
  chatSubagentRuns,
  userFiles,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  deleteChatFilesOnTx,
  handOffChatFileCleanup,
} from "@/api/handlers/chat/upload-files";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  recordAuditGroups,
} from "@/api/lib/audit-log";
import type { AuditEvent, BackgroundAuditGroup } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockIdleChatThreadsOnTx,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { readLeading } from "@/api/lib/db/read-bounded";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { TENANT_SYSTEM_ACTOR } from "@/api/lib/system-audit/actors";
import {
  chatKeptQueuedMessageHeld,
  holdReleasedWithinGrace,
  shareLegalHoldFences,
} from "@/api/lib/workspaces/legal-holds/holds";

/**
 * Messages one run deletes at most, unless one chat alone has more: what is
 * kept of a chat goes as a whole, so that its files are decided about once.
 */
const RELEASED_QUEUED_MESSAGES_BATCH_SIZE = 200;

/** Chats one run tries at most. */
const RELEASED_QUEUED_MESSAGES_CHATS = 200;

/** Kept messages no hold retains any more, nor did until just now. */
const releasedMessages = and(
  not(chatKeptQueuedMessageHeld),
  not(holdReleasedWithinGrace(chatKeptQueuedMessages.organizationId)),
);

type ReleasedChat = {
  /** The kept messages of the chat no hold retains. */
  messages: number;
  threadId: SafeId<"chatThread">;
};

/** Whole chats, the first ones, as many as one run takes and at least one. */
const chatsOfOneRun = (
  chats: readonly ReleasedChat[],
): SafeId<"chatThread">[] => {
  const taken: SafeId<"chatThread">[] = [];
  let messages = 0;
  for (const chat of chats) {
    messages += chat.messages;
    if (taken.length > 0 && messages > RELEASED_QUEUED_MESSAGES_BATCH_SIZE) {
      break;
    }
    taken.push(chat.threadId);
  }
  return taken;
};

type ReadFilesToEndOptions = {
  threadIds: readonly SafeId<"chatThread">[];
  tx: Transaction;
};

/**
 * The files that end with the kept messages of whole chats: those a message
 * taken back with its files was queued with, except the ones anything else in
 * the chat names. That is a message somebody took back and kept the files of,
 * a queued or sent one with its rewrites and revisions, a subagent's run or a
 * run's step. A file belongs to one chat, and only its messages may name it.
 * Read before any of the messages is deleted.
 */
const readFilesToEnd = async ({ threadIds, tx }: ReadFilesToEndOptions) => {
  const inFilesChat = (threadId: AnyPgColumn) =>
    eq(threadId, userFiles.threadId);
  const names = (content: AnyPgColumn) =>
    sql`strpos(lower(${content}::text), ${userFiles.id}::text) > 0`;
  const namedIn = (threadId: AnyPgColumn, content: AnyPgColumn) =>
    exists(
      tx
        .select({ one: sql`1` })
        .from(getColumnTable(threadId))
        .where(and(inFilesChat(threadId), names(content))),
    );
  return await tx
    .select({
      id: userFiles.id,
      threadId: userFiles.threadId,
      userId: userFiles.userId,
    })
    .from(userFiles)
    .where(
      and(
        inArray(userFiles.threadId, [...threadIds]),
        exists(
          tx
            .select({ one: sql`1` })
            .from(chatKeptQueuedMessages)
            .where(
              and(
                inFilesChat(chatKeptQueuedMessages.threadId),
                eq(
                  chatKeptQueuedMessages.filesOnRemove,
                  QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
                ),
                sql`${userFiles.id} = ANY(${chatKeptQueuedMessages.uploadedFileIds})`,
              ),
            ),
        ),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(chatKeptQueuedMessages)
            .where(
              and(
                inFilesChat(chatKeptQueuedMessages.threadId),
                ne(
                  chatKeptQueuedMessages.filesOnRemove,
                  QUEUED_MESSAGE_FILES_ON_REMOVE.delete,
                ),
                or(
                  names(chatKeptQueuedMessages.request),
                  names(chatKeptQueuedMessages.uploadedFileIds),
                ),
              ),
            ),
        ),
        not(namedIn(chatQueuedMessages.threadId, chatQueuedMessages.request)),
        not(
          namedIn(
            chatQueuedMessages.threadId,
            chatQueuedMessages.uploadedFileIds,
          ),
        ),
        not(namedIn(chatMessages.threadId, chatMessages.content)),
        not(namedIn(chatMessageRewrites.threadId, chatMessageRewrites.content)),
        not(
          namedIn(chatMessageRevisions.threadId, chatMessageRevisions.content),
        ),
        not(namedIn(chatSubagentRuns.threadId, chatSubagentRuns.transcript)),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(chatLocalRunStepContents)
            .where(eq(chatLocalRunStepContents.userFileId, userFiles.id)),
        ),
      ),
    );
};

/**
 * Delete the queued messages kept while a legal hold retained their chat, once
 * none does: whole chats, the longest waiting first, as many as one run takes.
 * The chats are read before the locks, and what is kept of them under the
 * organizations' hold fences and the chats' rows, so a hold placed meanwhile
 * keeps its own. A chat in use keeps its messages until the next run, and none
 * of them counts against what this one takes. The files of `readFilesToEnd` go
 * in the same transaction. Answers how many messages went.
 */
export const deleteReleasedQueuedMessages = async (
  db: SchedulerDb,
  { source }: { source: string },
): Promise<number> => {
  const released = await withAggregateTransaction(db, async (tx) => {
    // due-rows: held messages are left out, and the rest are deleted
    const candidates = await readLeading(
      tx
        .select({
          organizationId: chatKeptQueuedMessages.organizationId,
          threadId: chatKeptQueuedMessages.threadId,
        })
        .from(chatKeptQueuedMessages)
        .where(releasedMessages)
        .groupBy(
          chatKeptQueuedMessages.organizationId,
          chatKeptQueuedMessages.threadId,
        )
        .orderBy(
          asc(min(chatKeptQueuedMessages.endedAt)),
          asc(chatKeptQueuedMessages.threadId),
        ),
      RELEASED_QUEUED_MESSAGES_CHATS,
    );
    if (candidates.length === 0) {
      return { cleanup: [], deleted: 0 };
    }
    await shareLegalHoldFences({
      tx,
      organizationIds: candidates.map((chat) => chat.organizationId),
    });
    const idle = await lockIdleChatThreadsOnTx({
      tx,
      threadIds: candidates.map(({ threadId }) => threadId),
    });
    const threadIds = chatsOfOneRun(
      await readLeading(
        tx
          .select({
            messages: count(),
            threadId: chatKeptQueuedMessages.threadId,
          })
          .from(chatKeptQueuedMessages)
          .where(
            and(
              inArray(chatKeptQueuedMessages.threadId, idle),
              releasedMessages,
            ),
          )
          .groupBy(chatKeptQueuedMessages.threadId)
          .orderBy(
            asc(min(chatKeptQueuedMessages.endedAt)),
            asc(chatKeptQueuedMessages.threadId),
          ),
        RELEASED_QUEUED_MESSAGES_CHATS,
      ),
    );
    const files = await readFilesToEnd({ threadIds, tx });
    const deleted = await tx
      .delete(chatKeptQueuedMessages)
      .where(
        and(
          inArray(chatKeptQueuedMessages.threadId, threadIds),
          releasedMessages,
          not(chatKeptQueuedMessageHeld),
        ),
      )
      .returning({
        messageId: chatKeptQueuedMessages.messageId,
        organizationId: chatKeptQueuedMessages.organizationId,
        threadId: chatKeptQueuedMessages.threadId,
        workspaceId: chatKeptQueuedMessages.workspaceId,
      });
    const cleanup: SafeId<"entityDeletionCleanupRequest">[] = [];
    const groups: BackgroundAuditGroup[] = [];
    for (const [threadId, messages] of Map.groupBy(
      deleted,
      (message) => message.threadId,
    )) {
      const [first] = messages;
      if (first === undefined) {
        continue;
      }
      const { organizationId, workspaceId } = first;
      const events: AuditEvent[] = [
        {
          action: AUDIT_ACTION.UPDATE,
          resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
          resourceId: threadId,
          metadata: {
            change: "kept-queued-messages-deleted",
            reason: "legal_hold_released",
            queuedMessageIds: messages.map(({ messageId }) => messageId),
          },
        },
      ];
      const ofOwners = Map.groupBy(
        files.filter((file) => file.threadId === threadId),
        (file) => file.userId,
      );
      for (const [owner, owned] of ofOwners) {
        // db-await-in-loop: each person's files of one chat, only where a message had any
        const deletion = await deleteChatFilesOnTx({
          fileIds: owned.map(({ id }) => id),
          organizationId,
          recordAuditEvent: (_tx, recorded) => {
            pushEach(events, [recorded].flat());
          },
          threadId,
          tx,
          userId: brandPersistedUserId(owner),
          workspaceId,
        });
        if (deletion.type === "held") {
          return panic("A hold keeps the files of a message none keeps");
        }
        pushEach(cleanup, deletion.cleanup);
      }
      groups.push({
        bindings: {
          execution: {
            performer: {
              id: "kept-queued-messages",
              name: "Kept queued messages",
              type: "service",
            },
            trigger: { source, type: "system" },
          },
          organizationId,
          userId: TENANT_SYSTEM_ACTOR.keptQueuedMessages,
          workspaceId: null,
        },
        events,
      });
    }
    await recordAuditGroups({ tx, groups });
    return { cleanup, deleted: deleted.length };
  });
  await handOffChatFileCleanup(released.cleanup);
  return released.deleted;
};
