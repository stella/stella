import { Result } from "better-result";
import * as v from "valibot";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  isChatPart,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import {
  type QueuedChatSend,
  queuedChatSendSchema,
} from "@/api/handlers/chat/chat-schema";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import {
  hasOnlyStoredAttachments,
  lockQueueThreadOnTx,
} from "@/api/handlers/chat/queue/chat-queue-store";
import {
  chatQueueThreadParams,
  chatThreadNotFound,
  queuedMessageInvalid,
} from "@/api/handlers/chat/queue/shared";
import {
  settleQueuedSend,
  storeQueuedSendOnTx,
} from "@/api/handlers/chat/queue/store-queued-send";
import {
  type UploadedChatFile,
  uploadMessageFiles,
} from "@/api/handlers/chat/upload-files";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";

const config = {
  effect: "write",
  contract: "patch",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
  contentDelivery: {
    type: "none",
    reason:
      "Stores the message's inline files and answers the queued message's preview, never stored-file bytes.",
  },
  description:
    "Queue a message in one of your chat threads. It is sent as you, in " +
    "order, once the thread's turn has ended and nothing holds the queue; " +
    "with nothing ahead of it, that is at once. The message id is the " +
    "idempotency key for its sender: queueing it again answers the message " +
    "as queued, queueing an id already queued by another member is refused " +
    "with 403, and queueing an id already sent is refused with 409. Files " +
    "sent inline are stored with the same checks as a send's, and deleted " +
    "when the message is removed.",
  params: chatQueueThreadParams,
  body: v.object({ send: queuedChatSendSchema }),
  aggregateMutation: {
    type: "aggregate",
    aggregates: ["chatThread"],
  },
} satisfies HandlerConfig;

/**
 * The send with its inline files stored as the member's chat files, through
 * the send's own upload (`uploadMessageFiles`: the same scan, size, type and
 * legal-hold checks); a send without inline files is unchanged.
 */
type StoredInlineFiles = {
  send: QueuedChatSend;
  uploadedFiles: UploadedChatFile[];
  workspaceId: SafeId<"workspace"> | null;
};

const storeInlineFiles = async ({
  organizationId,
  recordAuditEvent,
  safeDb,
  send,
  threadId,
  userId,
}: {
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  send: QueuedChatSend;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
}): Promise<
  Result<
    StoredInlineFiles,
    HandlerError<400 | 404 | 409 | 413 | 422 | 500 | 503> | SafeDbError
  >
> => {
  if (hasOnlyStoredAttachments(send)) {
    return Result.ok({ send, uploadedFiles: [], workspaceId: null });
  }
  const thread = await safeDb(
    async (tx) =>
      await lockQueueThreadOnTx({ organizationId, threadId, tx, userId }),
  );
  if (Result.isError(thread)) {
    return Result.err(thread.error);
  }
  if (thread.value === undefined) {
    return Result.err(chatThreadNotFound());
  }
  const { parts } = send.message;
  if (!parts.every(isChatPart)) {
    return Result.err(queuedMessageInvalid());
  }
  const uploaded = await uploadMessageFiles({
    message: toPersistableChatMessage({
      id: send.message.id,
      parts,
      role: "user",
    }),
    organizationId,
    recordAuditEvent,
    safeDb,
    threadId,
    userId,
    workspaceId: thread.value.workspaceId,
  });
  if (Result.isError(uploaded)) {
    const { error } = uploaded;
    return Result.err(
      LegalHoldActiveError.is(error) ? legalHoldRefusal(error) : error,
    );
  }
  return Result.ok({
    send: {
      ...send,
      message: { ...send.message, parts: uploaded.value.message.parts },
    },
    uploadedFiles: uploaded.value.uploadedFiles,
    workspaceId: thread.value.workspaceId,
  });
};

const enqueueChatMessage = createSafeRootHandler(
  config,
  async function* ({
    body: { send },
    params: { threadId },
    recordAuditEvent,
    safeDb,
    session,
    user,
  }) {
    const stored = yield* Result.await(
      storeInlineFiles({
        organizationId: session.activeOrganizationId,
        recordAuditEvent,
        safeDb,
        send,
        threadId,
        userId: user.id,
      }),
    );
    const written = await safeDb(async (tx) => {
      const thread = await lockQueueThreadOnTx({
        forSend: true,
        organizationId: session.activeOrganizationId,
        threadId,
        tx,
        userId: user.id,
      });
      return thread === undefined
        ? undefined
        : await storeQueuedSendOnTx({
            heldSend: undefined,
            recordAuditEvent,
            send: stored.send,
            thread,
            threadId,
            tx,
            uploadedFiles: stored.uploadedFiles,
            userId: user.id,
          });
    });
    const { item } = yield* Result.await(
      settleQueuedSend({
        organizationId: session.activeOrganizationId,
        recordAuditEvent,
        safeDb,
        threadId,
        uploadedFiles: stored.uploadedFiles,
        userId: user.id,
        workspaceId: stored.workspaceId,
        written,
      }),
    );
    return Result.ok({ item });
  },
);

// Every queue change locks the member's thread first, the row its turns
// lock, and writes only that thread's queue.

export default enqueueChatMessage;
