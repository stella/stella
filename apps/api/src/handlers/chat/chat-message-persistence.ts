import { panic, Result } from "better-result";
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
import {
  CHAT_MESSAGE_REWRITE_REMOVED_MAX,
  type ChatMessageRewriteKind,
  type ChatThreadContextMode,
} from "@stll/api-contract/chat-thread-shares";

import {
  type SafeDb,
  type SafeDbError,
  transactionAbortError,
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
  canAcceptChatTurnOnTx,
  ChatTurnNotOwnedError,
  ChatTurnStopRequestedError,
  claimChatTurnForExecutionOnTx,
  cutShortAssistantMessage,
  insertChatTurnAcceptanceOnTx,
  releaseChatTurnOnTx,
  reservePlannedChatTurnOnTx,
  settleChatTurnOnTx,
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
  isCutShortOutcome,
  NO_UNSTARTED_APPROVALS,
  settleOpenToolCallsForOutcome,
} from "@/api/handlers/chat/chat-turn-settlement";
import type { UnstartedApprovals } from "@/api/handlers/chat/chat-turn-settlement";
import type { ChatTurnFailureCode } from "@/api/handlers/chat/chat-turn-state";
import type { ChatHistorySnapshot } from "@/api/handlers/chat/history-window";
import { planAssistantFinishPersistence } from "@/api/handlers/chat/persist-message";
import type { MessagePersistencePlan } from "@/api/handlers/chat/persist-message";
import { reconcileChatCompactionChainOnTx } from "@/api/handlers/chat/persistent-compaction";
import type { CheckpointRestore } from "@/api/handlers/chat/resumed-answers";
import { shouldMarkThreadUsedAnonymization } from "@/api/handlers/chat/thread-anonymization";
import { lockedChatThreadContextModeOnTx } from "@/api/handlers/chat/thread-shares/access";
import {
  keepChatMessageRewriteOnTx,
  rewriteKeepsHistoryOnTx,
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
  replaceThreadDataScopeOnTx,
} from "@/api/lib/chat/data-scope";
import {
  type ChatThreadNamesAdded,
  type ChatThreadNamesRead,
  recordChatThreadNamesOnTx,
} from "@/api/lib/chat/thread-names";
import { lockThreadStoredContentTransitionOnTx } from "@/api/lib/chat/thread-stored-content-egress";
import { takeChatLimitResumeOnTx } from "@/api/lib/db/chat-limit-resume";
import {
  admitMemberMessageOnTx,
  type MemberMessageAdmission,
  releaseChatQueueOnTx,
  takeQueuedChatMessageOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { HandlerError, TelemetryError } from "@/api/lib/errors/tagged-errors";
import { isThreadMemoryEnabled } from "@/api/lib/memory/memory-access";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { upsertChatThreadSearchDocument } from "@/api/lib/search/index-chat";

type InsertMessagesProps = {
  acceptedSendMode: ChatSendMode | null;
  dataScopeExpansion?: ChatDataScopeExpansion | undefined;
  threadNames?: ChatThreadNamesWrite | undefined;
  messages: PersistableChatMessage[];
  pings: ChatRunPings;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  turnAcceptance?: ChatTurnAcceptance | undefined;
  turnSettlement?: ChatTurnSettlement | undefined;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

export type ChatDataScopeExpansion = {
  newWorkspaceIds: readonly SafeId<"workspace">[];
};

type ChatDataScopeReplacement = {
  newDataWorkspaceIds: readonly SafeId<"workspace">[];
  observedDataWorkspaceIds: readonly SafeId<"workspace">[];
};

/**
 * What a persisted message does to its running turn: settles it with an
 * outcome, or releases it to another task with the message as its answer so
 * far (`releaseChatTurnOnTx`).
 */
type ChatTurnSettlement =
  | {
      kind: "outcome";
      assistantMessageId: SafeId<"chatMessage"> | null;
      execution: ChatTurnExecution;
      failureCode?: ChatTurnFailureCode | undefined;
      failureRetryable?: boolean | undefined;
      outcome: ChatTurnOutcome;
    }
  | {
      kind: "release";
      assistantMessageId: SafeId<"chatMessage">;
      execution: ChatTurnExecution;
    };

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
  switch (settlement.kind) {
    case "outcome":
      return {
        result: await settleChatTurnOnTx({
          assistantMessageId: settlement.assistantMessageId,
          execution: settlement.execution,
          failureCode: settlement.failureCode,
          failureRetryable: settlement.failureRetryable,
          outcome: settlement.outcome,
          pings,
          tx,
        }),
        released: undefined,
      };
    case "release": {
      const released = await releaseChatTurnOnTx({
        assistantMessageId: settlement.assistantMessageId,
        execution: settlement.execution,
        pings,
        tx,
      });
      return released.type === "released"
        ? { result: "settled", released: released.turn }
        : { result: released.type, released: undefined };
    }
    default:
      settlement satisfies never;
      return panic("Unhandled chat turn settlement kind");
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
}): Promise<ChatTurnWrites> => {
  const accepted =
    acceptance === undefined
      ? undefined
      : await insertChatTurnAcceptanceOnTx({ acceptance, pings, tx });
  if (accepted?.type === "refused") {
    panic("Chat turn acceptance lost its reserved thread slot");
  }
  const writes = { superseded: accepted?.superseded };
  if (settlement === undefined) {
    return writes;
  }
  const { result: settled, released } = await settleOrReleaseOnTx({
    pings,
    settlement,
    tx,
  });
  switch (settled) {
    case "settled":
      return { ...writes, released };
    case "stop-requested":
      throw new ChatTurnStopRequestedError({
        message: "The user stopped the chat turn before it settled",
      });
    case "not-owned":
      throw new ChatTurnNotOwnedError({
        message: "Another execution settled the chat turn first",
      });
    default:
      settled satisfies never;
      return panic(`Unhandled settlement: ${String(settled)}`);
  }
};

const reserveChatTurnAcceptanceOnTx = async ({
  acceptance,
  pings,
  tx,
}: {
  acceptance: ChatTurnAcceptance | undefined;
  pings: ChatRunPings;
  tx: Transaction;
}): Promise<boolean> =>
  acceptance === undefined ||
  (await canAcceptChatTurnOnTx({
    pings,
    threadId: acceptance.threadId,
    tx,
  }));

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
export type ChatThreadNamesWrite = {
  added: ChatThreadNamesAdded;
  read: ChatThreadNamesRead;
};

/**
 * Appends the names a write's messages add to the thread, beside those
 * messages, so a later request never reads fewer names than the thread shows.
 */
const applyThreadNamesOnTx = async ({
  names,
  threadId,
  tx,
}: {
  names: ChatThreadNamesWrite | undefined;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  if (names === undefined) {
    return;
  }
  await recordChatThreadNamesOnTx({ ...names, threadId, tx });
};

const applyChatDataScopeReplacementOnTx = async ({
  keepsHistory,
  recordAuditEvent,
  replacement,
  threadId,
  tx,
  workspaceId,
}: {
  /**
   * The rewrite keeps what it replaces (`chat_message_rewrites`), so the
   * scope only widens: the kept content still draws on every matter it did.
   */
  keepsHistory: boolean;
  recordAuditEvent: AuditRecorder;
  replacement: ChatDataScopeReplacement | undefined;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<void> => {
  if (replacement === undefined) {
    return;
  }
  if (keepsHistory) {
    await expandThreadDataScopeOnTx({
      newWorkspaceIds: replacement.newDataWorkspaceIds,
      recordAuditEvent,
      threadId,
      threadWorkspaceId: workspaceId,
      tx,
    });
    return;
  }
  await replaceThreadDataScopeOnTx({
    ...replacement,
    recordAuditEvent,
    threadId,
    threadWorkspaceId: workspaceId,
    tx,
  });
};

const insertMessages = async ({
  acceptedSendMode,
  dataScopeExpansion,
  threadNames,
  messages,
  pings,
  recordAuditEvent,
  safeDb,
  threadId,
  turnAcceptance,
  turnSettlement,
  userId,
  workspaceId,
}: InsertMessagesProps): Promise<
  Result<ChatTurnWrites, HandlerError<409> | SafeDbError>
> => {
  if (messages.length === 0) {
    return Result.ok(NO_TURN_WRITES);
  }

  const marksUsedAnonymization = shouldMarkThreadUsedAnonymization({
    messages,
    sendMode: acceptedSendMode,
  });

  const insertResult = await safeDb(async (tx) => {
    if (marksUsedAnonymization) {
      await lockThreadStoredContentTransitionOnTx(tx, threadId);
    }
    if (
      !(await reserveChatTurnAcceptanceOnTx({
        acceptance: turnAcceptance,
        pings,
        tx,
      }))
    ) {
      return false;
    }
    await applyChatDataScopeExpansionOnTx({
      expansion: dataScopeExpansion,
      recordAuditEvent,
      threadId,
      tx,
      workspaceId,
    });
    await applyThreadNamesOnTx({ names: threadNames, threadId, tx });
    const memoryEnabled = await isThreadMemoryEnabled({ tx, threadId, userId });
    await tx.insert(chatMessages).values(
      messages.map((persistedMessage) => ({
        id: persistedMessage.id,
        threadId,
        workspaceId,
        userId,
        role: persistedMessage.role,
        content: chatMessageContentFromMessage(persistedMessage),
        memoryExtractionEligible: memoryEnabled,
      })),
    );
    await tx
      .update(chatThreads)
      .set({
        updatedAt: new Date(),
        ...(marksUsedAnonymization ? { usedAnonymization: true } : {}),
      })
      .where(eq(chatThreads.id, threadId));

    await recordAuditEvent(
      tx,
      messages.map((persistedMessage) => ({
        action: AUDIT_ACTION.CREATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
        resourceId: persistedMessage.id,
        workspaceId,
        metadata: { threadId, role: persistedMessage.role },
      })),
    );
    return await applyChatTurnWritesOnTx({
      acceptance: turnAcceptance,
      pings,
      settlement: turnSettlement,
      tx,
    });
  });

  return insertResult.andThen((inserted) =>
    inserted !== false
      ? Result.ok(inserted)
      : Result.err(
          new HandlerError({
            status: 409,
            message: "A chat turn is already running",
          }),
        ),
  );
};

export type PersistMessageProps = {
  acceptedSendMode?: ChatSendMode | null;
  dataScopeExpansion?: ChatDataScopeExpansion | undefined;
  /** The names this write's messages add to the thread. */
  threadNames?: ChatThreadNamesWrite | undefined;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  turnAcceptance?: ChatTurnAcceptance | undefined;
  turnSettlement?: ChatTurnSettlement | undefined;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
  persistencePlan: MessagePersistencePlan;
  deleteMessageIds?: SafeId<"chatMessage">[];
  dataScopeReplacement?: ChatDataScopeReplacement | undefined;
  /** Refreshes the thread's search document once its messages changed. */
  indexThread: typeof upsertChatThreadSearchDocument;
};

export const persistMessage = async (props: PersistMessageProps) => {
  const result = await withChatRunPings(
    async (pings) => await runPersistMessage({ ...props, pings }),
  );
  // Refresh the thread's global-search document whenever its messages
  // actually changed. Fire-and-forget: indexing must never block or
  // fail a chat turn.
  if (Result.isOk(result) && props.persistencePlan.type !== "none") {
    detached(
      async () =>
        props
          .indexThread(props.threadId)
          .catch(
            createErrorCapture(
              handlerErrorContext("persistMessage.props_indexThread"),
            ),
          ),
      "chat-message-persistence.index-thread",
    );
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
 * owning assistant row, so it keeps what the run did not reproduce: the owning
 * parts when the run produced none, and the owning metadata beneath the run's.
 * Restoration pairs accumulate because the owning text still needs the earlier
 * ones; token usage sums because the row now spans both runs.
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
  // A run that failed before its first chunk produced no parts; the owning
  // message keeps the ones it already had.
  const runProducedParts =
    responseMessage !== undefined && responseMessage.parts.length > 0;
  const owningParts =
    owningAssistantMessage === undefined ? [] : owningAssistantMessage.parts;
  const message = toPersistableChatMessage({
    id:
      responseMessage?.id ??
      owningAssistantMessage?.id ??
      createSafeId<"chatMessage">(),
    metadata: mergeContinuationMetadata({
      owning: owningAssistantMessage?.metadata,
      run: responseMessage?.metadata,
    }),
    parts: runProducedParts ? responseMessage.parts : owningParts,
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

/** A finished turn as stored: how its message was written, and as what. */
type FinalizedTurn = {
  persistencePlan: Exclude<MessagePersistencePlan, { type: "none" }>;
  settlement: TerminalSettlement;
};

/**
 * The terminal message as its outcome stores it. A cut-short turn closes
 * every call that can no longer run or be answered
 * (`cutShortAssistantMessage`), whether it waited on the user or was cut off
 * mid-stream; any other outcome keeps what the run produced under its
 * settlement rules.
 */
const endTerminalAssistantMessage = (
  message: PersistableTerminalAssistantMessage,
  outcome: ChatTurnOutcome,
  unstarted: UnstartedApprovals,
): PersistableTerminalAssistantMessage =>
  isCutShortOutcome(outcome)
    ? cutShortAssistantMessage({ message, outcome, unstarted })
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

const isStopRequested = (error: { cause?: unknown }): boolean =>
  ChatTurnStopRequestedError.is(error.cause);

/**
 * Settle once as `outcome`; if the user's stop committed first, settle again
 * as the stop. The stop request never disappears once recorded, so the
 * second attempt cannot be refused for the same reason.
 */
const settleHonouringStop = async <T, E extends { cause?: unknown }>(
  settle: (stopped: boolean) => Promise<Result<T, E>>,
): Promise<Result<T, E>> => {
  const settled = await settle(false);
  return Result.isError(settled) && isStopRequested(settled.error)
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
 * Persist the assistant message and settle its durable execution owner in the
 * same transaction. The stream boundary resolves refs and computes accessible
 * data scope before calling this function; this boundary owns only durable
 * terminal state.
 */
export const finalizeAssistantTurn = async ({
  acceptedSendMode,
  dataScopeExpansion,
  threadNames,
  existingIds,
  execution,
  outcome,
  owningAssistantMessage,
  recordAuditEvent,
  responseMessage,
  safeDb,
  threadId,
  userId,
  workspaceId,
  indexThread,
}: {
  acceptedSendMode: ChatSendMode | null;
  dataScopeExpansion?: ChatDataScopeExpansion | undefined;
  /** The names the assistant message adds to the thread. */
  threadNames: ChatThreadNamesWrite;
  existingIds: Set<SafeId<"chatMessage">>;
  execution: ChatTurnExecution;
  outcome: ChatTurnOutcome;
  owningAssistantMessage?: PersistableChatMessage | undefined;
  recordAuditEvent: AuditRecorder;
  responseMessage: PersistableChatMessage;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
  indexThread: typeof upsertChatThreadSearchDocument;
}) => {
  const persistResult = await settleHonouringStop(
    async (
      stopped,
    ): Promise<Result<FinalizedTurn, HandlerError<409> | SafeDbError>> => {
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
        dataScopeExpansion,
        threadNames,
        persistencePlan,
        recordAuditEvent,
        safeDb,
        threadId,
        turnSettlement: {
          kind: "outcome",
          assistantMessageId: settlement.message.id,
          execution,
          outcome: settlement.outcome,
        },
        userId,
        workspaceId,
        indexThread,
      });
      if (Result.isError(persisted)) {
        return Result.err(persisted.error);
      }
      return Result.ok({ persistencePlan, settlement });
    },
  );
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
  indexThread: PersistMessageProps["indexThread"];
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
  indexThread,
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
      indexThread,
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
        kind: "outcome",
        assistantMessageId: settlement.message.id,
        execution,
        ...(failure === undefined || stopped
          ? {}
          : {
              failureCode: failure.code,
              failureRetryable: failure.retryable,
            }),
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

/** How a turn released to another task was stored. */
type HandedOverChatTurn =
  | { type: "handed-over"; turn: ReleasedChatTurn }
  /** The member's stop committed first: the answer so far ends the turn. */
  | { type: "stopped"; outcome: ChatTurnOutcome };

/**
 * Store a running turn's answer so far and release the turn to another task,
 * in one transaction (`releaseChatTurnOnTx`). The answer is stored as the
 * run left it: its calls still open, since the computer still runs them, and
 * no outcome, since the turn has not ended; the adopter continues it as a
 * continuation continues its owning message. A stop the member made first
 * ends the turn as that stop instead, as any settlement does.
 */
export const persistHandedOverChatTurn = async ({
  execution,
  indexThread,
  owningAssistantMessage,
  recordAuditEvent,
  responseMessage,
  safeDb,
  threadId,
  userId,
  workspaceId,
}: Omit<
  PersistTerminalAssistantTurnProps,
  "failure" | "outcome" | "unstarted"
> & {
  /** The released run's message as it stands. */
  responseMessage: PersistableChatMessage;
}): Promise<Result<HandedOverChatTurn, HandlerError<409> | SafeDbError>> => {
  const planOf = (message: PersistableChatMessage) =>
    owningAssistantMessage === undefined
      ? ({ type: "insert", message } as const)
      : ({ type: "update", messageId: message.id, message } as const);
  return await settleHonouringStop(async (stopped) => {
    if (stopped) {
      const settlement = terminalSettlement({
        outcome: USER_STOP_OUTCOME,
        owningAssistantMessage,
        responseMessage,
        stopped,
        unstarted: NO_UNSTARTED_APPROVALS,
      });
      const ended = await persistMessage({
        indexThread,
        persistencePlan: planOf(settlement.message),
        recordAuditEvent,
        safeDb,
        threadId,
        turnSettlement: {
          kind: "outcome",
          assistantMessageId: settlement.message.id,
          execution,
          outcome: settlement.outcome,
        },
        userId,
        workspaceId,
      });
      return Result.isError(ended)
        ? Result.err(ended.error)
        : Result.ok<HandedOverChatTurn>({
            type: "stopped",
            outcome: settlement.outcome,
          });
    }
    const answer = handedOverAssistantMessage({
      owningAssistantMessage,
      responseMessage,
    });
    const released = await persistMessage({
      indexThread,
      persistencePlan: planOf(answer),
      recordAuditEvent,
      safeDb,
      threadId,
      turnSettlement: {
        kind: "release",
        assistantMessageId: answer.id,
        execution,
      },
      userId,
      workspaceId,
    });
    return Result.isError(released)
      ? Result.err(released.error)
      : Result.ok<HandedOverChatTurn>({
          type: "handed-over",
          turn:
            released.value.released ??
            panic("A stored release names no released turn"),
        });
  });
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
  const metadata = mergeContinuationMetadata({
    owning: owningAssistantMessage?.metadata,
    run: responseMessage.metadata,
  });
  // The outcome an owning message carries is how its earlier part ended (a
  // stop to ask the member); the released answer has none until it ends.
  delete metadata.turnOutcome;
  return toPersistableChatMessage({
    id: responseMessage.id,
    metadata,
    parts:
      responseMessage.parts.length > 0 || owningAssistantMessage === undefined
        ? responseMessage.parts
        : owningAssistantMessage.parts,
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
  indexThread,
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
  indexThread: PersistMessageProps["indexThread"];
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
    indexThread,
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
  indexThread,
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
    indexThread,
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

const runPersistMessage = async ({
  acceptedSendMode = null,
  dataScopeExpansion,
  threadNames,
  pings,
  recordAuditEvent,
  safeDb,
  threadId,
  turnAcceptance,
  turnSettlement,
  userId,
  workspaceId,
  persistencePlan,
  deleteMessageIds = [],
  dataScopeReplacement,
  keptRewrite,
}: PersistMessageProps & {
  pings: ChatRunPings;
  /** A rewrite that keeps what it replaces and removes. */
  keptRewrite?: { kind: ChatMessageRewriteKind } | undefined;
}) => {
  if (persistencePlan.type === "insert") {
    return await insertMessages({
      acceptedSendMode,
      dataScopeExpansion,
      threadNames,
      messages: [persistencePlan.message],
      pings,
      recordAuditEvent,
      safeDb,
      threadId,
      turnAcceptance,
      turnSettlement,
      userId,
      workspaceId,
    });
  }

  if (persistencePlan.type === "update") {
    const marksUsedAnonymization = shouldMarkThreadUsedAnonymization({
      messages: [persistencePlan.message],
      sendMode: acceptedSendMode,
    });
    const updateResult = await safeDb(async (tx) => {
      if (marksUsedAnonymization) {
        await lockThreadStoredContentTransitionOnTx(tx, threadId);
      }
      if (
        !(await reserveChatTurnAcceptanceOnTx({
          acceptance: turnAcceptance,
          pings,
          tx,
        }))
      ) {
        return false;
      }
      await applyChatDataScopeExpansionOnTx({
        expansion: dataScopeExpansion,
        recordAuditEvent,
        threadId,
        tx,
        workspaceId,
      });
      await applyChatDataScopeReplacementOnTx({
        keepsHistory: keptRewrite !== undefined,
        recordAuditEvent,
        replacement: dataScopeReplacement,
        threadId,
        tx,
        workspaceId,
      });
      await applyThreadNamesOnTx({ names: threadNames, threadId, tx });
      // Before anything is replaced or removed, so it is kept as it stood.
      if (keptRewrite !== undefined) {
        await keepChatMessageRewriteOnTx({
          editorUserId: userId,
          kind: keptRewrite.kind,
          recordAuditEvent,
          removedMessageIds: deleteMessageIds,
          replacedMessageId: persistencePlan.messageId,
          threadId,
          tx,
          workspaceId,
        });
      }
      if (deleteMessageIds.length > 0) {
        await tx
          .delete(chatMessages)
          .where(
            and(
              eq(chatMessages.threadId, threadId),
              inArray(chatMessages.id, deleteMessageIds),
            ),
          );

        // One truncation is one audit group: the deletions are recorded
        // together so they share a single groupId.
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
      }

      await reconcileChatCompactionChainOnTx({
        deletedMessageIds: deleteMessageIds,
        persistencePlan,
        threadId,
        tx,
      });

      const updatedMessageId = persistencePlan.messageId;
      await tx
        .update(chatMessages)
        .set({
          role: persistencePlan.message.role,
          content: chatMessageContentFromMessage(persistencePlan.message),
          ...(!(await isThreadMemoryEnabled({ tx, threadId, userId })) && {
            memoryExtractionEligible: false,
          }),
        })
        .where(eq(chatMessages.id, updatedMessageId));
      await tx
        .update(chatThreads)
        .set({
          updatedAt: new Date(),
          ...(marksUsedAnonymization ? { usedAnonymization: true } : {}),
        })
        .where(eq(chatThreads.id, threadId));

      await recordAuditEvent(tx, {
        action: AUDIT_ACTION.UPDATE,
        resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
        resourceId: updatedMessageId,
        workspaceId,
        metadata: { threadId, role: persistencePlan.message.role },
      });
      return await applyChatTurnWritesOnTx({
        acceptance: turnAcceptance,
        pings,
        settlement: turnSettlement,
        tx,
      });
    });

    return updateResult.andThen((updated) =>
      updated !== false
        ? Result.ok(updated)
        : Result.err(
            new HandlerError({
              status: 409,
              message: "A chat turn is already running",
            }),
          ),
    );
  }

  if (persistencePlan.type === "none") {
    // A turn accepted in anonymized send mode marks the thread even when it
    // writes no message (a resend of an already-persisted user message):
    // readers gate raw-content reuse on that mark, so it must not depend on
    // which persistence plan the turn happened to take.
    const marksUsedAnonymization = shouldMarkThreadUsedAnonymization({
      messages: [],
      sendMode: acceptedSendMode,
    });
    if (
      turnAcceptance === undefined &&
      turnSettlement === undefined &&
      !marksUsedAnonymization
    ) {
      return Result.ok(NO_TURN_WRITES);
    }
    const turnResult = await safeDb(async (tx) => {
      if (marksUsedAnonymization) {
        await lockThreadStoredContentTransitionOnTx(tx, threadId);
      }
      if (
        !(await reserveChatTurnAcceptanceOnTx({
          acceptance: turnAcceptance,
          pings,
          tx,
        }))
      ) {
        return false;
      }
      await applyChatDataScopeExpansionOnTx({
        expansion: dataScopeExpansion,
        recordAuditEvent,
        threadId,
        tx,
        workspaceId,
      });
      if (marksUsedAnonymization) {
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
    return turnResult.andThen((written) =>
      written !== false
        ? Result.ok(written)
        : Result.err(
            new HandlerError({
              status: 409,
              message: "A chat turn is already running",
            }),
          ),
    );
  }

  const marksUsedAnonymization = shouldMarkThreadUsedAnonymization({
    messages: [persistencePlan.insertMessage],
    sendMode: acceptedSendMode,
  });
  const replaceResult = await safeDb(async (tx) => {
    if (marksUsedAnonymization) {
      await lockThreadStoredContentTransitionOnTx(tx, threadId);
    }
    if (
      !(await reserveChatTurnAcceptanceOnTx({
        acceptance: turnAcceptance,
        pings,
        tx,
      }))
    ) {
      return false;
    }
    await applyChatDataScopeExpansionOnTx({
      expansion: dataScopeExpansion,
      recordAuditEvent,
      threadId,
      tx,
      workspaceId,
    });
    await applyThreadNamesOnTx({ names: threadNames, threadId, tx });
    const deletedMessageId = persistencePlan.deleteMessageId;
    await tx
      .delete(chatMessages)
      .where(
        and(
          eq(chatMessages.id, deletedMessageId),
          eq(chatMessages.threadId, threadId),
        ),
      );

    await reconcileChatCompactionChainOnTx({
      deletedMessageIds: [deletedMessageId],
      persistencePlan,
      threadId,
      tx,
    });

    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.DELETE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
      resourceId: deletedMessageId,
      workspaceId,
      metadata: { threadId, reason: "delete_and_reinsert" },
    });

    const insertedMessage = persistencePlan.insertMessage;
    await tx.insert(chatMessages).values({
      content: chatMessageContentFromMessage(insertedMessage),
      id: insertedMessage.id,
      role: insertedMessage.role,
      threadId,
      userId,
      workspaceId,
      memoryExtractionEligible: await isThreadMemoryEnabled({
        tx,
        threadId,
        userId,
      }),
    });
    await tx
      .update(chatThreads)
      .set({
        updatedAt: new Date(),
        ...(marksUsedAnonymization ? { usedAnonymization: true } : {}),
      })
      .where(eq(chatThreads.id, threadId));
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.CREATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_MESSAGE,
      resourceId: insertedMessage.id,
      workspaceId,
      metadata: { threadId, role: insertedMessage.role },
    });
    return await applyChatTurnWritesOnTx({
      acceptance: turnAcceptance,
      pings,
      settlement: turnSettlement,
      tx,
    });
  });

  return replaceResult.andThen((replaced) =>
    replaced !== false
      ? Result.ok(replaced)
      : Result.err(
          new HandlerError({
            status: 409,
            message: "A chat turn is already running",
          }),
        ),
  );
};

type PersistClaimedReplayMessageProps = PersistMessageProps & {
  claim: ChatTurnExecutionClaim;
  /** The member's answer under their client's id, receipted on the claim. */
  command?: ChatCommand | undefined;
  persistencePlan: Extract<MessagePersistencePlan, { type: "update" }>;
  /** The interrupts the stored message answers (`validateMessage`). */
  answeredInterrupts: AnsweredInterrupts | null;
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

const safeDbOnTransaction = (tx: Transaction): SafeDb =>
  async function transactionSafeDb(operation) {
    return Result.ok(await operation(tx));
  };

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

type PersistAcceptedMessageWithClaimProps = PersistMessageProps & {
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
};

/** The claimed execution of an accepted message, with what accepting it
 *  superseded (see `ChatTurnWrites`). */
type AcceptedMessageClaim = ChatTurnWrites & {
  execution: ChatTurnExecution;
};

/** How accepting a message ended under the thread lock. */
type AcceptedMessageClaimOutcome = Result<
  AcceptedMessageClaim,
  HandlerError<409> | ChatCommandReplayedError | SafeDbError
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

const refuseChatTurn = (refusal: ChatTurnRefusal): HandlerError<409> =>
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

/** What a server-started turn names is no longer the server's to send. */
const serverStartedTurnNotDue = (): HandlerError<409> =>
  new HandlerError({
    status: 409,
    code: CHAT_QUEUE_ERROR_CODE.notDue,
    message: "The turn the server would start is no longer due",
  });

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
}: {
  placement: ChatMemberMessagePlacement;
  source: ChatTurnSource;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<
  "taken" | "not-due" | Exclude<MemberMessageAdmission, "admitted">
> => {
  switch (source.type) {
    case "member": {
      if (placement === CHAT_MEMBER_MESSAGE_PLACEMENT.rewrite) {
        await releaseChatQueueOnTx({ threadId, tx });
        return "taken";
      }
      const admission = await admitMemberMessageOnTx({ threadId, tx });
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

/**
 * Persist a new user message, create its durable turn, and claim execution
 * before releasing the thread lock. No other sender can observe and supersede
 * an accepted-but-unclaimed turn between these operations, and the history
 * the message was planned on is the thread's history when the lock is taken.
 */
export const persistAcceptedMessageWithClaim = async ({
  command,
  placement,
  plannedContextMode,
  plannedOnHistory,
  refuseTurn = refuseChatTurn,
  safeDb,
  turnAcceptance,
  ...persistenceProps
}: PersistAcceptedMessageWithClaimProps): Promise<
  Result<
    AcceptedMessageClaim,
    HandlerError | ChatCommandReplayedError | SafeDbError
  >
> => {
  const result = await withChatRunPings(
    async (pings) =>
      await safeDb(async (tx): Promise<AcceptedMessageClaimOutcome> => {
        // A retry that lost the race to its own first attempt is refused
        // below (the thread changed, or its turn runs); the first attempt's
        // receipt, committed before the thread lock was released, says so.
        const receipted = async () =>
          command === undefined
            ? undefined
            : await chatCommandReceiptOutcomeOnTx({
                command,
                threadId: turnAcceptance.threadId,
                tx,
              });
        // A rewrite that keeps what it replaces (in a shared thread, or one
        // that already keeps rewrites) is decided under the thread lock
        // before the reservation, which supersedes a turn waiting on its
        // sender: it waits for other people's unsettled turn and for their
        // queued messages, which were written after the history it replaces.
        const keptRewrite =
          placement.type === CHAT_MEMBER_MESSAGE_PLACEMENT.rewrite &&
          (await rewriteKeepsHistoryOnTx({
            contextMode: plannedContextMode,
            threadId: turnAcceptance.threadId,
            tx,
          }))
            ? { kind: placement.kind }
            : undefined;
        if (
          keptRewrite !== undefined &&
          (persistenceProps.deleteMessageIds?.length ?? 0) >
            CHAT_MESSAGE_REWRITE_REMOVED_MAX
        ) {
          return Result.err((await receipted()) ?? rewriteTooLongError());
        }
        if (keptRewrite !== undefined) {
          const waitsFor = await sharedRewriteWaitsForOnTx({
            threadId: turnAcceptance.threadId,
            tx,
            userId: turnAcceptance.userId,
          });
          switch (waitsFor) {
            case "nothing":
              break;
            case "others-turn":
              return Result.err(
                (await receipted()) ?? refuseTurn("turn-running"),
              );
            case "others-queue":
              return Result.err(
                (await receipted()) ?? rewriteWhileOthersQueuedError(),
              );
            default:
              waitsFor satisfies never;
              return panic("Unhandled shared rewrite wait");
          }
        }
        const reservation = await reservePlannedChatTurnOnTx({
          history: plannedOnHistory,
          pings,
          threadId: turnAcceptance.threadId,
          tx,
        });
        if (reservation !== "reserved") {
          return Result.err((await receipted()) ?? refuseTurn(reservation));
        }
        // The thread was shared, or stopped being shared, since the send read
        // it: its plan drew on a context the thread no longer allows.
        if (
          (await lockedChatThreadContextModeOnTx({
            threadId: turnAcceptance.threadId,
            tx,
          })) !== plannedContextMode
        ) {
          return Result.err(
            (await receipted()) ?? refuseTurn("history-changed"),
          );
        }
        const taken = await takeTurnSourceOnTx({
          placement: placement.type,
          source: turnAcceptance.source,
          threadId: turnAcceptance.threadId,
          tx,
        });
        if (taken !== "taken") {
          const replayed = await receipted();
          if (replayed !== undefined) {
            return Result.err(replayed);
          }
        }
        switch (taken) {
          case "taken":
            break;
          case "not-due":
            return Result.err(serverStartedTurnNotDue());
          case "turn-awaiting-member":
          case "queued-ahead":
            return Result.err(
              new HandlerError({
                status: 409,
                ...MEMBER_MESSAGE_REFUSAL[taken],
              }),
            );
          default:
            taken satisfies never;
            return panic("Unhandled turn source");
        }
        const persistenceResult = await runPersistMessage({
          ...persistenceProps,
          pings,
          safeDb: safeDbOnTransaction(tx),
          keptRewrite,
          turnAcceptance,
        });
        if (Result.isError(persistenceResult)) {
          // Its only refusal is the turn acceptance the reservation above
          // already holds: a turn that runs.
          return Result.err(
            persistenceResult.error instanceof HandlerError
              ? refuseTurn("turn-running")
              : persistenceResult.error,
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
        if (execution === null) {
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
  detached(
    async () =>
      persistenceProps
        .indexThread(persistenceProps.threadId)
        .catch(
          createErrorCapture(
            handlerErrorContext(
              "persistAcceptedMessageWithClaim.persistenceProps_indexThread",
            ),
          ),
        ),
    "chat-message-persistence.index-thread",
  );
  return Result.ok(result.value.value);
};

/** The interrupts `answered` names, once they name the stored message
 *  `messageId`; none for a message that continues nothing. */
const answeredInterruptIdsOf = (
  answered: AnsweredInterrupts | null,
  messageId: string,
): readonly string[] => {
  if (answered === null) {
    return [];
  }
  return answered.messageId === messageId
    ? answered.interruptIds
    : panic("A continuation's answers name another message");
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
  ...persistenceProps
}: PersistClaimedReplayMessageProps): Promise<
  Result<ClaimedReplay, HandlerError | ChatCommandReplayedError | SafeDbError>
> => {
  const result = await withClaimedChatTurnExecution({
    claim,
    safeDb,
    mutate: async ({ execution, pings, tx }) => {
      const persistenceResult = await runPersistMessage({
        ...persistenceProps,
        pings,
        safeDb: safeDbOnTransaction(tx),
      });
      if (Result.isError(persistenceResult)) {
        throw persistenceResult.error;
      }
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
    },
  });
  if (Result.isError(result)) {
    return Result.err(transactionAbortError(result.error));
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
  detached(
    async () =>
      persistenceProps
        .indexThread(persistenceProps.threadId)
        .catch(
          createErrorCapture(
            handlerErrorContext(
              "persistClaimedReplayMessage.persistenceProps_indexThread",
            ),
          ),
        ),
    "chat-message-persistence.index-thread",
  );
  return Result.ok({
    answers: new StoredContinuationAnswers(
      answeredInterruptIdsOf(answeredInterrupts, claim.incomingMessageId),
    ),
    execution: result.value.execution,
  });
};
