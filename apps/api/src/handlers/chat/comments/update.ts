import { Result } from "better-result";
import { sql } from "drizzle-orm";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { comments } from "@/api/db/schema";
import {
  chatCommentNotFoundError,
  ownThreadComment,
  readNamedThreadReaders,
  refuseHeldThreadOnTx,
  requireReadableThreadOnTx,
  threadCommentAuditEvent,
  threadCommentBody,
  threadCommentParams,
  threadCommentRealtime,
  writeThreadCommentMentionsOnTx,
} from "@/api/handlers/chat/comments/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { announceChatCommentsChange } from "@/api/lib/chat/comment-announcement";
import { chatCommentMentionWork } from "@/api/lib/chat/comment-notifications";
import { startOwedWork } from "@/api/lib/idempotency/owed-work";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["create"], comment: ["update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadCommentParams,
  body: threadCommentBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Rewrites one of the caller's own comments and whom it names in one transaction, under the organization's legal hold fence and then the comment's row lock; no aggregate state spans comments.",
  },
  realtime: threadCommentRealtime,
} satisfies HandlerConfig;

/**
 * Rewrite one of the caller's own comments in a chat: its body and the people
 * it names, both replaced whole. It names only people who already read the
 * chat, and tells only those it did not name before.
 */
const updateThreadComment = createSafeRootHandler(
  config,
  async function* ({
    body,
    params: { commentId, threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    const readers = yield* Result.await(
      readNamedThreadReaders({
        mentions: body.mentions,
        organizationId,
        threadId,
        viewerId: user.id,
      }),
    );
    const written = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const thread = await requireReadableThreadOnTx(tx, threadId, {
          organizationId,
          userId: user.id,
        });
        if (thread.isErr()) {
          abortTransaction(thread.error);
        }
        await refuseHeldThreadOnTx(tx, { organizationId, threadId });
        const changed = await tx
          .update(comments)
          .set({ body: body.body, editedAt: sql`now()` })
          .where(ownThreadComment({ commentId, threadId, userId: user.id }))
          .returning({ id: comments.id });
        if (changed.length === 0) {
          abortTransaction(chatCommentNotFoundError());
        }
        const writeId = await writeThreadCommentMentionsOnTx({
          ...body,
          commentId,
          organizationId,
          readers,
          tx,
          userId: user.id,
        });
        await recordAuditEvent(
          tx,
          threadCommentAuditEvent({
            change: "comment-edited",
            commentId,
            threadId,
            workspaceId: thread.value.workspaceId,
          }),
        );
        return { mentionWriteId: writeId };
      }),
    );
    if (written.mentionWriteId !== null) {
      startOwedWork(chatCommentMentionWork, {
        sourceId: written.mentionWriteId,
      });
    }
    announceChatCommentsChange({ organizationId, threadId, userId: user.id });
    return Result.ok({ id: commentId });
  },
);

export default updateThreadComment;
