import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { abortTransaction } from "@/api/db/safe-db";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { chatMessages, comments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  requireReadableThreadOnTx,
  threadCommentAuditEvent,
  type ThreadCommentContent,
  writeThreadCommentMentionsOnTx,
} from "@/api/handlers/chat/comments/shared";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { announceChatCommentsChange } from "@/api/lib/chat/comment-announcement";
import {
  chatCommentMentionWork,
  chatCommentWork,
} from "@/api/lib/chat/comment-notifications";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplayWith } from "@/api/lib/idempotency/organization-replay-authorization";
import { oweWork, startOwedWork } from "@/api/lib/idempotency/owed-work";

export const commentedMessageParams = v.strictObject({
  threadId: resourceIdSchema("chatThread"),
  messageId: resourceIdSchema("chatMessage"),
});

type ReplayContext = {
  params: v.InferOutput<typeof commentedMessageParams>;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  session: { activeOrganizationId: SafeId<"organization"> };
  user: { id: SafeId<"user"> };
};

/** A stored answer is given again only to someone who still reads the chat. */
export const threadCommentReplay = {
  authorize: authorizeOrganizationReplayWith(
    async ({ params: { threadId }, safeDb, session, user }: ReplayContext) =>
      Result.flatten(
        await safeDb(
          async (tx) =>
            await requireReadableThreadOnTx(tx, threadId, {
              organizationId: session.activeOrganizationId,
              userId: user.id,
            }),
        ),
      ),
  ),
};

type WriteThreadCommentOptions = {
  content: ThreadCommentContent;
  messageId: SafeId<"chatMessage">;
  organizationId: SafeId<"organization">;
  /** Who reads the chat, those the same write shares it with included. */
  readers: ReadonlySet<string>;
  recordAuditEvent: AuditRecorder;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
  /** The chat's own matter, if it is in one. */
  workspaceId: SafeId<"workspace"> | null;
};

type WrittenThreadComment = {
  id: SafeId<"comment">;
  mentionWriteId: string | null;
};

/**
 * Put a comment on one message of a chat its author reads, with whom it names,
 * in the caller's transaction: all of it lands, or none does.
 */
export const writeThreadCommentOnTx = async ({
  content,
  messageId,
  organizationId,
  readers,
  recordAuditEvent,
  threadId,
  tx,
  userId,
  workspaceId,
}: WriteThreadCommentOptions): Promise<WrittenThreadComment> => {
  const id = createSafeId<"comment">();
  await tx.insert(comments).values({
    id,
    authorId: userId,
    body: content.body,
    messageId,
    threadId,
  });
  // After the insert, whose reference to the thread locks its row: a retry or
  // an edit locks it too before it removes messages, so the message found here
  // stays until this commits.
  const messages = await tx
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(
      and(eq(chatMessages.id, messageId), eq(chatMessages.threadId, threadId)),
    )
    .limit(1);
  if (messages.length === 0) {
    abortTransaction(
      new HandlerError({
        status: 404,
        code: "chat_message_not_found",
        message: "This message is no longer in the chat",
      }),
    );
  }
  const mentionWriteId = await writeThreadCommentMentionsOnTx({
    body: content.body,
    commentId: id,
    mentions: content.mentions,
    organizationId,
    readers,
    tx,
    userId,
  });
  await recordAuditEvent(
    tx,
    threadCommentAuditEvent({
      change: "comment-added",
      commentId: id,
      threadId,
      workspaceId,
    }),
  );
  await oweWork(tx, {
    kind: "chat_comment",
    sourceId: id,
    organizationId,
    payload: { commentId: id },
  });
  return { id, mentionWriteId };
};

type TellOfThreadCommentOptions = {
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  written: WrittenThreadComment;
};

/** After the commit: the news of the comment to whom it concerns. */
export const tellOfThreadComment = ({
  organizationId,
  threadId,
  userId,
  written,
}: TellOfThreadCommentOptions): void => {
  if (written.mentionWriteId !== null) {
    startOwedWork(chatCommentMentionWork, {
      sourceId: written.mentionWriteId,
    });
  }
  startOwedWork(chatCommentWork, { sourceId: written.id });
  announceChatCommentsChange({ organizationId, threadId, userId });
};
