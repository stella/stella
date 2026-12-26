import { Result } from "better-result";
import * as v from "valibot";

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
import { userIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  permissions: { chat: ["create"], comment: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "chat_thread_ui" },
  params: commentedMessageParams,
  body: v.strictObject({
    ...threadCommentBody.entries,
    /** Those named whom the chat is shared with. */
    shareWith: v.pipe(
      v.array(userIdSchema),
      v.minLength(1),
      v.maxLength(LIMITS.mentionTargetsMax),
    ),
  }),
  aggregateMutation: { type: "aggregate", aggregates: ["chatThread"] },
  realtime: threadCommentRealtime,
} satisfies HandlerConfig;

/**
 * Comment on a message of the caller's own chat and share the chat, to view,
 * with people the comment names who cannot open it yet. One write, under the
 * rules of sharing on its own: this route sits with the other sharing changes,
 * so it asks for the same sign-in they do.
 */
const createThreadCommentSharing = createSafeRootHandler(
  config,
  async function* ({
    body: { shareWith, ...content },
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
        shareWith,
        threadId,
        userId: user.id,
      }),
    );
    return Result.ok(added);
  },
  threadCommentReplay,
);

export default createThreadCommentSharing;
