import { Result } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import type { SafeDb, ScopedDb } from "@/api/db/safe-db-types";
import { chatMessages, comments } from "@/api/db/schema";
import {
  announceSharedWith,
  readNamedThreadReaders,
  requireReadableThreadOnTx,
  shareWithNamedOnTx,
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

type AddThreadCommentOptions = {
  content: ThreadCommentContent;
  messageId: SafeId<"chatMessage">;
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  /** Those named whom the same write shares the chat with; null shares nothing. */
  shareWith: readonly string[] | null;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

/**
 * Put a comment on one message of a chat the author reads, with whom it names
 * and shares the chat with: all of it lands, or none does.
 */
export const addThreadComment = async ({
  content,
  messageId,
  organizationId,
  recordAuditEvent,
  safeDb,
  shareWith,
  threadId,
  userId,
}: AddThreadCommentOptions) =>
  await Result.gen(async function* () {
    const readers = yield* Result.await(
      readNamedThreadReaders({
        mentions: content.mentions,
        organizationId,
        threadId,
        viewerId: userId,
      }),
    );
    const written = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const thread = await requireReadableThreadOnTx(tx, threadId, {
          organizationId,
          userId,
        });
        if (thread.isErr()) {
          abortTransaction(thread.error);
        }
        const sharedWith =
          shareWith === null
            ? []
            : await shareWithNamedOnTx({
                mentions: content.mentions,
                organizationId,
                readers,
                recordAuditEvent,
                shareWith,
                threadId,
                tx,
                userId,
              });
        const id = createSafeId<"comment">();
        await tx.insert(comments).values({
          id,
          authorId: userId,
          body: content.body,
          messageId,
          threadId,
        });
        // After the insert, whose reference to the thread locks its row: a
        // retry or an edit locks it too before it removes messages, so the
        // message found here stays until this commits.
        const messages = await tx
          .select({ id: chatMessages.id })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, messageId),
              eq(chatMessages.threadId, threadId),
            ),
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
          readers: new Set([...readers, ...sharedWith]),
          tx,
          userId,
        });
        await recordAuditEvent(
          tx,
          threadCommentAuditEvent({
            change: "comment-added",
            commentId: id,
            threadId,
            workspaceId: thread.value.workspaceId,
          }),
        );
        await oweWork(tx, {
          kind: "chat_comment",
          sourceId: id,
          organizationId,
          payload: { commentId: id },
        });
        return { id, mentionWriteId, sharedWith };
      }),
    );
    if (written.mentionWriteId !== null) {
      startOwedWork(chatCommentMentionWork, {
        sourceId: written.mentionWriteId,
      });
    }
    startOwedWork(chatCommentWork, { sourceId: written.id });
    announceSharedWith(written.sharedWith, organizationId);
    announceChatCommentsChange({ organizationId, threadId, userId });
    return Result.ok({ id: written.id });
  });
