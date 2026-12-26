import { Result } from "better-result";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { comments } from "@/api/db/schema";
import {
  chatCommentNotFoundError,
  ownThreadComment,
  refuseHeldThreadOnTx,
  requireReadableThreadOnTx,
  threadCommentAuditEvent,
  threadCommentParams,
  threadCommentRealtime,
} from "@/api/handlers/chat/comments/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { announceChatCommentsChange } from "@/api/lib/chat/comment-announcement";

const config = {
  effect: "write",
  contract: "patch",
  permissions: { chat: ["create"], comment: ["delete"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: threadCommentParams,
  aggregateMutation: {
    type: "independent",
    reason:
      "Deletes one of the caller's own comments in one transaction, under the organization's legal hold fence and then the comment's row lock; no aggregate state spans comments.",
  },
  realtime: threadCommentRealtime,
} satisfies HandlerConfig;

/** Delete one of the caller's own comments in a chat. */
const deleteThreadComment = createSafeRootHandler(
  config,
  async function* ({
    params: { commentId, threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const organizationId = session.activeOrganizationId;
    yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const thread = await requireReadableThreadOnTx(tx, threadId, {
          organizationId,
          userId: user.id,
        });
        if (thread.isErr()) {
          abortTransaction(thread.error);
        }
        await refuseHeldThreadOnTx(tx, { organizationId, threadId });
        const deleted = await tx
          .delete(comments)
          .where(ownThreadComment({ commentId, threadId, userId: user.id }))
          .returning({ id: comments.id });
        if (deleted.length === 0) {
          abortTransaction(chatCommentNotFoundError());
        }
        await recordAuditEvent(
          tx,
          threadCommentAuditEvent({
            change: "comment-deleted",
            commentId,
            threadId,
            workspaceId: thread.value.workspaceId,
          }),
        );
      }),
    );
    announceChatCommentsChange({ organizationId, threadId, userId: user.id });
    return Result.ok({ id: commentId });
  },
);

export default deleteThreadComment;
