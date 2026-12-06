import { panic, Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { chatMessages, chatThreads, chatTurns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { hasChatWorkspaceAccess } from "@/api/handlers/chat/chat-scope";
import type { ChatWorkspaceAccess } from "@/api/handlers/chat/chat-scope";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/handlers/chat/chat-turn-state";
import {
  chatThreadWriterColumns,
  readableChatThreadPredicate,
} from "@/api/handlers/chat/thread-shares/access";
import {
  chatAnswerEditRefusal,
  chatAnswerEditStandingOf,
} from "@/api/handlers/chat/thread-shares/actor";
import type { WorkspaceStatusAccess } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import { projectThreadArtefactProvenance } from "@/api/lib/chat/artefact-provenance";
import { readThreadStoredContentSendModeOnTx } from "@/api/lib/chat/thread-stored-content-send-mode";
import type { HandlerError } from "@/api/lib/errors/tagged-errors";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type ReadEditableMessageOptions = {
  /** Same contract as `resolveChatScope`'s `admitted`: a read of the message
   *  admits an archived matter, and a step towards changing it does not. */
  admitted: WorkspaceStatusAccess;
  tx: Transaction;
  threadId: SafeId<"chatThread">;
  messageId: SafeId<"chatMessage">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  getWorkspaceAccess: ChatWorkspaceAccess;
};

/**
 * A stored message with its thread, for whoever may edit it as an answer
 * (`chatAnswerEditStandingOf`): `not-found` when the caller cannot read it,
 * or where they stand when they can read it but not edit it.
 */
export const readEditableMessageOnTx = async ({
  admitted,
  tx,
  threadId,
  messageId,
  organizationId,
  userId,
  getWorkspaceAccess,
}: ReadEditableMessageOptions) => {
  const reader = { organizationId, userId };
  const row = (
    await tx
      .select({
        message: chatMessages,
        thread: chatThreads,
        ...chatThreadWriterColumns(reader),
      })
      .from(chatMessages)
      .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
      .where(
        and(
          eq(chatMessages.id, messageId),
          eq(chatThreads.id, threadId),
          eq(chatThreads.organizationId, organizationId),
          readableChatThreadPredicate(reader),
        ),
      )
      .limit(1)
  ).at(0);
  if (
    !row ||
    !(await hasChatWorkspaceAccess({
      admitted,
      workspaceId: row.thread.workspaceId,
      getWorkspaceAccess,
    }))
  ) {
    return { type: "not-found" } as const;
  }
  const standing = chatAnswerEditStandingOf(row, {
    senderId: row.message.userId,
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
  // The send mode is read after the answer, so a newly anonymized turn is
  // never disclosed through this stored-content model request.
  const sendMode = await readThreadStoredContentSendModeOnTx({ tx, threadId });
  return {
    type: "editable",
    message: {
      id: row.message.id,
      threadId: row.message.threadId,
      workspaceId: row.message.workspaceId,
      userId: row.message.userId,
      role: row.message.role,
      content: row.message.content,
      revision: row.message.revision,
      memoryExtractionEligible: row.message.memoryExtractionEligible,
      createdAt: row.message.createdAt,
    },
    thread: {
      id: row.thread.id,
      workspaceId: row.thread.workspaceId,
      userId: row.thread.userId,
      organizationId: row.thread.organizationId,
      activeSkill: row.thread.activeSkill,
      title: row.thread.title,
      titleSource: row.thread.titleSource,
      ...projectThreadArtefactProvenance(row.thread),
      rollbackToken: row.thread.rollbackToken,
      contextMatterIds: row.thread.contextMatterIds,
      dataWorkspaceIds: row.thread.dataWorkspaceIds,
      webSearchEnabled: row.thread.webSearchEnabled,
      chatModel: row.thread.chatModel,
      chatReasoningEffort: row.thread.chatReasoningEffort,
      chatRunTarget: row.thread.chatRunTarget,
      chatLocalRunTarget: row.thread.chatLocalRunTarget,
      chatCloudApprovals: row.thread.chatCloudApprovals,
      recapText: row.thread.recapText,
      recapMessageId: row.thread.recapMessageId,
      recapPromptVersion: row.thread.recapPromptVersion,
      recapGeneratedAt: row.thread.recapGeneratedAt,
      usedAnonymization: row.thread.usedAnonymization,
      parentThreadId: row.thread.parentThreadId,
      forkedFromMessageId: row.thread.forkedFromMessageId,
      subjectDecisionId: row.thread.subjectDecisionId,
      compactionScheduledAt: row.thread.compactionScheduledAt,
      compactionAttemptedAt: row.thread.compactionAttemptedAt,
      compactionAttempts: row.thread.compactionAttempts,
      compactionEpoch: row.thread.compactionEpoch,
      lastReadAt: row.thread.lastReadAt,
      pinnedAt: row.thread.pinnedAt,
      lastTurnOrdinal: row.thread.lastTurnOrdinal,
      createdAt: row.thread.createdAt,
      updatedAt: row.thread.updatedAt,
    },
    active: active !== undefined,
    sendMode,
  } as const;
};

/** A message the caller may edit, as {@link readEditableMessageOnTx} read it. */
export type EditableMessage = Extract<
  Awaited<ReturnType<typeof readEditableMessageOnTx>>,
  { type: "editable" }
>;

/**
 * The message {@link readEditableMessageOnTx} found, or why the caller may
 * not edit it.
 */
export const editableAnswerOf = (
  read: Exclude<
    Awaited<ReturnType<typeof readEditableMessageOnTx>>,
    { type: "not-found" }
  >,
): Result<EditableMessage, HandlerError<403>> => {
  switch (read.type) {
    case "editable":
      return Result.ok(read);
    case "view-only":
    case "not-turn-sender":
      return Result.err(chatAnswerEditRefusal(read.type));
    default:
      read satisfies never;
      return panic("Unhandled chat answer read");
  }
};

true satisfies UnprojectedColumns<
  typeof chatMessages.$inferSelect,
  EditableMessage["message"]
> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<
  typeof chatMessages.$inferSelect,
  EditableMessage["message"]
> extends never
  ? true
  : never;
true satisfies UnprojectedColumns<
  typeof chatThreads.$inferSelect,
  EditableMessage["thread"]
> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<
  typeof chatThreads.$inferSelect,
  EditableMessage["thread"]
> extends never
  ? true
  : never;
