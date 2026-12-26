import { panic, Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { chatThreadsChangedRealtimeEvent } from "@stll/api-contract";
import { CHAT_THREAD_PARTICIPANT_ROLE } from "@stll/api-contract/chat-thread-shares";

import { readChatThreadPeople } from "@/api/db/root";
import { abortTransaction } from "@/api/db/safe-db";
import { chatThreads, comments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { shareThreadWithMemberOnTx } from "@/api/handlers/chat/thread-shares/share-on-tx";
import {
  chatThreadNotFoundError,
  lockOwnedThreadOnTx,
  refuseCoworkOnComputerOnTx,
  refuseFirstShareWhileTurnRunsOnTx,
} from "@/api/handlers/chat/thread-shares/shared";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditEvent, AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  type ChatThreadReader,
  readableChatThreadPredicate,
} from "@/api/lib/chat/thread-access";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import {
  commentContentEntries,
  replaceCommentMentions,
} from "@/api/lib/entities/comments/mentions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { oweWork } from "@/api/lib/idempotency/owed-work";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { broadcastToUser } from "@/api/lib/sse";
import { requireNoHold } from "@/api/lib/workspaces/legal-holds/holds";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

export const threadCommentParams = v.strictObject({
  threadId: resourceIdSchema("chatThread"),
  commentId: resourceIdSchema("comment"),
});

export const threadCommentRealtime = noResourceSetUpdates(
  "Comments in a chat: whoever reads the chat learns of the change from the chat-comments.changed user event this handler sends.",
);

/** What a comment in a chat says, and whom it names. */
export const threadCommentBody = v.strictObject(commentContentEntries);

export type ThreadCommentContent = v.InferOutput<typeof threadCommentBody>;

export const chatCommentNotFoundError = () =>
  new HandlerError({
    status: 404,
    code: "comment_not_found",
    message: "Comment not found",
  });

/** The thread the caller reads, or a refusal that does not say it exists. */
export const requireReadableThreadOnTx = async (
  tx: Pick<Transaction, "select">,
  threadId: SafeId<"chatThread">,
  reader: ChatThreadReader,
) => {
  const thread = (
    await tx
      .select({
        ownerUserId: chatThreads.userId,
        workspaceId: chatThreads.workspaceId,
      })
      .from(chatThreads)
      .where(
        and(eq(chatThreads.id, threadId), readableChatThreadPredicate(reader)),
      )
      .limit(1)
  ).at(0);
  return thread === undefined
    ? Result.err(chatThreadNotFoundError())
    : Result.ok(thread);
};

/**
 * Aborts a change of a comment while its thread is on legal hold: the hold
 * keeps the words as they are. Asked before the comment's row lock.
 */
export const refuseHeldThreadOnTx = async (
  tx: Transaction,
  {
    organizationId,
    threadId,
  }: {
    organizationId: SafeId<"organization">;
    threadId: SafeId<"chatThread">;
  },
): Promise<void> => {
  const hold = await requireNoHold({
    tx,
    organizationId,
    target: { type: "thread", threadId },
  });
  if (hold.isErr()) {
    abortTransaction(legalHoldRefusal(hold.error));
  }
};

type NamedThreadReadersOptions = {
  mentions: ThreadCommentContent["mentions"];
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  viewerId: SafeId<"user">;
};

/**
 * Whom the comment names that read the thread now, asked before the write
 * opens: a participant's own connection sees only the share that names them.
 * Everyone is asked again when they are told, and each time they read.
 */
export const readNamedThreadReaders = async ({
  mentions,
  ...reading
}: NamedThreadReadersOptions) =>
  await Result.tryPromise(async (): Promise<ReadonlySet<string>> => {
    const userIds = [...new Set(mentions.map((mention) => mention.userId))];
    if (userIds.length === 0) {
      return new Set();
    }
    const people = await readChatThreadPeople({ ...reading, userIds });
    return new Set(
      people.flatMap((person) => (person.readsThread ? [person.userId] : [])),
    );
  });

type ShareWithNamedOptions = {
  mentions: ThreadCommentContent["mentions"];
  organizationId: SafeId<"organization">;
  readers: ReadonlySet<string>;
  recordAuditEvent: AuditRecorder;
  shareWith: readonly string[];
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
};

/**
 * Share the thread, to view, with the named people the author chose to share
 * it with, under the same rules and refusals as sharing it on its own.
 * Aborts the whole write when one of them cannot have it. Answers with whom
 * it was shared.
 */
export const shareWithNamedOnTx = async ({
  mentions,
  organizationId,
  readers,
  recordAuditEvent,
  shareWith,
  threadId,
  tx,
  userId,
}: ShareWithNamedOptions): Promise<SafeId<"user">[]> => {
  const named = new Set(mentions.map((mention) => mention.userId));
  if (shareWith.some((id) => !named.has(id))) {
    abortTransaction(
      new HandlerError({
        status: 400,
        code: "comment_mention_invalid",
        message: "A chat is shared here only with people the comment names",
      }),
    );
  }
  const missing = [...new Set(shareWith)].filter((id) => !readers.has(id));
  if (missing.length === 0) {
    return [];
  }
  const role = CHAT_THREAD_PARTICIPANT_ROLE.view;
  const owned = await lockOwnedThreadOnTx({
    tx,
    threadId,
    organizationId,
    userId,
  });
  refuseCoworkOnComputerOnTx(owned, role);
  await refuseFirstShareWhileTurnRunsOnTx({ threadId, tx });
  const shared: SafeId<"user">[] = [];
  for (const id of missing) {
    const inviteeId = brandPersistedUserId(id);
    // db-await-in-loop: one short list of named people, each checked and shared under the thread's lock.
    await shareThreadWithMemberOnTx({
      tx,
      owned,
      threadId,
      organizationId,
      ownerId: userId,
      inviteeId,
      role,
      recordAuditEvent,
    });
    shared.push(inviteeId);
  }
  return shared;
};

type WriteThreadCommentMentionsOptions = ShareWithNamedOptions & {
  body: string;
  commentId: SafeId<"comment">;
};

/**
 * Whom a comment in a chat names, with the sharing that lets them open it, in
 * the comment's own transaction: the comment, the shares and the mentions all
 * land, or none do. Answers with whom it shared the chat with and the news
 * owed to those newly named.
 */
export const writeThreadCommentMentionsOnTx = async ({
  body,
  commentId,
  ...sharing
}: WriteThreadCommentMentionsOptions) => {
  const { mentions, organizationId, readers, tx, userId } = sharing;
  const sharedWith = await shareWithNamedOnTx(sharing);
  const allowed = new Set([...readers, ...sharedWith]);
  const added = await replaceCommentMentions({
    body,
    commentId,
    mentions,
    namable: async (userIds) =>
      await Promise.resolve(userIds.filter((id) => allowed.has(id))),
    refusal: () =>
      new HandlerError({
        status: 400,
        code: "chat_comment_mention_not_reader",
        message: "A mentioned person cannot open this chat",
      }),
    tx,
    workspaceId: null,
  });
  if (added.isErr()) {
    abortTransaction(added.error);
  }
  const told = added.value.filter((id) => id !== userId);
  if (told.length === 0) {
    return { sharedWith, mentionWriteId: null };
  }
  const writeId = Bun.randomUUIDv7();
  await oweWork(tx, {
    kind: "chat_comment_mention",
    sourceId: writeId,
    organizationId,
    payload: { writeId, commentId, userIds: told },
  });
  return { sharedWith, mentionWriteId: writeId };
};

/** After the commit, so the people it was shared with re-read their chats. */
export const announceSharedWith = (
  sharedWith: readonly SafeId<"user">[],
  organizationId: SafeId<"organization">,
): void => {
  for (const id of sharedWith) {
    broadcastToUser(id, organizationId, chatThreadsChangedRealtimeEvent());
  }
};

type ThreadCommentChange =
  "comment-added" | "comment-edited" | "comment-deleted";

export const threadCommentAuditEvent = ({
  change,
  commentId,
  threadId,
  workspaceId,
}: {
  change: ThreadCommentChange;
  commentId: SafeId<"comment">;
  threadId: SafeId<"chatThread">;
  workspaceId: SafeId<"workspace"> | null;
}) =>
  ({
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
    resourceId: threadId,
    workspaceId,
    metadata: { change, commentId },
  }) satisfies AuditEvent;

/** One of the caller's own comments in the thread, in the enclosing statement. */
export const ownThreadComment = ({
  commentId,
  threadId,
  userId,
}: {
  commentId: SafeId<"comment">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
}) =>
  and(
    eq(comments.id, commentId),
    eq(comments.threadId, threadId),
    eq(comments.authorId, userId),
  ) ?? panic("A comment filter is never empty");
