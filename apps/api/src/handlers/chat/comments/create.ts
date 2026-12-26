import { Result } from "better-result";

import {
  addThreadComment,
  commentedMessageParams,
  threadCommentReplay,
} from "@/api/handlers/chat/comments/add";
import {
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
  aggregateMutation: { type: "aggregate", aggregates: ["chatThread"] },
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
    const added = yield* Result.await(
      addThreadComment({
        content,
        messageId,
        organizationId: session.activeOrganizationId,
        recordAuditEvent,
        safeDb,
        shareWith: null,
        threadId,
        userId: user.id,
      }),
    );
    return Result.ok(added);
  },
  threadCommentReplay,
);

export default createThreadComment;
