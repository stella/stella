import { Result } from "better-result";
import * as v from "valibot";

import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import {
  commentedMessageParams,
  tellOfThreadComment,
  threadCommentReplay,
  writeThreadCommentOnTx,
} from "@/api/handlers/chat/comments/add";
import {
  announceSharedWith,
  readNamedThreadReaders,
  requireReadableThreadOnTx,
  shareWithNamedOnTx,
  threadCommentBody,
  threadCommentRealtime,
} from "@/api/handlers/chat/comments/shared";
import { lockOwnedThreadOnTx } from "@/api/handlers/chat/thread-shares/shared";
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
    const { sharedWith, written } = yield* Result.await(
      abortableTx(safeDb, async (tx) => {
        const thread = await requireReadableThreadOnTx(tx, threadId, author);
        if (thread.isErr()) {
          abortTransaction(thread.error);
        }
        // Before the comment is written: its own reference to the thread takes
        // a weaker lock, and two writes that each held that one would wait for
        // each other here.
        const owned = await lockOwnedThreadOnTx({ ...author, threadId, tx });
        const shared = await shareWithNamedOnTx({
          ...author,
          mentions: content.mentions,
          owned,
          readers,
          recordAuditEvent,
          shareWith,
          threadId,
          tx,
        });
        return {
          sharedWith: shared,
          written: await writeThreadCommentOnTx({
            ...author,
            content,
            messageId,
            readers: new Set([...readers, ...shared]),
            recordAuditEvent,
            threadId,
            tx,
            workspaceId: thread.value.workspaceId,
          }),
        };
      }),
    );
    announceSharedWith(sharedWith, author.organizationId);
    tellOfThreadComment({ ...author, threadId, written });
    return Result.ok({ id: written.id });
  },
  threadCommentReplay,
);

export default createThreadCommentSharing;
