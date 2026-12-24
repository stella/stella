import { panic, Result } from "better-result";
import { deepEquals } from "bun";
import { and, eq, inArray } from "drizzle-orm";

import type { ChatMessageAcceptedEdit } from "@stll/api-contract/chat-message-revisions";

import {
  chatMessageRevisions,
  chatMessages,
  chatThreads,
  chatTurns,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { isChatPart } from "@/api/handlers/chat/chat-message-parts";
import { hasChatWorkspaceAccess } from "@/api/handlers/chat/chat-scope";
import type { ChatWorkspaceAccess } from "@/api/handlers/chat/chat-scope";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/handlers/chat/chat-turn-state";
import { normalizeRevisionContent } from "@/api/handlers/chat/messages/revisions/normalize-revision-content";
import { hasUnsettledRevisionContent } from "@/api/handlers/chat/messages/revisions/revision-settlement";
import { isRevisionEditSpanValid } from "@/api/handlers/chat/messages/revisions/revision-span";
import { serializeRevisionSnapshot } from "@/api/handlers/chat/messages/revisions/serialize-revision-snapshot";
import { findAnchoredSpan } from "@/api/handlers/chat/messages/revisions/span-proposal";
import { reconcileChatCompactionChainOnTx } from "@/api/handlers/chat/persistent-compaction";
import { chatAnswerEditStandingOf } from "@/api/handlers/chat/thread-shares/actor";
import type { PersistedChatMessageContentV3 } from "@/api/handlers/chat/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { provePersistedChatMessageContentV3 } from "@/api/lib/chat/persisted-message-content";
import {
  chatThreadWriterColumns,
  chatThreadWriterOf,
  readableChatThreadPredicate,
} from "@/api/lib/chat/thread-access";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";

export type ChatMessageRevisionChange =
  | {
      type: "accept";
      baseRevision: number;
      selectedTextHash: string;
      content: { version: 3; data: unknown[]; metadata?: unknown };
      edit: ChatMessageAcceptedEdit;
    }
  | { type: "revert"; baseRevision: number; toRevision: number };

type WriteChatMessageRevisionOptions = {
  tx: Transaction;
  threadId: SafeId<"chatThread">;
  messageId: SafeId<"chatMessage">;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  change: ChatMessageRevisionChange;
  recordAuditEvent: AuditRecorder;
  getWorkspaceAccess: ChatWorkspaceAccess;
};

type ChatThreadReader = Parameters<typeof chatThreadWriterColumns>[0];

/**
 * The owner of the thread the caller may write, whose thread whoever edits
 * locks; `view-only` when they only read it, since row security hides the row
 * from a lock by whoever may not change it, and `not-found` when they cannot
 * read it.
 */
const writableThreadOwnerOnTx = async ({
  reader,
  threadId,
  tx,
}: {
  reader: ChatThreadReader;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}) => {
  const readable = (
    await tx
      .select(chatThreadWriterColumns(reader))
      .from(chatThreads)
      .where(
        and(
          eq(chatThreads.id, threadId),
          eq(chatThreads.organizationId, reader.organizationId),
          readableChatThreadPredicate(reader),
        ),
      )
      .limit(1)
  ).at(0);
  if (!readable) {
    return { type: "not-found" } as const;
  }
  if (Result.isError(chatThreadWriterOf(readable, reader.userId))) {
    return { type: "view-only" } as const;
  }
  return {
    type: "writable",
    ownerUserId: brandPersistedUserId(readable.ownerUserId),
  } as const;
};

/** The locked thread's registered key, its matter and where the caller stands. */
const lockedThreadColumns = (reader: ChatThreadReader) => ({
  id: chatThreads.id,
  organizationId: chatThreads.organizationId,
  workspaceId: chatThreads.workspaceId,
  ...chatThreadWriterColumns(reader),
});

// Turn acceptance and settlement lock the thread before touching messages.
// Keeping that order also prevents a turn from starting during an edit.
// Whoever may edit the answer writes its revision (`chatAnswerEditStandingOf`):
// in a shared thread the sender of its turn.
export const writeChatMessageRevisionOnTx = async ({
  tx,
  threadId,
  messageId,
  userId,
  organizationId,
  change,
  recordAuditEvent,
  getWorkspaceAccess,
}: WriteChatMessageRevisionOptions) => {
  const reader = { organizationId, userId };
  const writable = await writableThreadOwnerOnTx({ reader, threadId, tx });
  if (writable.type !== "writable") {
    return writable;
  }
  const threadLock = await withAggregateRowQuery({
    tx,
    aggregate: "chatThread",
    id: { id: threadId, organizationId, userId: writable.ownerUserId },
    mode: "update",
    select: (handle) =>
      handle.select(lockedThreadColumns(reader)).from(chatThreads),
  });
  const thread = threadLock.rows.at(0);
  if (
    !thread ||
    !(await hasChatWorkspaceAccess({
      admitted: "active",
      workspaceId: thread.workspaceId,
      getWorkspaceAccess,
    }))
  ) {
    return { type: "not-found" } as const;
  }
  const messageLock = await withAggregateRowQuery({
    tx,
    aggregate: "chatMessage",
    id: { id: messageId, threadId },
    mode: "update",
    select: (handle) => handle.select().from(chatMessages),
  });
  const message = messageLock.rows.at(0);
  if (!message) {
    return { type: "not-found" } as const;
  }
  if (message.role !== "assistant") {
    return { type: "not-assistant" } as const;
  }
  const standing = chatAnswerEditStandingOf(thread, {
    senderId: message.userId,
    userId,
  });
  if (standing !== "editable") {
    return { type: standing } as const;
  }
  const active = (
    await tx
      .select({ id: chatTurns.id })
      .from(chatTurns)
      .where(
        and(
          eq(chatTurns.threadId, threadId),
          inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
        ),
      )
      .limit(1)
  ).at(0);
  const { normalized, content: original } = normalizeRevisionContent(
    message.content,
  );
  if (active || hasUnsettledRevisionContent(normalized)) {
    return { type: "unsettled" } as const;
  }
  if (message.revision !== change.baseRevision) {
    return { type: "stale" } as const;
  }

  const edit =
    change.type === "accept"
      ? change.edit
      : { type: "revert" as const, toRevision: change.toRevision };
  let content: typeof message.content;
  if (change.type === "revert") {
    const target = (
      await tx
        .select({ content: chatMessageRevisions.content })
        .from(chatMessageRevisions)
        .where(
          and(
            eq(chatMessageRevisions.messageId, messageId),
            eq(chatMessageRevisions.threadId, threadId),
            eq(chatMessageRevisions.revision, change.toRevision),
          ),
        )
        .limit(1)
    ).at(0);
    if (!target) {
      return { type: "revision-not-found" } as const;
    }
    // Do not decode/re-encode a snapshot: a revert restores the stored JSONB.
    content = target.content;
  } else {
    const candidate = change.content;
    const visibleOriginal = serializeRevisionSnapshot(original);
    if (
      !deepEquals(candidate.metadata, original.metadata) ||
      candidate.data.length !== original.data.length
    ) {
      return { type: "invalid-content" } as const;
    }
    const data: PersistedChatMessageContentV3["data"] = [];
    for (const [index, part] of candidate.data.entries()) {
      const old = original.data.at(index);
      if (old?.type === "text") {
        if (!isChatPart(part) || part.type !== "text") {
          return { type: "invalid-content" } as const;
        }
        data.push({ ...old, content: part.content });
        continue;
      }
      if (!old || !deepEquals(part, visibleOriginal.data.at(index))) {
        return { type: "invalid-content" } as const;
      }
      data.push(old);
    }
    if (
      !isRevisionEditSpanValid({
        originalParts: original.data,
        candidateParts: data,
        edit: change.edit,
      })
    ) {
      return { type: "invalid-edit" } as const;
    }
    const anchor = findAnchoredSpan({
      content: original,
      start: change.edit.start,
      end: change.edit.end,
      selectedTextHash: change.selectedTextHash,
    });
    if (anchor === null) {
      return { type: "stale" } as const;
    }
    content = provePersistedChatMessageContentV3(
      {
        version: 3,
        data,
        ...(original.metadata === undefined
          ? {}
          : { metadata: original.metadata }),
      },
      (part) =>
        isChatPart(part) || original.data.some((old) => deepEquals(part, old)),
    );
  }
  const revision = message.revision + 1;
  await tx.insert(chatMessageRevisions).values({
    messageId,
    threadId,
    workspaceId: message.workspaceId,
    revision: message.revision,
    content: message.content,
    edit,
    createdBy: userId,
  });
  const updatedMessages = await tx
    .update(chatMessages)
    .set({ content, revision })
    .where(eq(chatMessages.id, messageId))
    .returning({ id: chatMessages.id });
  await reconcileChatCompactionChainOnTx({
    deletedMessageIds: [],
    persistencePlan: {
      type: "update",
      messageId,
    },
    threadId,
    tx,
  });
  const updatedThreads = await tx
    .update(chatThreads)
    .set({
      updatedAt: new Date(),
      recapText: null,
      recapMessageId: null,
      recapPromptVersion: null,
      recapGeneratedAt: null,
    })
    .where(eq(chatThreads.id, threadId))
    .returning({ id: chatThreads.id });
  if (updatedMessages.length === 0 || updatedThreads.length === 0) {
    return panic("A locked chat message was not revised");
  }
  await enqueueChatThreadSearchRepairs(tx, [threadId]);
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
    resourceId: messageId,
    workspaceId: message.workspaceId,
    metadata: { editType: edit.type, revision },
  });
  return { type: "ok", revision, edited: true } as const;
};
