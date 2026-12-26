import { Result } from "better-result";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import {
  commentedMessageParams,
  tellOfThreadComment,
  threadCommentReplay,
  writeThreadCommentOnTx,
} from "@/api/handlers/chat/comments/add";
import {
  readNamedThreadReaders,
  requireReadableThreadOnTx,
  threadCommentBody,
  threadCommentRealtime,
} from "@/api/handlers/chat/comments/shared";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  permissions: { chat: ["create"], comment: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: commentedMessageParams,
  body: threadCommentBody,
  aggregateMutation: {
    type: "independent",
    reason:
      "Adds one comment in one transaction. Its foreign key holds the thread's row while the message is looked up; no aggregate state spans comments.",
  },
  realtime: threadCommentRealtime,
} satisfies HandlerConfig;

/**
 * Comment on one message of a chat, for the people who can open the chat,
 * whatever their role in it. The comment is never part of the message.
 */
const createThreadComment = createSafeRootHandler(
  config,
  async function* ({
    body: content,
    params: { messageId, threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const author = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const readers = yield* Result.await(
      readNamedThreadReaders({
        mentions: content.mentions,
        organizationId: author.organizationId,
        threadId,
        viewerId: author.userId,
      }),
    );
    const written = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const thread = await requireReadableThreadOnTx(tx, threadId, author);
        if (thread.isErr()) {
          abortTransaction(thread.error);
        }
        return await writeThreadCommentOnTx({
          ...author,
          content,
          messageId,
          readers,
          recordAuditEvent,
          threadId,
          tx,
          workspaceId: thread.value.workspaceId,
        });
      }),
    );
    tellOfThreadComment({ ...author, threadId, written });
    return Result.ok({ id: written.id });
  },
  threadCommentReplay,
);

export default createThreadComment;
