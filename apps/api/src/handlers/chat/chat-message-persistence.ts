import { panic, Result, TaggedError } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import type { ChatSendMode } from "@stll/anonymize-chat";
import {
  type AIErrorKind,
  CHAT_HISTORY_CHANGED_ERROR_CODE,
} from "@stll/api-contract";
import {
  CHAT_QUEUE_ERROR_CODE,
  CHAT_SEND_QUEUES_INSTEAD_CODE,
} from "@stll/api-contract/chat-queue";
import { isApprovalModeWithin } from "@stll/api-contract/chat-run-target";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  CHAT_MESSAGE_REWRITE_REMOVED_MAX,
  type ChatMessageRewriteKind,
  type ChatThreadContextMode,
} from "@stll/api-contract/chat-thread-shares";

import {
  abortTransaction,
  type SafeDb,
  type SafeDbError,
  type SafeDbOrTx,
  transactionAbortError,
  withScopedResultTx,
} from "@/api/db/safe-db";
import { chatMessages, chatThreads } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  type ChatCommand,
  chatCommandReceiptOutcomeOnTx,
  type ChatCommandReplayedError,
  insertChatCommandReceiptOnTx,
  readChatCommandReceiptOutcome,
} from "@/api/handlers/chat/chat-command-receipts";
import {
  attachTerminalTurnOutcome,
  chatMessageContentFromMessage,
  mergeAnonRestorations,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import type { AnsweredInterrupts } from "@/api/handlers/chat/chat-schema";
import {
  ChatTurnNotOwnedError,
  ChatTurnStopRequestedError,
  claimChatTurnForExecutionOnTx,
  insertChatTurnAcceptanceOnTx,
  releaseChatTurnOnTx,
  reserveChatTurnOnTx,
  reservePlannedChatTurnOnTx,
  settleChatTurnOnTx,
  stoppedAssistantMessage,
  USER_STOP_OUTCOME,
  withClaimedChatTurnExecution,
} from "@/api/handlers/chat/chat-turn-persistence";
import type {
  ChatTurnAcceptance,
  ChatTurnExecution,
  ChatTurnExecutionClaim,
  ChatTurnRefusal,
  ChatTurnSource,
} from "@/api/handlers/chat/chat-turn-persistence";
import {
  ChatTurnDroppedPartsError,
  ChatTurnUnsettledToolCallError,
  findDroppedParts,
  findUnsettledToolCallsForOutcome,
  isStoppedOutcome,
  NO_UNSTARTED_APPROVALS,
  settleOpenToolCallsForOutcome,
} from "@/api/handlers/chat/chat-turn-settlement";
import type { UnstartedApprovals } from "@/api/handlers/chat/chat-turn-settlement";
import type { ChatTurnFailureCode } from "@/api/handlers/chat/chat-turn-state";
import type { ChatHistorySnapshot } from "@/api/handlers/chat/history-window";
import { planAssistantFinishPersistence } from "@/api/handlers/chat/persist-message";
import type { MessagePersistencePlan } from "@/api/handlers/chat/persist-message";
import { reconcileChatCompactionChainOnTx } from "@/api/handlers/chat/persistent-compaction";
import { chatThreadNotFound } from "@/api/handlers/chat/queue/shared";
import type { CheckpointRestore } from "@/api/handlers/chat/resumed-answers";
import { applySendThreadSettingsOnTx } from "@/api/handlers/chat/send-thread-settings";
import type { SendThreadSettings } from "@/api/handlers/chat/send-thread-settings";
import { shouldMarkThreadUsedAnonymization } from "@/api/handlers/chat/thread-anonymization";
import {
  chatRewriteKeepingOnTx,
  keepChatMessageRewriteOnTx,
  rewriteTooLongError,
  rewriteWhileOthersQueuedError,
  sharedRewriteWaitsForOnTx,
} from "@/api/handlers/chat/thread-shares/rewrites";
import type {
  ChatMessageMetadata,
  ChatTurnOutcome,
  PersistableChatMessage,
  PersistableTerminalAssistantMessage,
} from "@/api/handlers/chat/types";
import {
  captureError,
  createErrorCapture,
  detached,
} from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import type { ChatRunPings } from "@/api/lib/chat/chat-run-pings";
import type { ReleasedChatTurn } from "@/api/lib/chat/chat-turn-handover-doorbell";
import {
  expandThreadDataScopeOnTx,
  reviseThreadDataScopeOnTx,
  type ThreadDataScopeRevision,
} from "@/api/lib/chat/data-scope";
import { authorAfterEdit } from "@/api/lib/chat/own-chat-content";
import { joinChatRefContexts } from "@/api/lib/chat/ref-token";
import { changeStoredMessageContentOnTx } from "@/api/lib/chat/stored-message-content";
import { lockedChatThreadOnTx } from "@/api/lib/chat/thread-access";
import type { LockedChatThread } from "@/api/lib/chat/thread-access";
import {
  type ChatThreadNamesAdded,
  type ChatThreadNamesRead,
  recordChatThreadNamesOnTx,
} from "@/api/lib/chat/thread-names";
import { lockThreadStoredContentTransitionOnTx } from "@/api/lib/chat/thread-stored-content-egress";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { takeChatLimitResumeOnTx } from "@/api/lib/db/chat-limit-resume";
import {
  admitMemberMessageOnTx,
  type MemberMessageAdmission,
  releaseChatQueueOnTx,
  takeQueuedChatMessageOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { HandlerError, TelemetryError } from "@/api/lib/errors/tagged-errors";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { isThreadMemoryEnabled } from "@/api/lib/memory/memory-access";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { chatThreadSearchRepairMark } from "@/api/lib/search/projection-repair-queue";

type InsertMessagesProps = {
  acceptedSendMode: ChatSendMode | null;
  dataScopeExpansion?: ChatDataScopeExpansion | undefined;
  historyRewrite: HistoryRewrite | undefined;
  persistencePlan: Extract<MessagePersistencePlan, { type: "insert" }>;
  pings: ChatRunPings;
  recordAuditEvent: AuditRecorder;
  database: SafeDbOrTx;
  threadId: SafeId<"chatThread">;
  turnAcceptance?: ChatTurnAcceptance | undefined;
  turnSettlement?: ChatTurnSettlement | undefined;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

type ChatDataScopeExpansion = {
  newWorkspaceIds: readonly SafeId<"workspace">[];
};

/**
 * What a run's answer shows that its thread may not hold yet: the matters its
 * readers must be able to open, and the names it adds.
 */
export type ChatAnswerShown = {
  matters: ChatDataScopeExpansion;
  names: ChatThreadNamesWrite;
};

/**
 * What a persisted message does to its running turn. A run's answer never
 * comes without what it shows, whether the turn ends with it or goes on in
 * another task, so one transaction stores both.
 */
type ChatTurnSettlement = {
  assistantMessageId: SafeId<"chatMessage">;
  execution: ChatTurnExecution;
} & (
  | {
      type: "ends-with-answer";
      outcome: ChatTurnOutcome;
      shown: ChatAnswerShown;
    }
  /** The answer is the turn's so far (`releaseChatTurnOnTx`). */
  | { type: "released-with-answer"; shown: ChatAnswerShown }
  /**
   * The turn ends on what the thread already stores, or on an empty answer.
   * The write that stored it recorded what it shows.
   */
  | {
      type: "ends-as-stored";
      failure: { code: ChatTurnFailureCode; retryable: boolean } | undefined;
      outcome: ChatTurnOutcome;
    }
);

/** What a persisted message's turn writes changed beyond the message. */
type ChatTurnWrites = {
  /** The awaiting assistant message an accepted turn superseded, as stored. */
  superseded: PersistableTerminalAssistantMessage | undefined;
  /** The turn this write released to another task. */
  released?: ReleasedChatTurn | undefined;
};

const NO_TURN_WRITES: ChatTurnWrites = { superseded: undefined };

/** Apply `settlement` to its turn, and say how it went. */
const settleOrReleaseOnTx = async ({
  pings,
  settlement,
  tx,
}: {
  pings: ChatRunPings;
  settlement: ChatTurnSettlement;
  tx: Transaction;
}): Promise<{
  result: "not-owned" | "settled" | "stop-requested";
  released: ReleasedChatTurn | undefined;
}> => {
  const { assistantMessageId, execution } = settlement;
  switch (settlement.type) {
    case "ends-with-answer":
      return {
        result: await settleChatTurnOnTx({
          assistantMessageId,
          execution,
          outcome: settlement.outcome,
          pings,
          tx,
        }),
        released: undefined,
      };
    case "ends-as-stored":
      return {
        result: await settleChatTurnOnTx({
          assistantMessageId,
          execution,
          failureCode: settlement.failure?.code,
          failureRetryable: settlement.failure?.retryable,
          outcome: settlement.outcome,
          pings,
          tx,
        }),
        released: undefined,
      };
    case "released-with-answer": {
      const released = await releaseChatTurnOnTx({
        assistantMessageId,
        execution,
        pings,
        tx,
      });
      return released.type === "released"
        ? { result: "settled", released: released.turn }
        : { result: released.type, released: undefined };
    }
    default:
      settlement satisfies never;
      return panic("Unhandled chat turn settlement");
  }
};

const applyChatTurnWritesOnTx = async ({
  acceptance,
  pings,
  settlement,
  tx,
}: {
  acceptance: ChatTurnAcceptance | undefined;
  pings: ChatRunPings;
  settlement: ChatTurnSettlement | undefined;
  tx: Transaction;
}): Promise<
  Result<ChatTurnWrites, ChatTurnStopRequestedError | ChatTurnNotOwnedError>
> => {
  const writes: ChatTurnWrites = { superseded: undefined };
  if (acceptance !== undefined) {
    // `openMessageWriteOnTx` reserved the slot, and holds the chat's row.
    const accepted = await insertChatTurnAcceptanceOnTx({
      acceptance,
      pings,
      tx,
    });
    switch (accepted.type) {
      case "accepted":
        writes.superseded = accepted.superseded;
        break;
      case "refused":
        return panic("Chat turn acceptance lost its reserved thread slot");
      case "thread-gone":
        return panic("Chat turn acceptance lost the chat it holds");
      default:
        accepted satisfies never;
        return panic("Unhandled chat turn acceptance");
    }
  }
  if (settlement === undefined) {
    return Result.ok(writes);
  }
  const { result: settled, released } = await settleOrReleaseOnTx({
    pings,
    settlement,
    tx,
  });
  switch (settled) {
    case "settled":
      return Result.ok({ ...writes, released });
    case "stop-requested":
      return Result.err(
        new ChatTurnStopRequestedError({
          message: "The user stopped the chat turn before it settled",
        }),
      );
    case "not-owned":
      return Result.err(
        new ChatTurnNotOwnedError({
          loss: "settled-elsewhere",
          message: "Another execution settled the chat turn first",
        }),
      );
    default:
      settled satisfies never;
      return panic(`Unhandled settlement: ${String(settled)}`);
  }
};

const applyChatDataScopeExpansionOnTx = async ({
  expansion,
  recordAuditEvent,
  threadId,
  tx,
  workspaceId,
}: {
  expansion: ChatDataScopeExpansion | undefined;
  recordAuditEvent: AuditRecorder;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<void> => {
  if (expansion === undefined || expansion.newWorkspaceIds.length === 0) {
    return;
  }
  await expandThreadDataScopeOnTx({
    ...expansion,
    recordAuditEvent,
    threadId,
    threadWorkspaceId: workspaceId,
    tx,
  });
};

/** The thread's names as a request read them, and what it adds. */
type ChatThreadNamesWrite = {
  added: ChatThreadNamesAdded;
  read: ChatThreadNamesRead;
};

/**
 * Records what a write's message shows, beside the message: the matters an
 * accepted message brings, or what a run's answer shows.
 */
const applyShownOnTx = async ({
  dataScopeExpansion,
  recordAuditEvent,
  threadId,
  turnSettlement,
  tx,
  workspaceId,
}: {
  dataScopeExpansion: ChatDataScopeExpansion | undefined;
  recordAuditEvent: AuditRecorder;
  threadId: SafeId<"chatThread">;
  turnSettlement: ChatTurnSettlement | undefined;
  tx: Transaction;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<void> => {
  const expansionTarget = { recordAuditEvent, threadId, tx, workspaceId };
  await applyChatDataScopeExpansionOnTx({
    ...expansionTarget,
    expansion: dataScopeExpansion,
  });
  switch (turnSettlement?.type) {
    case undefined:
    case "ends-as-stored":
      return;
    case "ends-with-answer":
    case "released-with-answer": {
      const { matters, names } = turnSettlement.shown;
      await applyChatDataScopeExpansionOnTx({
        ...expansionTarget,
        expansion: matters,
      });
      await recordChatThreadNamesOnTx({ ...names, threadId, tx });
      return;
    }
    default:
      turnSettlement satisfies never;
      panic("Unhandled chat turn settlement");
  }
};

const applyChatDataScopeRevisionOnTx = async ({
  keepsMatters,
  recordAuditEvent,
  revision,
  threadId,
  tx,
  workspaceId,
}: {
  /**
   * The thread holds kept messages (`chat_message_rewrites`), so the scope
   * only widens: the kept content still draws on every matter it did.
   */
  keepsMatters: boolean;
  recordAuditEvent: AuditRecorder;
  revision: ThreadDataScopeRevision | undefined;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<void> => {
  if (revision === undefined) {
    return;
  }
  await reviseThreadDataScopeOnTx({
    revision: keepsMatters ? { ...revision, leaving: [] } : revision,
    recordAuditEvent,
    threadId,
    threadWorkspaceId: workspaceId,
    tx,
  });
};

/** What a rewrite of the thread's history does before its message is written. */
const applyHistoryRewriteOnTx = async ({
  historyRewrite,
  persistencePlan,
  recordAuditEvent,
  threadId,
  tx,
  workspaceId,
}: {
  historyRewrite: HistoryRewrite | undefined;
  persistencePlan: MessagePersistencePlan;
  recordAuditEvent: AuditRecorder;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<void> => {
  await applyChatDataScopeRevisionOnTx({
    keepsMatters: historyRewrite?.holdsCopies === true,
    recordAuditEvent,
    revision: historyRewrite?.dataScopeRevision,
    threadId,
    tx,
    workspaceId,
  });
  await historyRewrite?.removeMessages();
  await reconcileChatCompactionChainOnTx({
    deletedMessageIds:
      historyRewrite === undefined ? [] : historyRewrite.removedMessageIds,
    persistencePlan,
    threadId,
    tx,
  });
};

/**
 * Whether storing this plan marks the thread as anonymized. A turn accepted in
 * anonymized send mode marks it even when it writes no message (a resend of an
 * already-persisted user message): readers gate raw-content reuse on that mark,
 * so it must not depend on which persistence plan the turn happened to take.
 */
const marksThreadAnonymized = ({
  acceptedSendMode = null,
  persistencePlan,
}: Pick<PersistMessageProps, "acceptedSendMode" | "persistencePlan">) =>
  shouldMarkThreadUsedAnonymization({
    messages: persistencePlan.type === "none" ? [] : [persistencePlan.message],
    sendMode: acceptedSendMode,
  });

type FenceMarkedContentOptions = Pick<
  PersistMessageProps,
  "acceptedSendMode" | "persistencePlan" | "threadId"
> & { tx: Transaction };

/**
 * A write that marks the thread as anonymized waits for the provider calls that
 * read its stored content. A transaction that locks the chat's row before the
 * write calls this first of all (`assertContentFenceBeforeChatRow`).
 */
const fenceMarkedContentOnTx = async ({
  threadId,
  tx,
  ...write
}: FenceMarkedContentOptions): Promise<void> => {
  if (marksThreadAnonymized(write)) {
    await lockThreadStoredContentTransitionOnTx(tx, threadId);
  }
};

type OpenMessageWriteOptions = FenceMarkedContentOptions &
  Pick<PersistMessageProps, "turnAcceptance" | "turnSettlement"> & {
    pings: ChatRunPings;
  };

/**
 * Opens a write of the thread's messages, before anything it stores: the
 * content fence, then the thread's row for a turn that starts or ends with
 * the write. A thread deleted meanwhile refuses a new turn as not found, and
 * took a running one with it, so that one's settlement is not its owner's.
 */
const openMessageWriteOnTx = async ({
  pings,
  threadId,
  turnAcceptance,
  turnSettlement,
  tx,
  ...write
}: OpenMessageWriteOptions): Promise<
  Result<void, HandlerError<404 | 409> | ChatTurnNotOwnedError>
> => {
  await fenceMarkedContentOnTx({ ...write, threadId, tx });
  if (
    turnSettlement !== undefined &&
    !(await lockChatThreadForTurnOnTx({ threadId, tx }))
  ) {
    return Result.err(
      new ChatTurnNotOwnedError({
        loss: "chat-gone",
        message: "The chat is gone, or no longer the sender's to write",
      }),
    );
  }
  if (turnAcceptance === undefined) {
    return Result.ok();
  }
  const reservation = await reserveChatTurnOnTx({ pings, threadId, tx });
  switch (reservation) {
    case "reserved":
      return Result.ok();
    case "thread-gone":
      return Result.err(chatThreadNotFound());
    case "turn-running":
      return Result.err(refuseChatTurn("turn-running"));
    default:
      reservation satisfies never;
      return panic("Unhandled chat turn reservation");
  }
};

const insertMessages = async ({
  acceptedSendMode,
  dataScopeExpansion,
  historyRewrite,
  persistencePlan,
  pings,
  recordAuditEvent,
  database,
  threadId,
  turnAcceptance,
  turnSettlement,
  userId,
  workspaceId,
}: InsertMessagesProps) => {
  const { message } = persistencePlan;
  const write = { acceptedSendMode, persistencePlan };

  return await withScopedResultTx(database, async (tx) => {
    const opened = await openMessageWriteOnTx({
      ...write,
      pings,
      threadId,
      turnAcceptance,
      turnSettlement,
      tx,
    });
    if (Result.isError(opened)) {
      return opened;
    }
    await applyShownOnTx({
      dataScopeExpansion,
      recordAuditEvent,
      threadId,
      turnSettlement,
      tx,
      workspaceId,
    });
    await applyHistoryRewriteOnTx({
      historyRewrite,
      persistencePlan,
      recordAuditEvent,
      threadId,
      tx,
      workspaceId,
    });
    const memoryEnabled = await isThreadMemoryEnabled({ tx, threadId, userId });
    await tx.insert(chatMessages).values([
      {
        id: message.id,
        threadId,
        workspaceId,
        userId,
        role: message.role,
        content: chatMessageContentFromMessage(message),
        memoryExtractionEligible:
          memoryEnabled &&
          persistencePlan.copyOf?.memoryExtractionEligible !== false,
      },
    ]);
    await tx
      .with(chatThreadSearchRepairMark(tx, threadId))
      .update(chatThreads)
      .set({
        updatedAt: new Date(),
        ...(marksThreadAnonymized(write) ? { usedAnonymization: true } : {}),
      })
      .where(eq(chatThreads.id, threadId));

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
      resourceId: message.id,
      workspaceId,
      metadata: { threadId, role: message.role },
    });
    return await applyChatTurnWritesOnTx({
      acceptance: turnAcceptance,
      pings,
      settlement: turnSettlement,
      tx,
    });
  });
};

/**
 * Brings the search documents of these chats up to their committed messages
 * and titles, and settles the marks. What it answers is telemetry only.
 */
export type FlushChatSearchRepairs = (
  threadIds: readonly SafeId<"chatThread">[],
) => Promise<unknown>;

export type PersistMessageProps = {
  acceptedSendMode?: ChatSendMode | null;
  /** The matters an accepted message brings. A settled answer states what it
   *  shows with its settlement. */
  dataScopeExpansion?: ChatDataScopeExpansion | undefined;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  turnAcceptance?: ChatTurnAcceptance | undefined;
  turnSettlement?: ChatTurnSettlement | undefined;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
  persistencePlan: MessagePersistencePlan;
  /** Refreshes the thread's search document once its messages changed. */
  flushSearchRepairs: FlushChatSearchRepairs;
};

export const persistMessage = async (props: PersistMessageProps) => {
  const result = await withChatRunPings(
    async (pings) =>
      await runPersistMessage({
        ...props,
        database: { safeDb: props.safeDb },
        pings,
      }),
  );
  // Acceleration only: a changed message committed its thread's search mark,
  // and the standing drain repairs whatever a lost flush leaves behind.
  if (Result.isOk(result) && props.persistencePlan.type !== "none") {
    afterCommit(() => {
      // recovered-by: search.repairProjections
      detached(
        async () =>
          props
            .flushSearchRepairs([props.threadId])
            .catch(
              createErrorCapture(
                handlerErrorContext("persistMessage.props_flushSearchRepairs"),
              ),
            ),
        "chat-message-persistence.flush-search-repairs",
      );
    });
  }
  return result;
};

type TerminalAssistantMessageProps = {
  outcome: ChatTurnOutcome;
  owningAssistantMessage: PersistableChatMessage | undefined;
  /** What the run produced; a failure before its first chunk produced nothing. */
  responseMessage: PersistableChatMessage | undefined;
};

/**
 * The one message a terminal turn writes. A continuation writes it over the
 * owning assistant row, so it keeps what the run did not reproduce
 * (`continueAnswer`).
 */
const toTerminalAssistantMessage = ({
  outcome,
  owningAssistantMessage,
  responseMessage,
}: TerminalAssistantMessageProps): PersistableTerminalAssistantMessage => {
  if (
    owningAssistantMessage !== undefined &&
    owningAssistantMessage.role !== "assistant"
  ) {
    panic("A terminal continuation owner must be an assistant message");
  }
  if (
    owningAssistantMessage !== undefined &&
    responseMessage !== undefined &&
    responseMessage.id !== owningAssistantMessage.id
  ) {
    panic("A continuation must persist under its owning message id");
  }
  const message = toPersistableChatMessage({
    id:
      responseMessage?.id ??
      owningAssistantMessage?.id ??
      createSafeId<"chatMessage">(),
    ...continueAnswer({ owning: owningAssistantMessage, run: responseMessage }),
    role: responseMessage?.role ?? "assistant",
    ...(owningAssistantMessage?.createdAt !== undefined
      ? { createdAt: owningAssistantMessage.createdAt }
      : {}),
  });
  return attachTerminalTurnOutcome({ message, turnOutcome: outcome });
};

/**
 * The terminal message as stored: approved calls the run left without a
 * result are closed once the turn stops for good, as unfinished or, for the
 * ones in `unstarted`, as never run.
 */
const settleTerminalAssistantMessage = (
  message: PersistableTerminalAssistantMessage,
  outcome: ChatTurnOutcome,
  unstarted: UnstartedApprovals,
): PersistableTerminalAssistantMessage =>
  attachTerminalTurnOutcome({
    message: toPersistableChatMessage({
      ...message,
      parts: settleOpenToolCallsForOutcome({
        outcome: outcome.type,
        parts: message.parts,
        unstarted,
      }),
    }),
    turnOutcome: outcome,
  });

type TerminalSettlement = {
  message: PersistableTerminalAssistantMessage;
  outcome: ChatTurnOutcome;
};

/**
 * The terminal message as its outcome stores it. A stopped turn closes every
 * call that can no longer run or be answered (`stoppedAssistantMessage`),
 * whether it waited on the user or ended mid-stream; any other outcome keeps
 * what the run produced under its settlement rules.
 */
const endTerminalAssistantMessage = (
  message: PersistableTerminalAssistantMessage,
  outcome: ChatTurnOutcome,
  unstarted: UnstartedApprovals,
): PersistableTerminalAssistantMessage =>
  isStoppedOutcome(outcome)
    ? stoppedAssistantMessage({ message, outcome, unstarted })
    : settleTerminalAssistantMessage(message, outcome, unstarted);

/**
 * What a turn stores once it ends: its own outcome, or the user's stop when
 * that committed first.
 */
const terminalSettlement = ({
  outcome,
  owningAssistantMessage,
  responseMessage,
  stopped,
  unstarted,
}: TerminalAssistantMessageProps & {
  stopped: boolean;
  /** The approvals whose calls the run knows never started. */
  unstarted: UnstartedApprovals;
}): TerminalSettlement => {
  const settledAs = stopped ? USER_STOP_OUTCOME : outcome;
  return {
    message: endTerminalAssistantMessage(
      toTerminalAssistantMessage({
        outcome: settledAs,
        owningAssistantMessage,
        responseMessage,
      }),
      settledAs,
      unstarted,
    ),
    outcome: settledAs,
  };
};

/**
 * Settle once as `outcome`; if the user's stop committed first, settle again
 * as the stop. The stop request never disappears once recorded, so the
 * second attempt cannot be refused for the same reason.
 */
const settleHonouringStop = async <T, E>(
  settle: (stopped: boolean) => Promise<Result<T, E>>,
): Promise<Result<T, E>> => {
  const settled = await settle(false);
  return Result.isError(settled) && ChatTurnStopRequestedError.is(settled.error)
    ? await settle(true)
    : settled;
};

const ANON_RESTORATION_CONFLICT_SINK = failureSink({
  event: "chat.anon_restoration_conflict",
  expected: [],
});

const mergeContinuationMetadata = ({
  owning,
  run,
}: {
  owning: ChatMessageMetadata | undefined;
  run: ChatMessageMetadata | undefined;
}): ChatMessageMetadata => {
  const merged: ChatMessageMetadata = { ...owning, ...run };
  if (
    owning?.anonRestorations !== undefined &&
    run?.anonRestorations !== undefined
  ) {
    const { conflicts, restorations } = mergeAnonRestorations(
      owning.anonRestorations,
      run.anonRestorations,
    );
    if (conflicts > 0) {
      observeFailure(
        new TelemetryError({
          message: "An anonymization placeholder named two originals",
        }),
        { sink: ANON_RESTORATION_CONFLICT_SINK },
      );
    }
    merged.anonRestorations = restorations;
  }
  if (owning?.usage !== undefined && run?.usage !== undefined) {
    const reasoningTokens =
      (owning.usage.completionTokensDetails?.reasoningTokens ?? 0) +
      (run.usage.completionTokensDetails?.reasoningTokens ?? 0);
    merged.usage = {
      completionTokens:
        owning.usage.completionTokens + run.usage.completionTokens,
      promptTokens: owning.usage.promptTokens + run.usage.promptTokens,
      totalTokens: owning.usage.totalTokens + run.usage.totalTokens,
      ...(owning.usage.completionTokensDetails === undefined &&
      run.usage.completionTokensDetails === undefined
        ? {}
        : { completionTokensDetails: { reasoningTokens } }),
    };
  }
  return merged;
};

/**
 * What an answer stores once a run went on with it: the owning parts when the
 * run produced none, and the owning metadata beneath the run's. Restoration
 * pairs accumulate because the owning text still needs the earlier ones, token
 * usage sums because the row now spans both runs, and the matters both runs
 * read join. How to read the stored refs comes with the stored parts: a run
 * brings its own refs whenever it brings parts, and none when it brings none.
 */
const continueAnswer = ({
  owning,
  run,
}: {
  /** The answer as stored before the run; absent when the run starts one. */
  owning: PersistableChatMessage | undefined;
  run: PersistableChatMessage | undefined;
}): Pick<PersistableChatMessage, "parts"> & {
  metadata: ChatMessageMetadata;
} => {
  const keepsOwningParts =
    owning !== undefined && (run === undefined || run.parts.length === 0);
  const {
    refContext: _oneRunsContext,
    refEncoding: mergedEncoding,
    ...metadata
  } = mergeContinuationMetadata({
    owning: owning?.metadata,
    run: run?.metadata,
  });
  const refContext = joinChatRefContexts(
    keepsOwningParts
      ? {
          ofParts: owning.metadata?.refContext,
          other: run?.metadata?.refContext,
        }
      : {
          ofParts: run?.metadata?.refContext,
          other: owning?.metadata?.refContext,
        },
  );
  const refEncoding = keepsOwningParts
    ? owning.metadata?.refEncoding
    : mergedEncoding;
  // A turn that ends before any run wrote, with nothing stored, ends on an
  // empty answer.
  const runParts = run === undefined ? [] : run.parts;
  return {
    metadata: {
      ...metadata,
      ...(refContext === undefined ? {} : { refContext }),
      ...(refEncoding === undefined ? {} : { refEncoding }),
    },
    parts: keepsOwningParts ? owning.parts : runParts,
  };
};

/**
 * Persist the assistant message and settle its durable execution owner in the
 * same transaction. The stream boundary resolves refs and computes accessible
 * data scope before calling this function; this boundary owns only durable
 * terminal state.
 */
export const finalizeAssistantTurn = async ({
  acceptedSendMode,
  existingIds,
  execution,
  outcome,
  owningAssistantMessage,
  recordAuditEvent,
  responseMessage,
  safeDb,
  shown,
  threadId,
  userId,
  workspaceId,
  flushSearchRepairs,
}: {
  acceptedSendMode: ChatSendMode | null;
  existingIds: Set<SafeId<"chatMessage">>;
  execution: ChatTurnExecution;
  outcome: ChatTurnOutcome;
  owningAssistantMessage?: PersistableChatMessage | undefined;
  recordAuditEvent: AuditRecorder;
  responseMessage: PersistableChatMessage;
  safeDb: SafeDb;
  shown: ChatAnswerShown;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
  flushSearchRepairs: FlushChatSearchRepairs;
}) => {
  const persistResult = await settleHonouringStop(async (stopped) => {
    // The run streamed: it may have started any approved call.
    const settlement = terminalSettlement({
      outcome,
      owningAssistantMessage,
      responseMessage,
      stopped,
      unstarted: NO_UNSTARTED_APPROVALS,
    });
    const persistencePlan = planAssistantFinishPersistence({
      existingIds,
      finishOutcome: settlement.outcome,
      message: settlement.message,
    });

    // A terminal stream always supplies an assistant message. Silently
    // accepting `none` would acknowledge the stream while leaving its durable
    // turn running forever.
    if (persistencePlan.type === "none") {
      panic("Assistant turn produced no persistence plan");
    }

    const persisted = await persistMessage({
      acceptedSendMode,
      persistencePlan,
      recordAuditEvent,
      safeDb,
      threadId,
      turnSettlement: {
        type: "ends-with-answer",
        assistantMessageId: settlement.message.id,
        execution,
        outcome: settlement.outcome,
        shown,
      },
      userId,
      workspaceId,
      flushSearchRepairs,
    });
    if (Result.isError(persisted)) {
      return Result.err(persisted.error);
    }
    return Result.ok({ persistencePlan, settlement });
  });
  if (Result.isError(persistResult)) {
    return Result.err(persistResult.error);
  }
  const { persistencePlan, settlement } = persistResult.value;
  reportStoredTurnDefects({
    continued: owningAssistantMessage,
    outcome: settlement.outcome.type,
    stored: toTerminalAssistantMessage({
      outcome: settlement.outcome,
      owningAssistantMessage,
      responseMessage,
    }),
  });
  return Result.ok({ outcome: settlement.outcome, persistencePlan });
};

/**
 * Reports what a run left that breaks the settlement rules, once the write
 * committed: the reports say a stored thread holds the defect, which a
 * failed write never made true. The turn itself still settles; its answer is
 * already streamed and belongs in the thread.
 */
const reportStoredTurnDefects = ({
  continued,
  outcome,
  stored,
}: {
  continued: PersistableChatMessage | undefined;
  outcome: ChatTurnOutcome["type"];
  stored: PersistableChatMessage;
}) => {
  const unsettled = findUnsettledToolCallsForOutcome({
    outcome,
    parts: stored.parts,
  });
  if (unsettled.length > 0) {
    captureError(
      new ChatTurnUnsettledToolCallError({
        message: "A settled chat turn stored a tool call without its result",
      }),
      handlerErrorContext("chat.storedTurn.unsettledToolCall", {
        outcome,
        tool_call_states: unsettled.map(({ state }) => state).join(","),
        unsettled_count: String(unsettled.length),
      }),
    );
  }
  const dropped =
    continued === undefined
      ? null
      : findDroppedParts({ continued: continued.parts, stored: stored.parts });
  if (dropped !== null) {
    captureError(
      new ChatTurnDroppedPartsError({
        message: "A continuation stored its message without earlier parts",
      }),
      handlerErrorContext("chat.storedTurn.droppedParts", {
        dropped_tool_calls: String(dropped.droppedToolCallIds.length),
        outcome,
        part_count_drop: String(dropped.partCountDrop),
      }),
    );
  }
};

type StoreTerminalAssistantTurnProps = {
  execution: ChatTurnExecution;
  flushSearchRepairs: PersistMessageProps["flushSearchRepairs"];
  failure?:
    | {
        code: ChatTurnFailureCode;
        retryable: boolean;
      }
    | undefined;
  outcome: ChatTurnOutcome;
  owningAssistantMessage?: PersistableChatMessage | undefined;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  /**
   * The approvals whose calls the run knows never started: its
   * continuation's answers while its production never began. The settled
   * message says those did not run; every other approved call without its
   * result may have.
   */
  unstarted: UnstartedApprovals;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

const storeTerminalAssistantTurn = async ({
  execution,
  flushSearchRepairs,
  failure,
  outcome,
  owningAssistantMessage,
  recordAuditEvent,
  safeDb,
  threadId,
  unstarted,
  userId,
  workspaceId,
}: StoreTerminalAssistantTurnProps) =>
  await settleHonouringStop(async (stopped) => {
    const settlement = terminalSettlement({
      outcome,
      owningAssistantMessage,
      responseMessage: undefined,
      stopped,
      unstarted,
    });
    return await persistMessage({
      flushSearchRepairs,
      persistencePlan:
        owningAssistantMessage === undefined
          ? { type: "insert", message: settlement.message }
          : {
              type: "update",
              messageId: settlement.message.id,
              message: settlement.message,
            },
      recordAuditEvent,
      safeDb,
      threadId,
      turnSettlement: {
        type: "ends-as-stored",
        assistantMessageId: settlement.message.id,
        execution,
        failure: stopped ? undefined : failure,
        outcome: settlement.outcome,
      },
      userId,
      workspaceId,
    });
  });

type PersistTerminalAssistantTurnProps = Omit<
  StoreTerminalAssistantTurnProps,
  "outcome"
> & {
  /** A turn awaits its member again only through `persistRestoredAwaitingTurn`. */
  outcome: Exclude<ChatTurnOutcome, { type: "awaiting-user" }>;
};

/** Store the turn's terminal outcome on its message. */
export const persistTerminalAssistantTurn = async (
  props: PersistTerminalAssistantTurnProps,
) => await storeTerminalAssistantTurn(props);

/**
 * Store the turn as awaiting its member again, on the checkpoint a
 * continuation resumed (`restore`). Only `ResumedAnswers` makes a restore, so
 * the page always hears that the answers it sent are no longer kept.
 */
export const persistRestoredAwaitingTurn = async (
  restore: CheckpointRestore,
  owner: Omit<
    StoreTerminalAssistantTurnProps,
    "failure" | "outcome" | "owningAssistantMessage" | "unstarted"
  >,
) =>
  await storeTerminalAssistantTurn({
    ...owner,
    outcome: { type: "awaiting-user", interaction: restore.interaction },
    owningAssistantMessage: restore.checkpoint,
    // A turn awaiting its member closes no approved call.
    unstarted: NO_UNSTARTED_APPROVALS,
  });

/**
 * Store a running turn's answer so far and release the turn to another task,
 * in one transaction (`releaseChatTurnOnTx`). The answer is stored as the
 * run left it: its calls still open, since the computer still runs them, and
 * no outcome, since the turn has not ended; the adopter continues it as a
 * continuation continues its owning message. Refused with
 * `ChatTurnStopRequestedError` once the member stopped the turn.
 */
export const releaseAssistantTurn = async ({
  execution,
  flushSearchRepairs,
  owningAssistantMessage,
  recordAuditEvent,
  responseMessage,
  safeDb,
  shown,
  threadId,
  userId,
  workspaceId,
}: Omit<
  PersistTerminalAssistantTurnProps,
  "failure" | "outcome" | "unstarted"
> & {
  /** The released run's message as it stands. */
  responseMessage: PersistableChatMessage;
  shown: ChatAnswerShown;
}) => {
  const answer = handedOverAssistantMessage({
    owningAssistantMessage,
    responseMessage,
  });
  const released = await persistMessage({
    flushSearchRepairs,
    persistencePlan:
      owningAssistantMessage === undefined
        ? { type: "insert", message: answer }
        : { type: "update", messageId: answer.id, message: answer },
    recordAuditEvent,
    safeDb,
    threadId,
    turnSettlement: {
      type: "released-with-answer",
      assistantMessageId: answer.id,
      execution,
      shown,
    },
    userId,
    workspaceId,
  });
  if (Result.isError(released)) {
    return Result.err(released.error);
  }
  return Result.ok(
    released.value.released ?? panic("A stored release names no released turn"),
  );
};

/**
 * The answer so far a released turn stores: the run's message over the
 * owning one, merged as a terminal continuation merges them, with no outcome
 * and nothing closed.
 */
const handedOverAssistantMessage = ({
  owningAssistantMessage,
  responseMessage,
}: {
  owningAssistantMessage: PersistableChatMessage | undefined;
  responseMessage: PersistableChatMessage;
}): PersistableChatMessage => {
  if (
    owningAssistantMessage !== undefined &&
    responseMessage.id !== owningAssistantMessage.id
  ) {
    panic("A continuation must persist under its owning message id");
  }
  // The outcome an owning message carries is how its earlier part ended (a
  // stop to ask the member); the released answer has none until it ends.
  const { metadata: merged, parts } = continueAnswer({
    owning: owningAssistantMessage,
    run: responseMessage,
  });
  const { turnOutcome: _turnOutcome, ...metadata } = merged;
  return toPersistableChatMessage({
    id: responseMessage.id,
    metadata,
    parts,
    role: "assistant",
    ...(owningAssistantMessage?.createdAt !== undefined
      ? { createdAt: owningAssistantMessage.createdAt }
      : {}),
  });
};

/**
 * A failure before the stream exists must still hydrate as the same terminal
 * assistant turn as a streamed RUN_ERROR. Insert an empty assistant for a new
 * user turn or update the continuation's owning assistant, and settle its owner
 * in the same transaction.
 */
export const persistFailedChatTurn = async ({
  code,
  error = "unknown",
  execution,
  flushSearchRepairs,
  recordAuditEvent,
  retryable,
  owningAssistantMessage,
  safeDb,
  threadId,
  unstarted,
  userId,
  workspaceId,
}: {
  code: ChatTurnFailureCode;
  /** What the turn tells the member; a failure nothing explained is unknown. */
  error?: AIErrorKind | undefined;
  execution: ChatTurnExecution;
  flushSearchRepairs: PersistMessageProps["flushSearchRepairs"];
  recordAuditEvent: AuditRecorder;
  retryable: boolean;
  owningAssistantMessage?: PersistableChatMessage | undefined;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  unstarted: UnstartedApprovals;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
}) => {
  const outcome = { type: "failed", error } as const;
  return await persistTerminalAssistantTurn({
    execution,
    failure: { code, retryable },
    flushSearchRepairs,
    outcome,
    owningAssistantMessage,
    recordAuditEvent,
    safeDb,
    threadId,
    unstarted,
    userId,
    workspaceId,
  });
};

/** Persist a pre-stream client disconnect as a reloadable terminal turn. */
export const persistInterruptedChatTurn = async ({
  execution,
  flushSearchRepairs,
  owningAssistantMessage,
  recordAuditEvent,
  safeDb,
  threadId,
  unstarted,
  userId,
  workspaceId,
}: Omit<PersistTerminalAssistantTurnProps, "failure" | "outcome">) =>
  await persistTerminalAssistantTurn({
    execution,
    flushSearchRepairs,
    outcome: { type: "interrupted", reason: "client-disconnected" },
    owningAssistantMessage,
    recordAuditEvent,
    safeDb,
    threadId,
    unstarted,
    userId,
    workspaceId,
  });

/** Persist a turn the user stopped before its provider call started. */
export const persistStoppedChatTurn = async (
  props: Omit<PersistTerminalAssistantTurnProps, "failure" | "outcome">,
) =>
  await persistTerminalAssistantTurn({ ...props, outcome: USER_STOP_OUTCOME });

/** What a rewrite does to the thread's history beside the message it stores. */
type HistoryRewrite = {
  dataScopeRevision: ThreadDataScopeRevision | undefined;
  kind: ChatMessageRewriteKind;
  /** Whether the thread holds kept messages once this rewrite is stored. */
  holdsCopies: boolean;
  /** Keeps what has to be kept, then removes the messages. */
  removeMessages: () => Promise<void>;
  removedMessageIds: readonly SafeId<"chatMessage">[];
};

const runPersistMessage = async ({
  acceptedSendMode = null,
  dataScopeExpansion,
  pings,
  recordAuditEvent,
  database,
  threadId,
  turnAcceptance,
  turnSettlement,
  userId,
  workspaceId,
  persistencePlan,
  historyRewrite,
}: Omit<PersistMessageProps, "safeDb"> & {
  /**
   * Its own transaction, or the caller's: there a refusal comes back as the
   * Result and the caller's transaction decides what it rolls back.
   */
  database: SafeDbOrTx;
  pings: ChatRunPings;
  historyRewrite?: HistoryRewrite | undefined;
}) => {
  const write = { acceptedSendMode, persistencePlan };
  if (persistencePlan.type === "insert") {
    return await insertMessages({
      acceptedSendMode,
      dataScopeExpansion,
      historyRewrite,
      persistencePlan,
      pings,
      recordAuditEvent,
      database,
      threadId,
      turnAcceptance,
      turnSettlement,
      userId,
      workspaceId,
    });
  }

  if (persistencePlan.type === "update") {
    return await withScopedResultTx(database, async (tx) => {
      const opened = await openMessageWriteOnTx({
        ...write,
        pings,
        threadId,
        turnAcceptance,
        turnSettlement,
        tx,
      });
      if (Result.isError(opened)) {
        return opened;
      }
      await applyShownOnTx({
        dataScopeExpansion,
        recordAuditEvent,
        threadId,
        turnSettlement,
        tx,
        workspaceId,
      });
      await applyHistoryRewriteOnTx({
        historyRewrite,
        persistencePlan,
        recordAuditEvent,
        threadId,
        tx,
        workspaceId,
      });

      const updatedMessageId = persistencePlan.messageId;
      const storedMessages = await changeStoredMessageContentOnTx({
        change: {
          type: "replace",
          columns: {
            role: persistencePlan.message.role,
            ...(historyRewrite?.kind === CHAT_MESSAGE_REWRITE_KIND.edit &&
              authorAfterEdit(userId)),
            ...(!(await isThreadMemoryEnabled({ tx, threadId, userId })) && {
              memoryExtractionEligible: false,
            }),
          },
          content: chatMessageContentFromMessage(persistencePlan.message),
          messageId: updatedMessageId,
          threadId,
        },
        tx,
      });
      const storedThreads = await tx
        .with(chatThreadSearchRepairMark(tx, threadId))
        .update(chatThreads)
        .set({
          updatedAt: new Date(),
          ...(marksThreadAnonymized(write) ? { usedAnonymization: true } : {}),
        })
        .where(eq(chatThreads.id, threadId))
        .returning({ id: chatThreads.id });

      // A thread deleted while its turn ran took the turn with it, and the
      // settlement refuses that turn.
      const turnWrites = await applyChatTurnWritesOnTx({
        acceptance: turnAcceptance,
        pings,
        settlement: turnSettlement,
        tx,
      });
      if (Result.isError(turnWrites)) {
        return turnWrites;
      }
      if (storedMessages.length === 0 || storedThreads.length === 0) {
        return panic("A held chat thread lost the message its turn updates");
      }
      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
        resourceId: updatedMessageId,
        workspaceId,
        metadata: { threadId, role: persistencePlan.message.role },
      });
      return turnWrites;
    });
  }

  persistencePlan satisfies { type: "none" };

  if (
    turnAcceptance === undefined &&
    turnSettlement === undefined &&
    !marksThreadAnonymized(write)
  ) {
    return Result.ok(NO_TURN_WRITES);
  }
  return await withScopedResultTx(database, async (tx) => {
    const opened = await openMessageWriteOnTx({
      ...write,
      pings,
      threadId,
      turnAcceptance,
      turnSettlement,
      tx,
    });
    if (Result.isError(opened)) {
      return opened;
    }
    await applyShownOnTx({
      dataScopeExpansion,
      recordAuditEvent,
      threadId,
      turnSettlement,
      tx,
      workspaceId,
    });
    if (marksThreadAnonymized(write)) {
      // audit: skip — thread-level turn bookkeeping. The sibling plans
      // leave the same chat_threads mark unaudited and audit the message
      // rows they write; this plan writes no message row.
      await tx
        .update(chatThreads)
        .set({ usedAnonymization: true })
        .where(eq(chatThreads.id, threadId));
    }
    return await applyChatTurnWritesOnTx({
      acceptance: turnAcceptance,
      pings,
      settlement: turnSettlement,
      tx,
    });
  });
};

/**
 * A write that settles no turn meets no settlement refusal: only
 * `applyChatTurnWritesOnTx` given a settlement answers with one.
 */
const withoutSettlementRefusal = <E>(
  error: E | ChatTurnStopRequestedError | ChatTurnNotOwnedError,
) =>
  ChatTurnStopRequestedError.is(error) || ChatTurnNotOwnedError.is(error)
    ? panic("A write that settles no turn was refused as a settlement")
    : error;

type PersistClaimedReplayMessageProps = Omit<
  PersistMessageProps,
  "turnSettlement"
> & {
  claim: ChatTurnExecutionClaim;
  /** The member's answer under their client's id, receipted on the claim. */
  command?: ChatCommand | undefined;
  persistencePlan: Extract<MessagePersistencePlan, { type: "update" }>;
  /** The interrupts the stored message answers (`validateMessage`). */
  answeredInterrupts: AnsweredInterrupts;
  /** The thread settings the answer carries, stored once it is claimed. */
  threadSettings: SendThreadSettings;
};

/**
 * Proof that accepting a continuation stored the member's answers to
 * `interruptIds`. Only `persistClaimedReplayMessage` makes one, once its
 * write committed, so no answer is named as kept before it is stored.
 */
class StoredContinuationAnswers {
  readonly #interruptIds: readonly string[];

  constructor(interruptIds: readonly string[]) {
    this.#interruptIds = interruptIds;
  }

  get interruptIds(): readonly string[] {
    return this.#interruptIds;
  }
}

export type { StoredContinuationAnswers };

/** What accepting a continuation claimed: its turn's execution and the
 *  answers it stored, or nothing when the turn no longer waited. */
type ClaimedReplay =
  | { answers: StoredContinuationAnswers; execution: ChatTurnExecution }
  | { answers: undefined; execution: null };

const NOT_CLAIMED = { answers: undefined, execution: null } as const;

/**
 * What a member's message does to the thread's history: `append` a new
 * message, which waits behind a turn waiting on the member and behind
 * queued messages (`admitMemberMessageOnTx`); or `rewrite` it, an edit or a
 * regeneration, which replaces the history a waiting turn belongs to.
 */
export const CHAT_MEMBER_MESSAGE_PLACEMENT = {
  append: "append",
  rewrite: "rewrite",
} as const;

type ChatMemberMessagePlacement =
  (typeof CHAT_MEMBER_MESSAGE_PLACEMENT)[keyof typeof CHAT_MEMBER_MESSAGE_PLACEMENT];

/**
 * Where a member's message goes in the thread: after its history, or in
 * place of a stored message (an edit, or a regeneration of its answer).
 */
type ChatMemberMessagePlacementOf =
  | { type: typeof CHAT_MEMBER_MESSAGE_PLACEMENT.append }
  | {
      type: typeof CHAT_MEMBER_MESSAGE_PLACEMENT.rewrite;
      kind: ChatMessageRewriteKind;
    };

type PersistAcceptedMessageWithClaimProps = Omit<
  PersistMessageProps,
  "turnSettlement"
> & {
  /** What a rewrite removes: every message after the one it replaces. */
  deleteMessageIds?: SafeId<"chatMessage">[];
  /** What a rewrite changes in the thread's matters, by the history it was
   *  planned on. */
  dataScopeRevision?: ThreadDataScopeRevision | undefined;
  /** Where the message goes in the thread; read for a member's own turn. */
  placement: ChatMemberMessagePlacementOf;
  /** The history the message's plan read: its persistence plan, deletions,
   *  and the run's model history. */
  plannedOnHistory: ChatHistorySnapshot;
  /** The context mode the message's plan read (personal context or not). */
  plannedContextMode: ChatThreadContextMode;
  /** How the caller's request names a refusal under the thread lock; an
   *  edit carries its own typed codes. */
  refuseTurn?: ((refusal: ChatTurnRefusal) => HandlerError<409>) | undefined;
  turnAcceptance: ChatTurnAcceptance;
  /** The member's command under their client's id, receipted on acceptance. */
  command?: ChatCommand | undefined;
  /** The thread settings the message carries, stored once it is accepted. */
  threadSettings: SendThreadSettings;
};

/** The claimed execution of an accepted message, with what accepting it
 *  superseded (see `ChatTurnWrites`). */
type AcceptedMessageClaim = ChatTurnWrites & {
  execution: ChatTurnExecution;
};

/** Why a send is not accepted: refused, or accepted by an earlier attempt. */
type AcceptanceRefusal = HandlerError<409> | ChatCommandReplayedError;

/** Refuses a send with `refusal`, or as the replay its command turns out to be. */
type RefuseAcceptance = (
  refusal: HandlerError<409>,
) => Promise<AcceptanceRefusal>;

/** How accepting a message ended under the thread lock. */
type AcceptedMessageClaimOutcome = Result<
  AcceptedMessageClaim,
  | HandlerError<404 | 409>
  | ChatCommandReplayedError
  | ServerStartedTurnPlaceChangedError
  | SafeDbError
>;

const CHAT_TURN_REFUSAL_MESSAGE = {
  "history-changed":
    "The chat changed while this message was being sent; send it again",
  "turn-running": "A chat turn is already running",
} as const satisfies Record<ChatTurnRefusal, string>;

const CHAT_TURN_REFUSAL_CODE = {
  "history-changed": CHAT_HISTORY_CHANGED_ERROR_CODE,
  "turn-running": CHAT_SEND_QUEUES_INSTEAD_CODE.turnRunning,
} as const satisfies Record<ChatTurnRefusal, string>;

export const refuseChatTurn = (refusal: ChatTurnRefusal): HandlerError<409> =>
  new HandlerError({
    status: 409,
    code: CHAT_TURN_REFUSAL_CODE[refusal],
    message: CHAT_TURN_REFUSAL_MESSAGE[refusal],
  });

/** Why a member's new message was refused for the queue's sake. */
const MEMBER_MESSAGE_REFUSAL = {
  "turn-awaiting-member": {
    code: CHAT_SEND_QUEUES_INSTEAD_CODE.turnAwaitingMember,
    message:
      "The chat waits on your answer; queue the message, or send a queued " +
      "message now to replace what it waits on",
  },
  "queued-ahead": {
    code: CHAT_SEND_QUEUES_INSTEAD_CODE.queuedAhead,
    message: "Messages are queued ahead of this one; queue it after them",
  },
} as const satisfies Record<
  Exclude<MemberMessageAdmission, "admitted">,
  { code: string; message: string }
>;

/** Refuse a member's new message the queue must take instead. */
export const memberMessageRefusal = (
  admission: Exclude<MemberMessageAdmission, "admitted">,
): HandlerError<409> =>
  new HandlerError({ status: 409, ...MEMBER_MESSAGE_REFUSAL[admission] });

/**
 * Lock-time acceptance found that the thread moved to a different run target,
 * or the approval limit was lowered, since a server-started turn was prepared.
 */
export class ServerStartedTurnPlaceChangedError extends TaggedError(
  "ServerStartedTurnPlaceChangedError",
)<{ readonly message: string }> {}

/** What a server-started turn names is no longer the server's to send. */
const serverStartedTurnNotDue = (): HandlerError<409> =>
  new HandlerError({
    status: 409,
    code: CHAT_QUEUE_ERROR_CODE.notDue,
    message: "The turn the server would start is no longer due",
  });

type RequireTurnPlaceOptions = {
  acceptance: ChatTurnAcceptance;
  /** The refusal of a member's send whose chat changed. */
  changed: HandlerError<409>;
  refuse: RefuseAcceptance;
  /** The thread as its lock holds it. */
  thread: LockedChatThread;
};

/**
 * Whether a new turn may still run where it was prepared to. One the server
 * starts must match the thread's place, or its message stays queued for the
 * drain to try again. A member's own keeps its place, and a level it took from
 * the thread stays within the thread's. Either stays within the organization's
 * limit.
 */
const requireTurnPlace = async ({
  acceptance: { placement, source },
  changed,
  refuse,
  thread: { approvalCeiling, runTarget },
}: RequireTurnPlaceOptions): Promise<
  Result<void, AcceptanceRefusal | ServerStartedTurnPlaceChangedError>
> => {
  const isMember = source.type === "member";
  if (!isMember && !source.placement.matchesThread(runTarget)) {
    return Result.err(
      new ServerStartedTurnPlaceChangedError({
        message:
          "The chat moved to a different place before the turn was accepted",
      }),
    );
  }
  if (
    placement === undefined ||
    (placement.isLevelWithin(runTarget) &&
      isApprovalModeWithin(placement.runTarget.approvals, approvalCeiling))
  ) {
    return Result.ok();
  }
  return Result.err(
    isMember
      ? await refuse(changed)
      : new ServerStartedTurnPlaceChangedError({
          message:
            "The approval limit was lowered before the turn was accepted",
        }),
  );
};

type TakePlannedThreadOnTxOptions = Pick<
  PersistAcceptedMessageWithClaimProps,
  "plannedContextMode" | "plannedOnHistory" | "turnAcceptance"
> & {
  pings: ChatRunPings;
  refuse: RefuseAcceptance;
  refuseTurn: (refusal: ChatTurnRefusal) => HandlerError<409>;
  tx: Transaction;
};

/**
 * Takes the thread lock for a new turn, while the thread is still the one its
 * send was planned on: its history, its context mode and what the turn may do.
 */
const takePlannedThreadOnTx = async ({
  pings,
  plannedContextMode,
  plannedOnHistory,
  refuse,
  refuseTurn,
  turnAcceptance,
  tx,
}: TakePlannedThreadOnTxOptions): Promise<
  Result<
    void,
    HandlerError<404> | AcceptanceRefusal | ServerStartedTurnPlaceChangedError
  >
> => {
  const { threadId } = turnAcceptance;
  const reservation = await reservePlannedChatTurnOnTx({
    history: plannedOnHistory,
    pings,
    threadId,
    tx,
  });
  if (reservation === "thread-gone") {
    return Result.err(chatThreadNotFound());
  }
  if (reservation !== "reserved") {
    return Result.err(await refuse(refuseTurn(reservation)));
  }
  const thread = await lockedChatThreadOnTx({ threadId, tx });
  if (thread === null) {
    return Result.err(chatThreadNotFound());
  }
  const changed = refuseTurn("history-changed");
  // The thread was shared, or stopped being shared, since the send read it: its
  // plan drew on a context the thread no longer allows.
  if (thread.contextMode !== plannedContextMode) {
    return Result.err(await refuse(changed));
  }
  return await requireTurnPlace({
    acceptance: turnAcceptance,
    changed,
    refuse,
    thread,
  });
};

type RefuseUnlessReceiptedOnTxOptions = Pick<
  PersistAcceptedMessageWithClaimProps,
  "command"
> & {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
};

/**
 * A retry that lost the race to its own first attempt is refused (the thread
 * changed, or its turn runs); the first attempt's receipt, committed before the
 * thread lock was released, says so.
 */
const refuseUnlessReceiptedOnTx =
  ({
    command,
    threadId,
    tx,
  }: RefuseUnlessReceiptedOnTxOptions): RefuseAcceptance =>
  async (refusal) =>
    (command === undefined
      ? undefined
      : await chatCommandReceiptOutcomeOnTx({ command, threadId, tx })) ??
    refusal;

type RewriteRefusalOnTxOptions = Pick<
  PersistAcceptedMessageWithClaimProps,
  "turnAcceptance"
> & {
  /** Undefined for a send that rewrites nothing. */
  keeping: Awaited<ReturnType<typeof chatRewriteKeepingOnTx>> | undefined;
  refuse: RefuseAcceptance;
  refuseTurn: (refusal: ChatTurnRefusal) => HandlerError<409>;
  removedMessages: number;
  tx: Transaction;
};

/**
 * Why a rewrite must wait, if it must. One that keeps an edit history (in a
 * shared thread, or one that already has it) waits for other people's unsettled
 * turn and for their queued messages, which were written after the history it
 * replaces. Copies for a legal hold never refuse the send.
 */
const rewriteRefusalOnTx = async ({
  keeping,
  refuse,
  refuseTurn,
  removedMessages,
  turnAcceptance: { threadId, userId },
  tx,
}: RewriteRefusalOnTxOptions): Promise<AcceptanceRefusal | undefined> => {
  if (keeping?.type !== "edit-history") {
    return undefined;
  }
  if (removedMessages > CHAT_MESSAGE_REWRITE_REMOVED_MAX) {
    return await refuse(rewriteTooLongError());
  }
  const waitsFor = await sharedRewriteWaitsForOnTx({ threadId, tx, userId });
  switch (waitsFor) {
    case "nothing":
      return undefined;
    case "others-turn":
      return await refuse(refuseTurn("turn-running"));
    case "others-queue":
      return await refuse(rewriteWhileOthersQueuedError());
    default:
      waitsFor satisfies never;
      return panic("Unhandled shared rewrite wait");
  }
};

/**
 * A member's own turn releases the thread's held queue: it is the member's
 * next word, so the queue waits behind it instead. A new message of theirs
 * must first be admitted: it never replaces a turn waiting on them, nor goes
 * ahead of messages queued before it. A queued message must be the due head
 * of an open gate, and leaves the queue in this transaction.
 */
const takeTurnSourceOnTx = async ({
  placement,
  source,
  threadId,
  tx,
  userMessageId,
}: {
  placement: ChatMemberMessagePlacement;
  source: ChatTurnSource;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userMessageId: SafeId<"chatMessage">;
}): Promise<
  "taken" | "not-due" | Exclude<MemberMessageAdmission, "admitted">
> => {
  switch (source.type) {
    case "member": {
      if (placement === CHAT_MEMBER_MESSAGE_PLACEMENT.rewrite) {
        await releaseChatQueueOnTx({ threadId, tx });
        return "taken";
      }
      const admission = await admitMemberMessageOnTx({
        messageId: userMessageId,
        threadId,
        tx,
      });
      return admission === "admitted" ? "taken" : admission;
    }
    case "queue":
      return await takeQueuedChatMessageOnTx({
        id: source.queuedMessageId,
        revision: source.revision,
        threadId,
        tx,
      });
    case "limit-resume":
      return await takeChatLimitResumeOnTx({
        failedTurnId: source.failedTurnId,
        threadId,
        tx,
      });
    default:
      source satisfies never;
      return panic("Unhandled chat turn source");
  }
};

const claimTurnSourceOnTx = async ({
  command,
  placement,
  source,
  threadId,
  tx,
  userMessageId,
}: {
  command: ChatCommand | undefined;
  placement: ChatMemberMessagePlacement;
  source: ChatTurnSource;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userMessageId: SafeId<"chatMessage">;
}): Promise<Result<void, HandlerError<409> | ChatCommandReplayedError>> => {
  const taken = await takeTurnSourceOnTx({
    placement,
    source,
    threadId,
    tx,
    userMessageId,
  });
  if (taken !== "taken" && command !== undefined) {
    const replayed = await chatCommandReceiptOutcomeOnTx({
      command,
      threadId,
      tx,
    });
    if (replayed !== undefined) {
      return Result.err(replayed);
    }
  }
  switch (taken) {
    case "taken":
      return Result.ok();
    case "not-due":
      return Result.err(serverStartedTurnNotDue());
    case "turn-awaiting-member":
    case "queued-ahead":
      return Result.err(memberMessageRefusal(taken));
    default:
      taken satisfies never;
      return panic("Unhandled turn source");
  }
};

/**
 * Persist the message a turn starts from (a user message, or an assistant
 * message whose question was answered again), create its durable turn, and
 * claim execution before releasing the thread lock. No other sender can observe and supersede
 * an accepted-but-unclaimed turn between these operations, and the history
 * the message was planned on is the thread's history when the lock is taken.
 */
export const persistAcceptedMessageWithClaim = async ({
  command,
  dataScopeRevision,
  deleteMessageIds = [],
  placement,
  plannedContextMode,
  plannedOnHistory,
  refuseTurn = refuseChatTurn,
  safeDb,
  threadSettings,
  turnAcceptance,
  ...persistenceProps
}: PersistAcceptedMessageWithClaimProps): Promise<
  Result<
    AcceptedMessageClaim,
    | HandlerError
    | ChatCommandReplayedError
    | ServerStartedTurnPlaceChangedError
    | SafeDbError
  >
> => {
  const result = await withChatRunPings(
    async (pings) =>
      await safeDb(async (tx): Promise<AcceptedMessageClaimOutcome> => {
        await fenceMarkedContentOnTx({ ...persistenceProps, tx });
        const refuse = refuseUnlessReceiptedOnTx({
          command,
          threadId: turnAcceptance.threadId,
          tx,
        });
        // What a rewrite keeps, decided under the thread lock before the
        // reservation, which supersedes a turn waiting on its sender.
        const rewrite =
          placement.type === CHAT_MEMBER_MESSAGE_PLACEMENT.rewrite
            ? {
                kind: placement.kind,
                keeping: await chatRewriteKeepingOnTx({
                  contextMode: plannedContextMode,
                  organizationId: turnAcceptance.organizationId,
                  threadId: turnAcceptance.threadId,
                  tx,
                }),
              }
            : undefined;
        const rewriteRefusal = await rewriteRefusalOnTx({
          keeping: rewrite?.keeping,
          refuse,
          refuseTurn,
          removedMessages: deleteMessageIds.length,
          turnAcceptance,
          tx,
        });
        if (rewriteRefusal !== undefined) {
          return Result.err(rewriteRefusal);
        }
        const thread = await takePlannedThreadOnTx({
          pings,
          plannedContextMode,
          plannedOnHistory,
          refuse,
          refuseTurn,
          turnAcceptance,
          tx,
        });
        if (Result.isError(thread)) {
          return thread;
        }
        const taken = await claimTurnSourceOnTx({
          command,
          placement: placement.type,
          source: turnAcceptance.source,
          threadId: turnAcceptance.threadId,
          tx,
          userMessageId: turnAcceptance.userMessageId,
        });
        if (Result.isError(taken)) {
          return taken;
        }
        const { recordAuditEvent, threadId, userId, workspaceId } =
          persistenceProps;
        // Before the message is stored: a send adopts only a thread that holds
        // none, and the message's own matters extend the adopted data scope.
        await applySendThreadSettingsOnTx({
          recordAuditEvent,
          settings: threadSettings,
          threadId,
          tx,
          userId,
          workspaceId,
        });
        const persistenceResult = await runPersistMessage({
          ...persistenceProps,
          pings,
          database: { tx },
          historyRewrite:
            rewrite === undefined
              ? undefined
              : {
                  dataScopeRevision,
                  kind: rewrite.kind,
                  holdsCopies:
                    rewrite.keeping.type !== "nothing" ||
                    rewrite.keeping.holdsCopies,
                  removedMessageIds: deleteMessageIds,
                  // Kept before anything is replaced or removed, as it stood.
                  removeMessages: async () => {
                    await keepChatMessageRewriteOnTx({
                      editorUserId: userId,
                      keeping: rewrite.keeping,
                      kind: rewrite.kind,
                      recordAuditEvent,
                      removedMessageIds: deleteMessageIds,
                      replacedMessageId: turnAcceptance.userMessageId,
                      threadId,
                      tx,
                      workspaceId,
                    });
                    if (deleteMessageIds.length === 0) {
                      return;
                    }
                    await tx
                      .delete(chatMessages)
                      .where(
                        and(
                          eq(chatMessages.threadId, threadId),
                          inArray(chatMessages.id, deleteMessageIds),
                        ),
                      );
                    // One truncation is one audit group: the deletions are
                    // recorded together so they share a single groupId.
                    await recordAuditEvent(
                      tx,
                      deleteMessageIds.map((deletedMessageId) => ({
                        action: AUDIT_ACTION.DELETE,
                        resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
                        resourceId: deletedMessageId,
                        workspaceId,
                        metadata: { threadId, reason: "truncate_for_replay" },
                      })),
                    );
                  },
                },
          turnAcceptance,
        });
        if (Result.isError(persistenceResult)) {
          // Its only refusal is the turn acceptance the reservation above
          // already holds: a turn that runs.
          const persistenceError = withoutSettlementRefusal(
            persistenceResult.error,
          );
          // Nothing this send wrote may stay behind it.
          return abortTransaction(
            persistenceError instanceof HandlerError
              ? refuseTurn("turn-running")
              : persistenceError,
          );
        }

        const execution = await claimChatTurnForExecutionOnTx({
          acceptedTurnId: turnAcceptance.id,
          incomingMessageId: turnAcceptance.userMessageId,
          incomingMessageRole: "user",
          organizationId: turnAcceptance.organizationId,
          pings,
          threadId: turnAcceptance.threadId,
          tx,
          userId: turnAcceptance.userId,
          workspaceId: turnAcceptance.workspaceId,
        });
        if (execution === null || typeof execution === "string") {
          panic("Newly accepted chat turn lost execution ownership");
        }
        if (command !== undefined) {
          await insertChatCommandReceiptOnTx({
            command,
            organizationId: turnAcceptance.organizationId,
            threadId: turnAcceptance.threadId,
            turnId: execution.id,
            tx,
            userId: turnAcceptance.userId,
          });
        }
        return Result.ok({
          execution,
          superseded: persistenceResult.value.superseded,
        });
      }),
  );
  if (Result.isError(result)) {
    // A receipt id held elsewhere aborts the transaction by throwing.
    return Result.err(transactionAbortError(result.error));
  }
  if (Result.isError(result.value)) {
    return Result.err(result.value.error);
  }
  afterCommit(() => {
    // recovered-by: search.repairProjections
    detached(
      async () =>
        persistenceProps
          .flushSearchRepairs([persistenceProps.threadId])
          .catch(
            createErrorCapture(
              handlerErrorContext(
                "persistAcceptedMessageWithClaim.persistenceProps_flushSearchRepairs",
              ),
            ),
          ),
      "chat-message-persistence.flush-search-repairs",
    );
  });
  return Result.ok(result.value.value);
};

const unclaimedTurnError = (
  reason: "thread-gone" | "level-changed",
): HandlerError<404 | 409> => {
  switch (reason) {
    case "thread-gone":
      return chatThreadNotFound();
    case "level-changed":
      return refuseChatTurn("history-changed");
    default:
      reason satisfies never;
      return panic("Unhandled unclaimed chat turn");
  }
};

type ClaimStoredMessageTurnProps = Omit<
  PersistMessageProps,
  "persistencePlan" | "turnAcceptance" | "turnSettlement"
> & {
  claim: ChatTurnExecutionClaim;
  persistencePlan: Extract<MessagePersistencePlan, { type: "none" }>;
  /** The thread settings the request carries, stored once it is claimed. */
  threadSettings: SendThreadSettings;
};

/** Claim the turn of a message the thread already stores; null when the turn
 *  is not the request's to run, a refusal when the thread was deleted. */
export const claimStoredMessageTurn = async ({
  claim,
  safeDb,
  threadSettings,
  ...persistenceProps
}: ClaimStoredMessageTurnProps): Promise<
  Result<ChatTurnExecution | null, HandlerError | SafeDbError>
> => {
  const { recordAuditEvent, threadId, userId, workspaceId } = persistenceProps;
  const claimed = await withClaimedChatTurnExecution({
    beforeClaim: async (tx) =>
      await fenceMarkedContentOnTx({ ...persistenceProps, tx }),
    claim,
    mutate: async ({ pings, tx }) => {
      const persisted = await runPersistMessage({
        ...persistenceProps,
        pings,
        database: { tx },
      });
      if (Result.isError(persisted)) {
        return Result.err(withoutSettlementRefusal(persisted.error));
      }
      await applySendThreadSettingsOnTx({
        recordAuditEvent,
        settings: threadSettings,
        threadId,
        tx,
        userId,
        workspaceId,
      });
      return Result.ok();
    },
    safeDb,
  });
  if (Result.isError(claimed)) {
    return Result.err(claimed.error);
  }
  if (typeof claimed.value === "string") {
    return Result.err(unclaimedTurnError(claimed.value));
  }
  return Result.ok(claimed.value?.execution ?? null);
};

/**
 * Claim an interactive replay and mutate its existing assistant message on one
 * transaction. `withClaimedChatTurnExecution` never invokes the mutation for a
 * stale or duplicate claim, so truncation cannot race turn ownership.
 */
export const persistClaimedReplayMessage = async ({
  claim,
  command,
  answeredInterrupts,
  safeDb,
  threadSettings,
  ...persistenceProps
}: PersistClaimedReplayMessageProps): Promise<
  Result<ClaimedReplay, HandlerError | ChatCommandReplayedError | SafeDbError>
> => {
  const result = await withClaimedChatTurnExecution({
    beforeClaim: async (tx) =>
      await fenceMarkedContentOnTx({ ...persistenceProps, tx }),
    claim,
    safeDb,
    mutate: async ({ execution, pings, tx }) => {
      const persistenceResult = await runPersistMessage({
        ...persistenceProps,
        pings,
        database: { tx },
      });
      if (Result.isError(persistenceResult)) {
        return Result.err(withoutSettlementRefusal(persistenceResult.error));
      }
      await applySendThreadSettingsOnTx({
        recordAuditEvent: persistenceProps.recordAuditEvent,
        settings: threadSettings,
        threadId: persistenceProps.threadId,
        tx,
        userId: persistenceProps.userId,
        workspaceId: persistenceProps.workspaceId,
      });
      if (command !== undefined) {
        await insertChatCommandReceiptOnTx({
          command,
          organizationId: claim.organizationId,
          threadId: claim.threadId,
          turnId: execution.id,
          tx,
          userId: claim.userId,
        });
      }
      return Result.ok();
    },
  });
  if (Result.isError(result)) {
    return Result.err(result.error);
  }
  if (typeof result.value === "string") {
    return Result.err(unclaimedTurnError(result.value));
  }
  if (result.value === null) {
    // The turn no longer waits: when this answer's own first attempt took
    // it, its receipt says so.
    if (command === undefined) {
      return Result.ok(NOT_CLAIMED);
    }
    const receipted = await readChatCommandReceiptOutcome({
      command,
      safeDb,
      threadId: claim.threadId,
    });
    if (Result.isError(receipted)) {
      return Result.err(receipted.error);
    }
    return receipted.value === undefined
      ? Result.ok(NOT_CLAIMED)
      : Result.err(receipted.value);
  }
  afterCommit(() => {
    // recovered-by: search.repairProjections
    detached(
      async () =>
        persistenceProps
          .flushSearchRepairs([persistenceProps.threadId])
          .catch(
            createErrorCapture(
              handlerErrorContext(
                "persistClaimedReplayMessage.persistenceProps_flushSearchRepairs",
              ),
            ),
          ),
      "chat-message-persistence.flush-search-repairs",
    );
  });
  return Result.ok({
    answers: new StoredContinuationAnswers(answeredInterrupts.interruptIds),
    execution: result.value.execution,
  });
};
