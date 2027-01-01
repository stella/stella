import { panic, Result, TaggedError } from "better-result";
import {
  and,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import { memberWaitsOf } from "@stll/api-contract/chat-member-wait";
import {
  CHAT_QUEUE_HOLD_REASON,
  type ChatQueueHoldReason,
} from "@stll/api-contract/chat-queue";
import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner-stored";

import { lifecycleIn, lifecycleIs } from "@/api/db/literal-comparison";
import { CHAT_TURNS_ORG_RUN_ID_UIDX } from "@/api/db/online-unique-indexes";
import { resultTx } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { chatMessages, chatThreads, chatTurns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  attachTerminalTurnOutcome,
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
} from "@/api/handlers/chat/chat-message-parts";
import {
  CHAT_TURN_STATUS_OF_OUTCOME,
  closeStoppedCalls,
  NO_UNSTARTED_APPROVALS,
  settleOpenToolCallsForOutcome,
} from "@/api/handlers/chat/chat-turn-settlement";
import type {
  CutShortOutcome,
  StoppedOutcome,
  UnstartedApprovals,
} from "@/api/handlers/chat/chat-turn-settlement";
import {
  chatTurnViewOf,
  planChatTurnTransition,
} from "@/api/handlers/chat/chat-turn-state";
import type {
  ChatTurnFailureCode,
  ChatTurnInteractionType,
  ChatTurnState,
  ChatTurnView,
} from "@/api/handlers/chat/chat-turn-state";
import { isChatHistorySnapshotCurrentOnTx } from "@/api/handlers/chat/history-window";
import type { ChatHistorySnapshot } from "@/api/handlers/chat/history-window";
import { mayActOnChatThread } from "@/api/handlers/chat/thread-shares/actor";
import type {
  ChatMessageRole,
  ChatTurnOutcome,
  ChatTurnTiming,
  PersistableChatMessage,
  PersistableTerminalAssistantMessage,
} from "@/api/handlers/chat/types";
import type { AIErrorKind } from "@/api/lib/ai-error";
import type { ServerStartedChatTurn } from "@/api/lib/auth/member-caller";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withChatRunPings } from "@/api/lib/chat/chat-run-pings";
import type { ChatRunPings } from "@/api/lib/chat/chat-run-pings";
import type { ReleasedChatTurn } from "@/api/lib/chat/chat-turn-handover-doorbell";
import { readLocalRunApprovalCeilingOnTx } from "@/api/lib/chat/local-run-approval-ceiling";
import { closeChatRunLogOnTx } from "@/api/lib/chat/run-log";
import {
  chatRunTargetOf,
  type ContinuedTurn,
  type TurnPlacement,
  turnRunLevel,
} from "@/api/lib/chat/run-target";
import { changeStoredMessageContentOnTx } from "@/api/lib/chat/stored-message-content";
import {
  ACTIVE_CHAT_TURN_STATUSES,
  CHAT_TURN_TIMING_ACTIVE_STATUSES,
} from "@/api/lib/chat/turn-status";
import { messageTurnTiming } from "@/api/lib/chat/turn-timing";
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { holdChatQueueOnTx } from "@/api/lib/db/chat-queue-gate";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isPgConstraintError, PG_ERROR } from "@/api/lib/pg-error";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { enqueueChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-queue";
import { isRecord } from "@/api/lib/type-guards";

/** Maximum time a metered provider call may run before the server aborts it. */
export const CHAT_METERED_PROVIDER_TIMEOUT_MS = 10 * 60 * 1000;

// The provider timeout begins after preflight and connector setup. Retain an
// additional hand-off window so a still-live provider call cannot lose its
// execution owner at the same instant its timeout fires.
const CHAT_TURN_PROVIDER_LEASE_GRACE_MS = 2 * 60 * 1000;
const CHAT_TURN_LEASE_MS =
  CHAT_METERED_PROVIDER_TIMEOUT_MS + CHAT_TURN_PROVIDER_LEASE_GRACE_MS;

/**
 * A producing run's lease. Its owner renews it well within this bound
 * (`chat-turn-run.ts`), so a turn whose owner stopped producing is found
 * within this long of its last renewal and ends as `owner-lost`.
 */
export const CHAT_TURN_RUN_LEASE_MS = 60 * 1000;

/** How a turn ends when its owner stopped producing. */
export const OWNER_LOST_OUTCOME = {
  reason: "owner-lost",
  type: "interrupted",
} as const satisfies ChatTurnOutcome;

export const AI_ERROR_RETRYABLE = {
  empty_completion: true,
  // The member signs in or waits on their computer before a retry can help.
  local_runner_needs_login: false,
  local_runner_limit_reached: false,
  local_runner_unavailable: true,
  // The turn runs when sent again once the member frees disk space.
  local_runner_disk_full: true,
  local_runner_lost: true,
  local_runner_failed: true,
  // The same conversation never fits; only a shorter one does.
  local_runner_turn_too_large: false,
  // The same turn grows the same way; a new message starts a new run.
  turn_too_large: false,
  // Sending again once the computer is connected can help.
  local_runner_not_reached: true,
  // The relinked computer takes the turn when it is sent again.
  local_runner_relinked: true,
  // The turn runs when sent again once the member's agents are back.
  local_runner_turned_off: true,
  local_runner_unlinked: true,
  // Sent again, the turn runs on the matters the member still reaches.
  local_runner_access_ended: true,
  // The undo finishes in a moment; the turn runs when sent again.
  local_runner_restoring: true,
  // The turn runs when sent again once the linked folder is back.
  local_runner_folder_unavailable: true,
  local_runner_no_computer: true,
  local_runner_harness_unavailable: true,
  local_runner_model_unavailable: true,
  local_runner_reasoning_effort_unavailable: true,
  local_runner_approvals_unavailable: true,
  local_runner_permissions_not_kept: true,
  local_runner_permissions_changed: true,
  local_runner_folder_not_approved: true,
  local_runner_tools_unavailable: true,
  local_runner_actions_unchecked: true,
  local_runner_network_policy_unavailable: true,
  loop_detected: false,
  deadline_exceeded: true,
  model_unavailable: false,
  output_incomplete: true,
  output_invalid: true,
  output_moderated: false,
  prompt_blocked: false,
  provider_billing: false,
  provider_credentials_rejected: false,
  provider_stream_incomplete: true,
  provider_unavailable: true,
  quota_exhausted: true,
  unknown: true,
} as const satisfies Record<AIErrorKind, boolean>;

/**
 * The failure code a failed run settles its turn with, when the caller names
 * none: what the model or its provider did, by error kind.
 */
export const AI_ERROR_FAILURE_CODE = {
  empty_completion: "empty-response",
  local_runner_needs_login: "provider-error",
  local_runner_limit_reached: "provider-error",
  local_runner_unavailable: "provider-error",
  local_runner_disk_full: "provider-error",
  local_runner_lost: "provider-error",
  local_runner_failed: "provider-error",
  local_runner_turn_too_large: "provider-error",
  // The turn's delivery log refused its output, not the model.
  turn_too_large: "persistence",
  local_runner_not_reached: "provider-error",
  local_runner_relinked: "provider-error",
  local_runner_turned_off: "provider-error",
  local_runner_unlinked: "provider-error",
  local_runner_access_ended: "provider-error",
  local_runner_restoring: "provider-error",
  local_runner_folder_unavailable: "provider-error",
  local_runner_no_computer: "provider-error",
  local_runner_harness_unavailable: "provider-error",
  local_runner_model_unavailable: "provider-error",
  local_runner_reasoning_effort_unavailable: "provider-error",
  local_runner_approvals_unavailable: "provider-error",
  local_runner_permissions_not_kept: "provider-error",
  local_runner_permissions_changed: "provider-error",
  local_runner_folder_not_approved: "provider-error",
  local_runner_tools_unavailable: "provider-error",
  local_runner_actions_unchecked: "provider-error",
  local_runner_network_policy_unavailable: "provider-error",
  loop_detected: "provider-error",
  deadline_exceeded: "provider-error",
  model_unavailable: "provider-error",
  output_incomplete: "provider-error",
  output_invalid: "provider-error",
  output_moderated: "provider-error",
  prompt_blocked: "provider-error",
  provider_billing: "provider-error",
  provider_credentials_rejected: "provider-error",
  provider_stream_incomplete: "provider-error",
  provider_unavailable: "provider-error",
  quota_exhausted: "provider-error",
  unknown: "provider-error",
} as const satisfies Record<AIErrorKind, ChatTurnFailureCode>;

/**
 * Who asked for a turn. A member's own request releases a held queue, as
 * typing a message does; a message the server sends from the queue is taken
 * from it in the acceptance transaction, only while the queue's gate is open
 * for it at the revision the sender read; a turn the server sends again after
 * a usage limit reset takes the member's request for it, only while the
 * stopped turn is still the thread's latest.
 */
export type ChatTurnSource = { type: "member" } | ServerStartedChatTurn;

export type ChatTurnAcceptance = {
  id: SafeId<"chatTurn">;
  source: ChatTurnSource;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  userMessageId: SafeId<"chatMessage">;
  workspaceId: SafeId<"workspace"> | null;
  /** Where the turn runs, at the level stored with it; left out, no page takes
   *  the level as known. */
  placement?: TurnPlacement | undefined;
};

export type ChatTurnExecution = {
  executionId: string;
  id: SafeId<"chatTurn">;
};

/** How a turn the user stopped ends. */
export const USER_STOP_OUTCOME = {
  reason: "user-stop",
  type: "cancelled",
} as const satisfies ChatTurnOutcome;

/**
 * A settlement transaction's err when a stop request committed
 * before the owner's own outcome: the transaction rolls back and the owner
 * settles again as the user's stop.
 */
export class ChatTurnStopRequestedError extends TaggedError(
  "ChatTurnStopRequestedError",
)<{
  message: string;
}> {}

/**
 * How an execution lost its turn: another execution or the reaper settled it
 * first, and that outcome stands (`settled-elsewhere`); or the chat was
 * deleted with the turn, or is no longer the sender's to write, and there is
 * nothing to store the turn in (`chat-gone`).
 */
export type ChatTurnLoss = "chat-gone" | "settled-elsewhere";

/**
 * A settlement transaction's err when its execution no longer owns its
 * turn, for the reason `loss` names; the transaction rolls back. It is how
 * the ownership fence refuses a stale owner, never a defect of the owner that
 * meets it.
 */
export class ChatTurnNotOwnedError extends TaggedError(
  "ChatTurnNotOwnedError",
)<{
  loss: ChatTurnLoss;
  message: string;
}> {}

/**
 * Turn timestamps participate in database check constraints with `created_at`.
 * Generate them on the database too: API worker clocks are not an authority for
 * a row whose creation and settlement are both enforced by PostgreSQL.
 */
const databaseNow = () => sql<Date>`now()`;

/**
 * The owner columns a status write returns, so it records whom it changed
 * without a statement of its own.
 */
const CHAT_RUN_OWNER_COLUMNS = {
  organizationId: chatTurns.organizationId,
  threadId: chatTurns.threadId,
  userId: chatTurns.userId,
} as const;

const recordChatRunOwners = (
  pings: ChatRunPings,
  rows: readonly {
    organizationId: SafeId<"organization">;
    threadId: SafeId<"chatThread">;
    userId: string;
  }[],
): void => {
  for (const { organizationId, threadId, userId } of rows) {
    pings.changed({
      organizationId,
      threadId,
      userId: brandPersistedUserId(userId),
    });
  }
};

// Sum only active execution spans. Closing a span before awaiting-user keeps
// human response time out of the next continuation's accumulated duration.
const closeActiveTiming = () => ({
  activeDurationMs: sql<number | null>`CASE
    WHEN ${chatTurns.activeDurationMs} IS NULL THEN NULL
    WHEN ${chatTurns.activeStartedAt} IS NULL AND ${lifecycleIn(chatTurns.status, CHAT_TURN_TIMING_ACTIVE_STATUSES)} THEN NULL
    WHEN ${chatTurns.activeStartedAt} IS NULL THEN ${chatTurns.activeDurationMs}
    WHEN now() < ${chatTurns.activeStartedAt} THEN NULL
    ELSE ${chatTurns.activeDurationMs} + floor(extract(epoch FROM (now() - ${chatTurns.activeStartedAt})) * 1000)::bigint
  END`,
  activeStartedAt: null,
});

const nextChatTurnLeaseExpiry = () =>
  sql<Date>`now() + ${CHAT_TURN_LEASE_MS} * interval '1 millisecond'`;

const nextChatTurnRunLeaseExpiry = () =>
  sql<Date>`now() + ${CHAT_TURN_RUN_LEASE_MS} * interval '1 millisecond'`;

export const createChatTurnAcceptance = ({
  organizationId,
  placement,
  source,
  threadId,
  userId,
  userMessageId,
  workspaceId,
}: Omit<ChatTurnAcceptance, "id">): ChatTurnAcceptance => ({
  id: createSafeId<"chatTurn">(),
  placement,
  source,
  organizationId,
  threadId,
  userId,
  userMessageId,
  workspaceId,
});

/**
 * How a turn's owner settled it: an outcome, or released to another task
 * (`handed-over`), which is not an end of the turn.
 */
type ChatTurnSettlementKind = ChatTurnOutcome["type"] | "handed-over";

/**
 * What a turn's settlement does to its thread's queue, by how it settled.
 * Total over the outcome union and the release, so a new one does not compile
 * until it is decided. `wait`: the turn still owns the thread (it waits on
 * the member, or on another task to adopt it), nothing may start. `drain`:
 * the next queued message may go. A hold keeps the queue until the member
 * resumes it or sends a message.
 */
export const CHAT_QUEUE_AFTER_TURN = {
  "awaiting-user": { type: "wait" },
  // Released to another task, which goes on with the same turn.
  "handed-over": { type: "wait" },
  completed: { type: "drain" },
  // A budget pause ends the turn; the queued message is the member's next
  // word and starts the next turn, as a typed one would.
  paused: { type: "drain" },
  // Stop sends the next message, as it did before the queue was stored.
  cancelled: { type: "drain" },
  failed: { type: "hold", reason: CHAT_QUEUE_HOLD_REASON.turnFailed },
  interrupted: { type: "hold", reason: CHAT_QUEUE_HOLD_REASON.turnInterrupted },
} as const satisfies Record<
  ChatTurnSettlementKind,
  | { type: "wait" | "drain" }
  | {
      type: "hold";
      reason: Extract<ChatQueueHoldReason, "turn-failed" | "turn-interrupted">;
    }
>;

/**
 * Apply `CHAT_QUEUE_AFTER_TURN` for a turn that settled in this transaction.
 * Draining needs nothing here: the settlement's ping rings the queue.
 */
export const holdChatQueueAfterTurnOnTx = async ({
  outcome,
  threadId,
  turnId,
  tx,
}: {
  outcome: ChatTurnSettlementKind;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  tx: Transaction;
}): Promise<void> => {
  const after = CHAT_QUEUE_AFTER_TURN[outcome];
  switch (after.type) {
    case "wait":
    case "drain":
      return;
    case "hold":
      await holdChatQueueOnTx({
        hold: { reason: after.reason, turnId },
        threadId,
        tx,
      });
      return;
    default:
      after satisfies never;
      panic("Unhandled queue disposition");
  }
};

/**
 * Store the terminal form of an assistant message whose turn the server ended
 * (superseded, or its owner gone), in the transaction that ends the turn.
 */
const storeServerEndedMessageOnTx = async ({
  message,
  threadId,
  tx,
}: {
  message: PersistableTerminalAssistantMessage;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  // The audit event of the turn's transition, in this transaction, covers it.
  await changeStoredMessageContentOnTx({
    change: {
      type: "replace",
      content: chatMessageContentFromMessage(message),
      messageId: message.id,
      threadId,
    },
    tx,
  });
  await enqueueChatThreadSearchRepairs(tx, [threadId]);
};

/**
 * A running turn owns no assistant row, so the message it resumed is the
 * thread's latest assistant message, stored when the continuation was
 * claimed. Its approved calls end with the run, as unfinished calls whose
 * outcome is unknown. A latest message with nothing to settle belongs to an
 * earlier turn and is left untouched.
 */
const settleInterruptedContinuationOnTx = async ({
  outcome,
  threadId,
  tx,
}: {
  outcome: Extract<ChatTurnOutcome, { type: "cancelled" | "interrupted" }>;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const latest = (
    await tx
      .select({
        content: chatMessages.content,
        id: chatMessages.id,
        role: chatMessages.role,
      })
      .from(chatMessages)
      .where(
        and(
          eq(chatMessages.threadId, threadId),
          eq(chatMessages.role, "assistant"),
        ),
      )
      .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
      .limit(1)
  ).at(0);
  if (latest === undefined) {
    return;
  }
  const message = chatMessageFromPersisted(latest);
  const parts = settleOpenToolCallsForOutcome({
    outcome: outcome.type,
    parts: message.parts,
    unstarted: NO_UNSTARTED_APPROVALS,
  });
  // Settling adds a result part per closed call; no new part, nothing to do.
  if (parts.length === message.parts.length) {
    return;
  }
  const settled = attachTerminalTurnOutcome({
    message: { ...message, parts },
    turnOutcome: outcome,
  });
  await storeServerEndedMessageOnTx({ message: settled, threadId, tx });
};

/**
 * Under the thread lock, turn an abandoned provider owner, or a handed-over
 * turn nobody adopted by its lease, into its durable terminal outcome,
 * `owner-lost`. A live owner renews its lease conditionally,
 * so it either wins that renewal before this write (and remains running), or
 * loses it after this write (and can no longer settle effects it no longer
 * owns). Clearing the execution id is the fence: every later write of the
 * former owner is conditional on it.
 */
const interruptExpiredRunningChatTurnOnTx = async ({
  pings,
  threadId,
  tx,
}: {
  pings: ChatRunPings;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const now = databaseNow();
  const expired = and(
    eq(chatTurns.threadId, threadId),
    lifecycleIn(chatTurns.status, ["running", "handed-over"]),
    // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
    lte(chatTurns.leaseExpiresAt, now),
  );
  const ended = {
    // An expired owner has no known end instant; do not invent active time.
    activeDurationMs: null,
    activeStartedAt: null,
    assistantMessageId: null,
    executionId: null,
    failureCode: null,
    failureRetryable: null,
    interactionToolCallId: null,
    interactionType: null,
    leaseExpiresAt: null,
    settledAt: now,
  } as const;
  // A stop the user requested before the owner vanished is how the turn
  // ended; the lease running out only reports it.
  // audit: skip — timeout terminalization records that an execution lease ended; no user-authored content changes
  const stopped = await tx
    .update(chatTurns)
    .set({
      ...ended,
      cancellationReason: USER_STOP_OUTCOME.reason,
      interruptionReason: null,
      status: "cancelled",
    })
    .where(and(expired, isNotNull(chatTurns.cancelRequestedAt)))
    .returning({
      ...CHAT_RUN_OWNER_COLUMNS,
      id: chatTurns.id,
      runId: chatTurns.runId,
    });
  recordChatRunOwners(pings, stopped);
  const [stoppedTurn] = stopped;
  if (stoppedTurn !== undefined) {
    await closeChatRunLogOnTx({
      organizationId: stoppedTurn.organizationId,
      runId: stoppedTurn.runId,
      turnId: stoppedTurn.id,
      tx,
    });
    await settleInterruptedContinuationOnTx({
      outcome: USER_STOP_OUTCOME,
      threadId,
      tx,
    });
    return;
  }
  // audit: skip — owner-lost terminalization records that an execution lease ended; no user-authored content changes
  const interrupted = await tx
    .update(chatTurns)
    .set({
      ...ended,
      cancellationReason: null,
      interruptionReason: OWNER_LOST_OUTCOME.reason,
      status: "interrupted",
    })
    .where(and(expired, isNull(chatTurns.cancelRequestedAt)))
    .returning({
      ...CHAT_RUN_OWNER_COLUMNS,
      // The answer so far a handed-over turn held. A subquery in RETURNING
      // reads the statement's snapshot, so it sees the row before this write.
      // The outer row is named by its table: drizzle renders a column of the
      // updated table unqualified here, which the subquery would read as its
      // own.
      handedOverMessageId: sql<SafeId<"chatMessage"> | null>`(
        SELECT held.assistant_message_id FROM chat_turns AS held
        WHERE held.id = chat_turns.id AND held.status = 'handed-over'
      )`,
      id: chatTurns.id,
      runId: chatTurns.runId,
    });
  recordChatRunOwners(pings, interrupted);
  const [interruptedTurn] = interrupted;
  if (interruptedTurn !== undefined) {
    await closeChatRunLogOnTx({
      organizationId: interruptedTurn.organizationId,
      runId: interruptedTurn.runId,
      turnId: interruptedTurn.id,
      tx,
    });
    // A handed-over turn nobody adopted by its lease stored its answer so
    // far as its own message: the outcome goes on it whether or not it has
    // open calls.
    if (interruptedTurn.handedOverMessageId !== null) {
      await cutShortMessageOnTx({
        messageId: interruptedTurn.handedOverMessageId,
        outcome: OWNER_LOST_OUTCOME,
        threadId,
        tx,
      });
    }
    await settleInterruptedContinuationOnTx({
      outcome: OWNER_LOST_OUTCOME,
      threadId,
      tx,
    });
    await holdChatQueueAfterTurnOnTx({
      outcome: OWNER_LOST_OUTCOME.type,
      threadId,
      turnId: interruptedTurn.id,
      tx,
    });
  }
};

/**
 * End the turn of `threadId` whose owner stopped producing, or that nobody
 * adopted after its owner released it, under the thread lock the owner's own
 * settlement takes too. Idempotent: a thread whose turn is live, already
 * settled, or gone is left as it is.
 */
export const reapOwnerlessChatTurnOnTx = async ({
  pings,
  threadId,
  tx,
}: {
  pings: ChatRunPings;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
    return;
  }
  await interruptExpiredRunningChatTurnOnTx({ pings, threadId, tx });
};

/** Why a thread cannot take a new turn. */
export type ChatTurnRefusal = "history-changed" | "turn-running";

/** Whether the thread takes a new turn, by its running turn alone. */
type ChatTurnReservation =
  Exclude<ChatTurnRefusal, "history-changed"> | "reserved" | "thread-gone";

/**
 * Lock the thread before a caller writes its new user message. A running turn
 * cannot be superseded while its lease is live, nor a handed-over one before
 * its adopt-by time: another task is about to go on with it. Once either
 * lapses, end the turn atomically under the same lock so it cannot block
 * every future message.
 */
export const reserveChatTurnOnTx = async ({
  pings,
  threadId,
  tx,
}: {
  pings: ChatRunPings;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<ChatTurnReservation> => {
  if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
    return "thread-gone";
  }
  await interruptExpiredRunningChatTurnOnTx({ pings, threadId, tx });
  const live = await tx.query.chatTurns.findFirst({
    where: {
      RAW: (turn) => lifecycleIn(turn.status, ["running", "handed-over"]),
      threadId: { eq: threadId },
    },
    columns: { id: true },
  });
  return live === undefined ? "reserved" : "turn-running";
};

/**
 * Lock the thread before a caller writes a new user message, and hold the
 * turn to the history it was planned on. Under the lock no other turn can
 * write the thread, so a history still current here stays current until the
 * caller commits; one that moved since it was read means a turn settled in
 * between, and the plan would drop that turn from the model's history or
 * replay a turn that is no longer the latest.
 */
export const reservePlannedChatTurnOnTx = async ({
  history,
  pings,
  threadId,
  tx,
}: {
  history: ChatHistorySnapshot;
  pings: ChatRunPings;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<ChatTurnRefusal | ChatTurnReservation> => {
  if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
    return "thread-gone";
  }
  // Compared before `reserveChatTurnOnTx` ends an expired turn: that writes
  // the message the expired turn resumed, a change this transaction makes.
  if (
    !(await isChatHistorySnapshotCurrentOnTx({
      snapshot: history,
      threadId,
      tx,
    }))
  ) {
    return "history-changed";
  }
  return await reserveChatTurnOnTx({ pings, threadId, tx });
};

/**
 * A stopped turn's message, with every call that can no longer run or be
 * answered closed (`closeStoppedCalls`). A pending human interaction is
 * represented twice: its owning turn protects execution ownership, while the
 * assistant message is what reload hydration renders. Ending only the turn
 * leaves that message inviting an action the server can no longer accept,
 * and a call cut off mid-stream reading as one a client still answers.
 */
export const stoppedAssistantMessage = ({
  message,
  outcome,
  unstarted,
}: {
  message: PersistableChatMessage;
  outcome: StoppedOutcome;
  unstarted: UnstartedApprovals;
}): PersistableTerminalAssistantMessage =>
  attachTerminalTurnOutcome({
    message: closeStoppedCalls(message, unstarted),
    turnOutcome: outcome,
  });

/** Store `stoppedAssistantMessage` for the assistant message `messageId`. */
const cutShortMessageOnTx = async ({
  messageId,
  outcome,
  threadId,
  tx,
}: {
  messageId: SafeId<"chatMessage">;
  outcome: CutShortOutcome;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const stored =
    (
      await tx
        .select({
          content: chatMessages.content,
          id: chatMessages.id,
          role: chatMessages.role,
        })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, messageId),
            eq(chatMessages.threadId, threadId),
          ),
        )
        .limit(1)
    ).at(0) ?? panic("A chat turn's message vanished under its thread lock");
  if (stored.role !== "assistant") {
    panic("A chat turn's held message is not an assistant message");
  }
  await storeServerEndedMessageOnTx({
    // Whoever ran the turn may have started its approved calls.
    message: stoppedAssistantMessage({
      message: chatMessageFromPersisted(stored),
      outcome,
      unstarted: NO_UNSTARTED_APPROVALS,
    }),
    threadId,
    tx,
  });
};

/**
 * Store `stoppedAssistantMessage` for the message an unowned turn `turnId`
 * holds (one awaiting the member, or one handed over), ended by `outcome`.
 */
const cutShortHeldMessageOnTx = async ({
  outcome,
  status,
  threadId,
  turnId,
  tx,
}: {
  outcome: CutShortOutcome;
  status: "awaiting-user" | "handed-over";
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  tx: Transaction;
}): Promise<PersistableTerminalAssistantMessage | undefined> => {
  const heldMessage = (
    await tx
      .select({
        content: chatMessages.content,
        id: chatMessages.id,
        role: chatMessages.role,
      })
      .from(chatTurns)
      .innerJoin(
        chatMessages,
        and(
          eq(chatMessages.id, chatTurns.assistantMessageId),
          eq(chatMessages.threadId, chatTurns.threadId),
        ),
      )
      .where(
        and(
          eq(chatTurns.id, turnId),
          eq(chatTurns.threadId, threadId),
          lifecycleIs(chatTurns.status, status),
        ),
      )
      .limit(1)
  ).at(0);

  if (heldMessage === undefined) {
    return undefined;
  }
  if (heldMessage.role !== "assistant") {
    panic(`A ${status} chat turn does not own an assistant message`);
  }
  const endedMessage = stoppedAssistantMessage({
    message: chatMessageFromPersisted(heldMessage),
    outcome,
    unstarted: NO_UNSTARTED_APPROVALS,
  });
  await storeServerEndedMessageOnTx({
    message: endedMessage,
    threadId,
    tx,
  });
  return endedMessage;
};

/**
 * Whether a turn was accepted and, when accepting it superseded an awaiting
 * assistant message, that message as it is now stored.
 */
export type ChatTurnAcceptanceResult =
  | { type: "refused" }
  | { type: "thread-gone" }
  | {
      superseded: PersistableTerminalAssistantMessage | undefined;
      type: "accepted";
    };

/**
 * Store acceptance in the caller's message transaction. A pending interaction
 * may be replaced, but a running turn is never superseded: its provider and
 * tool side effects still belong to a live execution. A refusal leaves the
 * entire caller transaction to roll back before the new message is saved.
 */
export const insertChatTurnAcceptanceOnTx = async ({
  acceptance,
  pings,
  tx,
}: {
  acceptance: ChatTurnAcceptance;
  pings: ChatRunPings;
  tx: Transaction;
}): Promise<ChatTurnAcceptanceResult> => {
  const now = databaseNow();
  // The caller normally reserved this lock before persisting the user
  // message. Keep the check here too so direct callers retain the invariant.
  const reservation = await reserveChatTurnOnTx({
    pings,
    threadId: acceptance.threadId,
    tx,
  });
  switch (reservation) {
    case "reserved":
      break;
    case "thread-gone":
      return { type: "thread-gone" };
    case "turn-running":
      return { type: "refused" };
    default:
      reservation satisfies never;
      return panic("Unhandled chat turn reservation");
  }
  const awaiting = await tx.query.chatTurns.findFirst({
    where: {
      RAW: (turn) => lifecycleIs(turn.status, "awaiting-user"),
      threadId: { eq: acceptance.threadId },
    },
    columns: { id: true },
  });
  const superseded =
    awaiting === undefined
      ? undefined
      : await cutShortHeldMessageOnTx({
          outcome: { reason: "superseded", type: "cancelled" },
          status: "awaiting-user",
          threadId: acceptance.threadId,
          turnId: awaiting.id,
          tx,
        });
  // audit: skip — internal turn coordination; the user message mutation is audited in this transaction
  const supersededTurns = await tx
    .update(chatTurns)
    .set({
      ...closeActiveTiming(),
      assistantMessageId: null,
      cancellationReason: "superseded",
      executionId: null,
      failureCode: null,
      failureRetryable: null,
      interactionToolCallId: null,
      interactionType: null,
      interruptionReason: null,
      leaseExpiresAt: null,
      settledAt: now,
      status: "cancelled",
    })
    .where(
      and(
        eq(chatTurns.threadId, acceptance.threadId),
        lifecycleIn(chatTurns.status, ["accepted", "awaiting-user"]),
      ),
    )
    .returning(CHAT_RUN_OWNER_COLUMNS);
  recordChatRunOwners(pings, supersededTurns);

  // audit: skip — internal turn coordination; the user message mutation is audited in this transaction
  const inserted = await tx
    .insert(chatTurns)
    .values({
      activeDurationMs: 0,
      activeStartedAt: now,
      id: acceptance.id,
      leaseExpiresAt: nextChatTurnLeaseExpiry(),
      organizationId: acceptance.organizationId,
      placedApprovals: acceptance.placement?.runTarget.approvals,
      status: "accepted",
      threadId: acceptance.threadId,
      userId: acceptance.userId,
      userMessageId: acceptance.userMessageId,
      workspaceId: acceptance.workspaceId,
    })
    .onConflictDoNothing()
    .returning({ id: chatTurns.id });
  pings.changed({
    organizationId: acceptance.organizationId,
    threadId: acceptance.threadId,
    userId: acceptance.userId,
  });
  return inserted.length === 1
    ? { superseded, type: "accepted" }
    : { type: "refused" };
};

const readChatTurnOnTx = async ({
  threadId,
  turnId,
  tx,
  ownerUserId,
}: {
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  tx: Transaction;
  /**
   * Read the turn only when it is this member's own. Turn rows are readable
   * to the readers of a shared thread; a read outside the thread lock (which
   * only the owner can take) that leads to acting on the turn names its owner.
   */
  ownerUserId?: SafeId<"user">;
}) =>
  (
    await tx
      .select({
        assistantMessageId: chatTurns.assistantMessageId,
        cancellationReason: chatTurns.cancellationReason,
        executionId: chatTurns.executionId,
        failureCode: chatTurns.failureCode,
        failureRetryable: chatTurns.failureRetryable,
        id: chatTurns.id,
        interactionToolCallId: chatTurns.interactionToolCallId,
        interactionType: chatTurns.interactionType,
        interruptionReason: chatTurns.interruptionReason,
        leaseExpiresAt: chatTurns.leaseExpiresAt,
        settledAt: chatTurns.settledAt,
        status: chatTurns.status,
        threadId: chatTurns.threadId,
        userId: chatTurns.userId,
        userMessageId: chatTurns.userMessageId,
        workspaceId: chatTurns.workspaceId,
      })
      .from(chatTurns)
      .where(
        and(
          eq(chatTurns.id, turnId),
          eq(chatTurns.threadId, threadId),
          ownerUserId === undefined
            ? undefined
            : eq(chatTurns.userId, ownerUserId),
        ),
      )
      .limit(1)
  ).at(0);

type ChatTurnRow = NonNullable<Awaited<ReturnType<typeof readChatTurnOnTx>>>;

/**
 * The state a row holds. `chat_turns_state_payload_check` guarantees each
 * status its columns, so a missing one is a broken invariant.
 */
const chatTurnStateFromRow = (row: ChatTurnRow): ChatTurnState => {
  const present = <T>(value: T | null, column: string): T =>
    value ?? panic(`A ${row.status} chat turn has no ${column}`);
  switch (row.status) {
    case "accepted":
      return {
        id: row.id,
        leaseExpiresAt: present(row.leaseExpiresAt, "lease"),
        status: row.status,
        threadId: row.threadId,
        userMessageId: row.userMessageId,
      };
    case "running":
      return {
        executionId: present(row.executionId, "execution"),
        id: row.id,
        leaseExpiresAt: present(row.leaseExpiresAt, "lease"),
        status: row.status,
        threadId: row.threadId,
        userMessageId: row.userMessageId,
      };
    case "awaiting-user":
      return {
        assistantMessageId: present(row.assistantMessageId, "message"),
        id: row.id,
        interaction: {
          toolCallId: present(row.interactionToolCallId, "interaction"),
          type: present(row.interactionType, "interaction type"),
        },
        status: row.status,
        threadId: row.threadId,
        userMessageId: row.userMessageId,
      };
    case "handed-over":
      return {
        adoptBy: present(row.leaseExpiresAt, "lease"),
        assistantMessageId: present(row.assistantMessageId, "message"),
        id: row.id,
        status: row.status,
        threadId: row.threadId,
        userMessageId: row.userMessageId,
      };
    case "completed":
      return {
        assistantMessageId: present(row.assistantMessageId, "message"),
        completedAt: present(row.settledAt, "settlement time"),
        id: row.id,
        status: row.status,
        threadId: row.threadId,
        userMessageId: row.userMessageId,
      };
    case "failed":
      return {
        assistantMessageId: present(row.assistantMessageId, "message"),
        failedAt: present(row.settledAt, "settlement time"),
        failure: {
          code: present(row.failureCode, "failure code"),
          retryable: present(row.failureRetryable, "retry flag"),
        },
        id: row.id,
        status: row.status,
        threadId: row.threadId,
        userMessageId: row.userMessageId,
      };
    case "cancelled":
      return {
        cancelledAt: present(row.settledAt, "settlement time"),
        id: row.id,
        reason: present(row.cancellationReason, "cancellation reason"),
        status: row.status,
        threadId: row.threadId,
        userMessageId: row.userMessageId,
      };
    case "interrupted":
      return {
        id: row.id,
        interruptedAt: present(row.settledAt, "settlement time"),
        reason: present(row.interruptionReason, "interruption reason"),
        status: row.status,
        threadId: row.threadId,
        userMessageId: row.userMessageId,
      };
    default:
      row.status satisfies never;
      return panic(`Unhandled status: ${String(row.status)}`);
  }
};

/** What a stop request found and did, as the turn now stands. */
type ChatTurnStopState =
  /** The turn is settled: by this request, or already before it. */
  | { turn: ChatTurnView; type: "settled" }
  /** The turn is running; its owner settles it on the recorded request. */
  | { executionId: string; turn: ChatTurnView; type: "requested" };

/**
 * A stop as the thread lock saw it, with whose message started the turn (it
 * runs as them, whoever stops it) and its matter, for the stop's record.
 */
type ChatTurnStop =
  | { type: "not-found" }
  | (ChatTurnStopState & {
      senderUserId: SafeId<"user">;
      workspaceId: SafeId<"workspace"> | null;
    });

/**
 * End a turn no execution owns (accepted, awaiting the user, or handed over
 * and not yet adopted) as the user's stop, message and turn together. These
 * statuses change only under the thread lock the caller holds, so the
 * compare-and-set cannot lose. A handed-over turn's run is cancelled by the
 * gateway's sweep, which finds the turn ended.
 */
const stopUnownedChatTurnOnTx = async ({
  pings,
  state,
  tx,
}: {
  pings: ChatRunPings;
  state: Extract<
    ChatTurnState,
    { status: "accepted" | "awaiting-user" | "handed-over" }
  >;
  tx: Transaction;
}): Promise<ChatTurnView> => {
  const planned = planChatTurnTransition(state, {
    // The stored time is the database's; the plan decides legality and the
    // state reported back.
    cancelledAt: new Date(),
    reason: USER_STOP_OUTCOME.reason,
    type: "cancel",
  });
  if (planned.type === "rejected" || planned.state.status !== "cancelled") {
    return panic(`A stop cannot end a ${state.status} chat turn`);
  }
  if (state.status !== "accepted") {
    await cutShortHeldMessageOnTx({
      outcome: { reason: planned.state.reason, type: "cancelled" },
      status: state.status,
      threadId: state.threadId,
      turnId: state.id,
      tx,
    });
  }
  const now = databaseNow();
  // audit: skip — internal turn coordination, as when a new message supersedes the turn
  const stopped = await tx
    .update(chatTurns)
    .set({
      ...closeActiveTiming(),
      assistantMessageId: null,
      cancellationReason: planned.state.reason,
      cancelRequestedAt: now,
      executionId: null,
      failureCode: null,
      failureRetryable: null,
      interactionToolCallId: null,
      interactionType: null,
      interruptionReason: null,
      leaseExpiresAt: null,
      settledAt: now,
      status: planned.state.status,
    })
    .where(
      and(
        eq(chatTurns.id, state.id),
        lifecycleIs(chatTurns.status, state.status),
      ),
    )
    .returning({
      ...CHAT_RUN_OWNER_COLUMNS,
      id: chatTurns.id,
      runId: chatTurns.runId,
    });
  recordChatRunOwners(pings, stopped);
  const [stoppedTurn] = stopped;
  if (stopped.length !== 1 || stoppedTurn === undefined) {
    return panic("A chat turn changed status under its thread lock");
  }
  // A handed-over turn's log stays open for its adopter; nobody else closes
  // it now, so a viewer tailing it learns the turn ended.
  if (state.status === "handed-over") {
    await closeChatRunLogOnTx({
      organizationId: stoppedTurn.organizationId,
      runId: stoppedTurn.runId,
      turnId: stoppedTurn.id,
      tx,
    });
  }
  // The thread's revision tells a page its transcript changed in place, so it
  // rebuilds from the stored thread instead of keeping its own copy.
  // audit: skip — revision bump for the turn transition above
  await tx
    .update(chatThreads)
    .set({ updatedAt: new Date() })
    .where(eq(chatThreads.id, state.threadId));
  return chatTurnViewOf(planned.state);
};

const requestedStop = (
  state: Extract<ChatTurnState, { status: "running" }>,
): ChatTurnStopState => ({
  executionId: state.executionId,
  turn: chatTurnViewOf(state),
  type: "requested",
});

/**
 * Record the first stop request on a running turn. Its owner settles it (see
 * `settleChatTurnOnTx`), so this never writes a status. A repeated request
 * keeps the first time.
 */
const requestRunningChatTurnStopOnTx = async ({
  pings,
  state,
  tx,
}: {
  pings: ChatRunPings;
  state: Extract<ChatTurnState, { status: "running" }>;
  tx: Transaction;
}): Promise<ChatTurnStopState> => {
  // audit: skip — records the stop request; the owner's settlement audits the message it stores
  const recorded = await tx
    .update(chatTurns)
    .set({ cancelRequestedAt: databaseNow() })
    .where(
      and(
        eq(chatTurns.id, state.id),
        lifecycleIs(chatTurns.status, "running"),
        isNull(chatTurns.cancelRequestedAt),
      ),
    )
    .returning({ id: chatTurns.id });
  if (recorded.length === 1) {
    return requestedStop(state);
  }
  // Either an earlier request is recorded, or the owner settled first: its
  // settlement does not take the thread lock. Stop what stands now.
  const current = chatTurnStateFromRow(
    (await readChatTurnOnTx({
      threadId: state.threadId,
      turnId: state.id,
      tx,
    })) ?? panic("A chat turn vanished under its thread lock"),
  );
  return current.status === "running"
    ? requestedStop(current)
    : await stopChatTurnStateOnTx({ pings, state: current, tx });
};

const stopChatTurnStateOnTx = async ({
  pings,
  state,
  tx,
}: {
  pings: ChatRunPings;
  state: ChatTurnState;
  tx: Transaction;
}): Promise<ChatTurnStopState> => {
  switch (state.status) {
    case "accepted":
    case "awaiting-user":
    case "handed-over":
      return {
        turn: await stopUnownedChatTurnOnTx({ pings, state, tx }),
        type: "settled",
      };
    case "running":
      return await requestRunningChatTurnStopOnTx({ pings, state, tx });
    case "cancelled":
    case "completed":
    case "failed":
    case "interrupted":
      return { turn: chatTurnViewOf(state), type: "settled" };
    default:
      state satisfies never;
      return panic(`Unhandled state: ${String(state)}`);
  }
};

/**
 * The user's stop. Takes the thread lock first, as acceptance and
 * continuation claims do, so it serializes with every transition that is not
 * an owner's settlement. A turn outside `threadId`, or one RLS hides, is not
 * found. Idempotent: a settled turn is reported as it stands.
 */
export const stopChatTurnOnTx = async ({
  pings,
  threadId,
  turnId,
  tx,
}: {
  pings: ChatRunPings;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  tx: Transaction;
}): Promise<ChatTurnStop> => {
  if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
    return { type: "not-found" };
  }
  const row = await readChatTurnOnTx({ threadId, turnId, tx });
  if (row === undefined) {
    return { type: "not-found" };
  }
  const stopped = await stopChatTurnStateOnTx({
    pings,
    state: chatTurnStateFromRow(row),
    tx,
  });
  return {
    ...stopped,
    senderUserId: brandPersistedUserId(row.userId),
    workspaceId: row.workspaceId,
  };
};

/**
 * The caller's own turn as it stands, for a request that acts on it (stop,
 * steer, answer). A turn of a thread merely shared with the caller is
 * readable to them but not theirs to act on, so it reads as absent.
 */
export const readChatTurnView = async ({
  safeDb,
  threadId,
  turnId,
  userId,
}: {
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  userId: SafeId<"user">;
}): Promise<Result<ChatTurnView | null, SafeDbError>> =>
  await safeDb(async (tx) => {
    const row = await readChatTurnOnTx({
      threadId,
      turnId,
      tx,
      ownerUserId: userId,
    });
    return row === undefined ? null : chatTurnViewOf(chatTurnStateFromRow(row));
  });

type ChatTurnClaimOptions = {
  continuationInteraction?:
    { toolCallId: string; type: ChatTurnInteractionType } | undefined;
  incomingMessageId: SafeId<"chatMessage">;
  incomingMessageRole: ChatMessageRole;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

export type ChatTurnExecutionClaim = ChatTurnClaimOptions &
  (
    | {
        /** The turn this transaction accepted, at the level it stored. */
        acceptedTurnId: SafeId<"chatTurn">;
        runTarget?: undefined;
      }
    | {
        acceptedTurnId: null;
        /** Where the claiming send prepared the turn to run. */
        runTarget: ChatRunTarget;
      }
  );

/** Why a claim took no turn. Null: no turn of the message waits for one. */
type UnclaimedChatTurn = "thread-gone" | "level-changed" | null;

type ClaimChatTurnForExecutionProps = ChatTurnExecutionClaim & {
  safeDb: SafeDb;
};

type ClaimChatTurnForExecutionOnTxProps = ChatTurnExecutionClaim & {
  pings: ChatRunPings;
  tx: Transaction;
};

type ClaimSource = {
  executionId: string | null;
  id: SafeId<"chatTurn">;
  status: "accepted" | "awaiting-user" | "handed-over" | "running";
};

const claimActiveTiming = (
  source: ClaimSource,
  incomingMessageId: SafeId<"chatMessage">,
) => {
  switch (source.status) {
    // A handed-over turn's active time ran on through the gap.
    case "accepted":
    case "handed-over":
      return {
        activeDurationMs: chatTurns.activeDurationMs,
        activeStartedAt: chatTurns.activeStartedAt,
        timingMessageId: chatTurns.timingMessageId,
      };
    case "awaiting-user":
      return {
        activeDurationMs: chatTurns.activeDurationMs,
        activeStartedAt: sql<Date | null>`CASE WHEN ${chatTurns.activeDurationMs} IS NULL THEN NULL ELSE now() END`,
        timingMessageId: incomingMessageId,
      };
    case "running":
      return {
        activeDurationMs: null,
        activeStartedAt: null,
        timingMessageId: chatTurns.timingMessageId,
      };
    default:
      source.status satisfies never;
      return panic(`Unhandled timing claim status: ${String(source.status)}`);
  }
};

type IsTurnLevelCurrentOnTxOptions = {
  /** The stored turn that goes on; null for a new one. */
  continued: ContinuedTurn | null;
  organizationId: SafeId<"organization">;
  runTarget: ChatRunTarget;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
};

/**
 * Whether a turn prepared for `runTarget` may still run at its level
 * (`turnRunLevel`). Under the thread lock: its chat or the organization's limit
 * may have been lowered since the send was prepared.
 */
const isTurnLevelCurrentOnTx = async ({
  continued,
  organizationId,
  runTarget,
  threadId,
  tx,
}: IsTurnLevelCurrentOnTxOptions): Promise<boolean> => {
  const isWithin = async (
    turn: Parameters<typeof turnRunLevel>[0]["turn"],
  ): Promise<boolean> => {
    const level = await turnRunLevel<never>({
      readApprovalCeiling: async () =>
        Result.ok(await readLocalRunApprovalCeilingOnTx(tx, organizationId)),
      target: runTarget,
      turn,
    });
    return level.isOk() && level.value === runTarget.approvals;
  };
  if (continued === null) {
    return await isWithin({ type: "new" });
  }
  const thread = await tx.query.chatThreads.findFirst({
    where: { id: { eq: threadId } },
    columns: { chatLocalRunTarget: true, chatCloudApprovals: true },
  });
  return (
    thread !== undefined &&
    (await isWithin({
      type: "continued",
      turn: continued,
      chat: chatRunTargetOf(thread),
    }))
  );
};

type AwaitingTurnOnTxOptions = {
  answered: { toolCallId: string; type: ChatTurnInteractionType };
  messageId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
};

/** The turn that waits on `userId` for the answered interaction, if one does. */
const awaitingTurnOnTx = async ({
  answered,
  messageId,
  threadId,
  tx,
  userId,
}: AwaitingTurnOnTxOptions) => {
  const awaiting = await tx
    .select({
      content: chatMessages.content,
      id: chatTurns.id,
      placed: chatTurns.placedApprovals,
      senderUserId: chatTurns.userId,
    })
    .from(chatTurns)
    .innerJoin(
      chatMessages,
      and(
        eq(chatMessages.id, chatTurns.assistantMessageId),
        eq(chatMessages.threadId, chatTurns.threadId),
      ),
    )
    .where(
      and(
        eq(chatTurns.assistantMessageId, messageId),
        lifecycleIs(chatTurns.status, "awaiting-user"),
        eq(chatTurns.threadId, threadId),
      ),
    )
    .limit(1);
  const awaitingTurn = awaiting.at(0);
  // A turn's questions and approvals are its sender's to answer.
  const ownsContinuation =
    awaitingTurn !== undefined &&
    mayActOnChatThread("answerTurn", {
      authorId: awaitingTurn.senderUserId,
      callerId: userId,
      ownerUserId: null,
    }) &&
    memberWaitsOf(
      chatMessageFromPersisted({
        content: awaitingTurn.content,
        id: messageId,
        role: "assistant",
      }),
    ).some(
      (interaction) =>
        interaction.toolCallId === answered.toolCallId &&
        interaction.type === answered.type,
    );
  return ownsContinuation ? awaitingTurn : undefined;
};

/** Claim on the caller's transaction before any owned history mutation. */
export const claimChatTurnForExecutionOnTx = async ({
  acceptedTurnId,
  continuationInteraction,
  incomingMessageId,
  incomingMessageRole,
  organizationId,
  pings,
  runTarget,
  threadId,
  tx,
  userId,
  workspaceId,
}: ClaimChatTurnForExecutionOnTxProps): Promise<
  ChatTurnExecution | UnclaimedChatTurn
> => {
  // Acceptance and replay claims serialize on the exact same thread row.
  // This prevents a new user turn from cancelling an awaiting interaction
  // between its validation and ownership claim.
  if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
    return "thread-gone";
  }
  const executionId = Bun.randomUUIDv7();
  const leaseExpiresAt = nextChatTurnLeaseExpiry();

  let source: ClaimSource | null = null;
  let continued: ContinuedTurn | null = null;
  if (acceptedTurnId !== null) {
    const accepted = await tx.query.chatTurns.findFirst({
      where: {
        id: { eq: acceptedTurnId },
        RAW: (turn) => lifecycleIs(turn.status, "accepted"),
        threadId: { eq: threadId },
      },
      columns: { id: true },
    });
    source = accepted
      ? { executionId: null, id: accepted.id, status: "accepted" }
      : null;
  } else if (incomingMessageRole === "assistant") {
    if (continuationInteraction === undefined) {
      return null;
    }
    const awaiting = await awaitingTurnOnTx({
      answered: continuationInteraction,
      messageId: incomingMessageId,
      threadId,
      tx,
      userId,
    });
    if (awaiting !== undefined) {
      source = {
        executionId: null,
        id: awaiting.id,
        status: "awaiting-user",
      };
      continued = { placed: awaiting.placed };
    }
  } else {
    const accepted = await tx.query.chatTurns.findFirst({
      where: {
        RAW: (turn) => lifecycleIs(turn.status, "accepted"),
        threadId: { eq: threadId },
        userMessageId: { eq: incomingMessageId },
      },
      columns: { id: true, placedApprovals: true },
    });
    if (accepted) {
      source = { executionId: null, id: accepted.id, status: "accepted" };
      continued = { placed: accepted.placedApprovals };
    } else {
      const expired = await tx
        .select({
          executionId: chatTurns.executionId,
          id: chatTurns.id,
          placed: chatTurns.placedApprovals,
        })
        .from(chatTurns)
        .where(
          and(
            eq(chatTurns.threadId, threadId),
            eq(chatTurns.userMessageId, incomingMessageId),
            lifecycleIs(chatTurns.status, "running"),
            lte(chatTurns.leaseExpiresAt, databaseNow()),
          ),
        )
        .limit(1);
      const expiredTurn = expired.at(0);
      if (expiredTurn) {
        if (expiredTurn.executionId === null) {
          panic("Running chat turn has no execution owner");
        }
        source = {
          executionId: expiredTurn.executionId,
          id: expiredTurn.id,
          status: "running",
        };
        continued = { placed: expiredTurn.placed };
      }
    }
  }

  const isLevelCurrent = async () =>
    runTarget === undefined ||
    (await isTurnLevelCurrentOnTx({
      continued,
      organizationId,
      runTarget,
      threadId,
      tx,
    }));

  if (!source) {
    const active = await tx.query.chatTurns.findFirst({
      where: {
        RAW: (turn) => lifecycleIn(turn.status, ACTIVE_CHAT_TURN_STATUSES),
        threadId: { eq: threadId },
      },
      columns: { id: true },
    });
    if (active) {
      return null;
    }

    const userMessageId =
      incomingMessageRole === "user"
        ? incomingMessageId
        : (
            await tx
              .select({ id: chatMessages.id })
              .from(chatMessages)
              .where(
                and(
                  eq(chatMessages.threadId, threadId),
                  eq(chatMessages.role, "user"),
                ),
              )
              .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
              .limit(1)
          ).at(0)?.id;
    if (userMessageId === undefined) {
      return null;
    }

    // Legacy adoption is only for messages that predate durable turns. A
    // retry of any already-owned message is a fixed point, including a
    // completed turn whose streamed response was lost by the client.
    const existingTurn = await tx.query.chatTurns.findFirst({
      where: {
        threadId: { eq: threadId },
        userMessageId: { eq: userMessageId },
      },
      columns: { id: true },
    });
    if (existingTurn) {
      return null;
    }

    if (!(await isLevelCurrent())) {
      return "level-changed";
    }
    const legacyTurnId = createSafeId<"chatTurn">();
    // audit: skip — deploy compatibility for a persisted pre-chat_turns message; later message settlement is audited
    await tx.insert(chatTurns).values({
      activeDurationMs: incomingMessageRole === "user" ? 0 : null,
      activeStartedAt: incomingMessageRole === "user" ? databaseNow() : null,
      executionId,
      id: legacyTurnId,
      leaseExpiresAt,
      organizationId,
      placedApprovals: runTarget?.approvals,
      status: "running",
      threadId,
      userId,
      userMessageId,
      workspaceId,
    });
    pings.changed({ organizationId, threadId, userId });
    return { executionId, id: legacyTurnId };
  }

  if (!(await isLevelCurrent())) {
    return "level-changed";
  }
  return await takeChatTurnOnTx({
    executionId,
    incomingMessageId,
    leaseExpiresAt,
    pings,
    placedApprovals: runTarget?.approvals,
    source,
    tx,
  });
};

/**
 * Give `source` to a new execution: one compare-and-set on its status and
 * owner, under the thread lock the caller holds. Null when another claim, a
 * stop or the reaper changed the turn first.
 */
const takeChatTurnOnTx = async ({
  executionId,
  incomingMessageId,
  leaseExpiresAt,
  pings,
  placedApprovals,
  source,
  tx,
}: {
  executionId: string;
  incomingMessageId: SafeId<"chatMessage">;
  leaseExpiresAt: SQL<Date>;
  pings: ChatRunPings;
  /** The level the turn goes on at; undefined keeps the one it stores. */
  placedApprovals: DesktopRunnerApprovalMode | undefined;
  source: ClaimSource;
  tx: Transaction;
}): Promise<ChatTurnExecution | null> => {
  const executionOwnershipPredicate =
    source.executionId === null
      ? isNull(chatTurns.executionId)
      : eq(chatTurns.executionId, source.executionId);
  // audit: skip — ephemeral execution ownership; durable message changes are audited at settlement
  const claimed = await tx
    .update(chatTurns)
    .set({
      ...claimActiveTiming(source, incomingMessageId),
      assistantMessageId: null,
      executionId,
      interactionToolCallId: null,
      interactionType: null,
      leaseExpiresAt,
      placedApprovals: placedApprovals ?? chatTurns.placedApprovals,
      status: "running",
    })
    .where(
      and(
        eq(chatTurns.id, source.id),
        lifecycleIs(chatTurns.status, source.status),
        executionOwnershipPredicate,
      ),
    )
    .returning({ ...CHAT_RUN_OWNER_COLUMNS, id: chatTurns.id });
  recordChatRunOwners(pings, claimed);

  const row = claimed.at(0);
  return row ? { executionId, id: row.id } : null;
};

/** A handed-over turn this execution now runs, and where it stood. */
type AdoptedChatTurn = {
  execution: ChatTurnExecution;
  /** The answer so far the released owner stored; the run continues it. */
  checkpointMessageId: SafeId<"chatMessage">;
  /** The chat run whose log the turn's viewers tail. */
  runId: string;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * Adopt a handed-over turn: under the thread lock, one compare-and-set from
 * `handed-over` with no owner and a live adopt-by to `running` under a new
 * execution with a run lease. Exactly one of any number of adopters wins;
 * the others, and a turn a stop or the reaper ended first, get null. From
 * this write on the run log and the turn row refuse every other execution.
 */
const adoptHandedOverChatTurnOnTx = async ({
  pings,
  threadId,
  turnId,
  tx,
}: {
  pings: ChatRunPings;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
  tx: Transaction;
}): Promise<AdoptedChatTurn | null> => {
  if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
    return null;
  }
  const handedOver = (
    await tx
      .select({
        assistantMessageId: chatTurns.assistantMessageId,
        runId: chatTurns.runId,
        userMessageId: chatTurns.userMessageId,
        workspaceId: chatTurns.workspaceId,
      })
      .from(chatTurns)
      .where(
        and(
          eq(chatTurns.id, turnId),
          eq(chatTurns.threadId, threadId),
          lifecycleIs(chatTurns.status, "handed-over"),
          isNull(chatTurns.executionId),
          gt(chatTurns.leaseExpiresAt, databaseNow()),
        ),
      )
      .limit(1)
  ).at(0);
  if (handedOver === undefined) {
    return null;
  }
  const { assistantMessageId, runId } = handedOver;
  if (assistantMessageId === null || runId === null) {
    // The payload check requires the answer; only a run that produced, and
    // so bound its id, is ever released.
    return panic("A handed-over chat turn has no stored answer or run");
  }
  const execution = await takeChatTurnOnTx({
    executionId: Bun.randomUUIDv7(),
    incomingMessageId: handedOver.userMessageId,
    // The adopter's heartbeat renews it, as for any run.
    leaseExpiresAt: nextChatTurnRunLeaseExpiry(),
    pings,
    // It goes on as it ran: no send raised or lowered it.
    placedApprovals: undefined,
    source: { executionId: null, id: turnId, status: "handed-over" },
    tx,
  });
  return execution === null
    ? null
    : {
        execution,
        checkpointMessageId: assistantMessageId,
        runId,
        workspaceId: handedOver.workspaceId,
      };
};

/** `adoptHandedOverChatTurnOnTx` in its own transaction, as the member. */
export const adoptHandedOverChatTurn = async ({
  safeDb,
  ...turn
}: {
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  turnId: SafeId<"chatTurn">;
}): Promise<Result<AdoptedChatTurn | null, SafeDbError>> =>
  await withChatRunPings(
    async (pings) =>
      await safeDb(
        async (tx) => await adoptHandedOverChatTurnOnTx({ ...turn, pings, tx }),
      ),
  );

/** Claim an accepted turn, or resume the awaiting turn owning an assistant. */
export const claimChatTurnForExecution = async ({
  safeDb,
  ...claim
}: ClaimChatTurnForExecutionProps): Promise<
  Result<ChatTurnExecution | null, SafeDbError>
> =>
  await withChatRunPings(
    async (pings) =>
      await safeDb(async (tx) => {
        const claimed = await claimChatTurnForExecutionOnTx({
          ...claim,
          pings,
          tx,
        });
        return typeof claimed === "string" ? null : claimed;
      }),
  );

type WithClaimedChatTurnExecutionProps<T, E> = {
  /** Locks that come before the chat's row, which the claim takes. */
  beforeClaim?: (tx: Transaction) => Promise<void>;
  claim: ChatTurnExecutionClaim;
  mutate: (args: {
    execution: ChatTurnExecution;
    pings: ChatRunPings;
    tx: Transaction;
  }) => Promise<Result<T, E>>;
  safeDb: SafeDb;
};

/**
 * Run a turn-owned mutation only after winning its claim, on the exact same
 * transaction. A rejected/duplicate claim (null), one on a deleted thread and
 * one whose level changed never invoke `mutate`; a mutation err rolls the claim back with the rest of
 * the transaction and comes back as the failure.
 */
export const withClaimedChatTurnExecution = async <T, E>({
  beforeClaim,
  claim,
  mutate,
  safeDb,
}: WithClaimedChatTurnExecutionProps<T, E>) =>
  await withChatRunPings(
    async (pings) =>
      await resultTx(safeDb, async (tx) => {
        await beforeClaim?.(tx);
        const execution = await claimChatTurnForExecutionOnTx({
          ...claim,
          pings,
          tx,
        });
        if (execution === null || typeof execution === "string") {
          return Result.ok(execution);
        }
        const mutated = await mutate({ execution, pings, tx });
        if (mutated.isErr()) {
          return Result.err(mutated.error);
        }
        return Result.ok({ execution, value: mutated.value });
      }),
  );

type WriteChatTurnRunOwnershipOptions = {
  execution: ChatTurnExecution;
  safeDb: SafeDb;
} & ({ mode: "bind"; runId: string } | { mode: "renew"; runId?: string });

const writeChatTurnRunOwnership = async ({
  execution,
  runId,
  safeDb,
  mode,
}: WriteChatTurnRunOwnershipOptions): Promise<
  Result<ChatTurnExecutionStanding, SafeDbError>
> =>
  await safeDb(async (tx) => {
    // audit: skip — execution ownership; durable turn outcomes are audited at settlement
    const written = await tx
      .update(chatTurns)
      .set(
        mode === "bind"
          ? { runId }
          : {
              leaseExpiresAt: nextChatTurnRunLeaseExpiry(),
              ...(runId === undefined ? {} : { runId }),
            },
      )
      .where(ownedByExecution(execution))
      .returning({ cancelRequestedAt: chatTurns.cancelRequestedAt });
    return standingOf(written.at(0));
  });

/**
 * Extend a producing run's lease by `CHAT_TURN_RUN_LEASE_MS`. This conditional
 * write makes the renewed lease a proof that the caller still owns the turn:
 * an owner that finds it lost no longer owns any effect of the turn.
 */
export const renewChatTurnExecutionLease = async (options: {
  execution: ChatTurnExecution;
  runId?: string;
  safeDb: SafeDb;
}): Promise<Result<ChatTurnExecutionStanding, SafeDbError>> =>
  await writeChatTurnRunOwnership({ ...options, mode: "renew" });

/** How starting a run went: its standing, or its id already names a turn. */
type ChatTurnRunStart = ChatTurnExecutionStanding | "run-taken";

/** The index that makes a run id name one turn in its organization. */
const CHAT_TURN_RUN_ID_INDEX = CHAT_TURNS_ORG_RUN_ID_UIDX;

const classifyRunIdWrite = (
  written: Result<ChatTurnExecutionStanding, SafeDbError>,
): Result<ChatTurnRunStart, SafeDbError> => {
  if (
    Result.isError(written) &&
    isPgConstraintError(
      written.error,
      PG_ERROR.UNIQUE_VIOLATION,
      CHAT_TURN_RUN_ID_INDEX,
    )
  ) {
    return Result.ok("run-taken");
  }
  return written;
};

/** Bind the owned turn before pre-dispatch work without changing its expiry. */
export const bindChatTurnRunId = async ({
  execution,
  runId,
  safeDb,
}: {
  execution: ChatTurnExecution;
  runId: string;
  safeDb: SafeDb;
}): Promise<Result<ChatTurnRunStart, SafeDbError>> =>
  classifyRunIdWrite(
    await writeChatTurnRunOwnership({ execution, runId, safeDb, mode: "bind" }),
  );

/**
 * Start the run `runId` for a claimed execution, immediately before provider
 * dispatch: bind the client-minted run id to the turn and start the run's
 * lease, in one conditional write. The renewal, not the earlier claim, makes
 * the owner's lease start when its run does, whatever preflight took. A run id
 * that already names another turn of the organization is refused by the
 * unique index, which sees turns this caller cannot read and settles a race.
 */
export const startChatTurnRun = async ({
  execution,
  runId,
  safeDb,
}: {
  execution: ChatTurnExecution;
  runId: string;
  safeDb: SafeDb;
}): Promise<Result<ChatTurnRunStart, SafeDbError>> => {
  const started = await renewChatTurnExecutionLease({
    execution,
    runId,
    safeDb,
  });
  return classifyRunIdWrite(started);
};

/** Advisory preflight check; startChatTurnRun remains the atomic run-id fence. */
export const isChatTurnRunIdTaken = async ({
  execution,
  runId,
  safeDb,
}: {
  execution: ChatTurnExecution;
  runId: string;
  safeDb: SafeDb;
}): Promise<Result<boolean, SafeDbError>> =>
  await safeDb(async (tx) => {
    const result = await tx.execute(sql`
      SELECT public.chat_turn_run_id_taken(
        ${execution.id}::uuid,
        ${execution.executionId}::uuid,
        ${runId}::text
      ) AS taken
    `);
    const row = executedRows(result).at(0);
    const taken = isRecord(row) ? row["taken"] : undefined;
    if (typeof taken !== "boolean") {
      panic("Chat turn run-id lookup returned an invalid value");
    }
    return taken;
  });

/**
 * Where an execution stands with its turn: still owning it, owning it with a
 * stop requested (it must end the turn), or no longer owning it.
 */
type ChatTurnExecutionStanding = "lost" | "owned" | "stop-requested";

const ownedByExecution = (execution: ChatTurnExecution) =>
  and(
    eq(chatTurns.id, execution.id),
    eq(chatTurns.executionId, execution.executionId),
    lifecycleIs(chatTurns.status, "running"),
  );

const standingOf = (
  row: { cancelRequestedAt: Date | null } | undefined,
): ChatTurnExecutionStanding => {
  if (row === undefined) {
    return "lost";
  }
  return row.cancelRequestedAt === null ? "owned" : "stop-requested";
};

/**
 * Read an execution's standing without renewing its lease: how an owner on
 * one instance learns of a stop requested on another.
 */
export const readChatTurnExecutionStanding = async ({
  execution,
  safeDb,
}: {
  execution: ChatTurnExecution;
  safeDb: SafeDb;
}): Promise<Result<ChatTurnExecutionStanding, SafeDbError>> =>
  await safeDb(async (tx) => {
    const rows = await tx
      .select({ cancelRequestedAt: chatTurns.cancelRequestedAt })
      .from(chatTurns)
      .where(ownedByExecution(execution))
      .limit(1);
    return standingOf(rows.at(0));
  });

type SettleChatTurnProps = {
  assistantMessageId: SafeId<"chatMessage"> | null;
  execution: ChatTurnExecution;
  failureCode?: ChatTurnFailureCode | undefined;
  failureRetryable?: boolean | undefined;
  outcome: ChatTurnOutcome;
  pings: ChatRunPings;
  tx: Transaction;
};

/**
 * How a settlement went: stored, refused because the user's stop committed
 * first (the owner must settle as that stop instead), or refused because the
 * execution no longer owns the turn.
 */
type ChatTurnSettlementResult = "not-owned" | "settled" | "stop-requested";

/**
 * Compare-and-set one running execution to exactly one durable outcome.
 * Anything but "settled" is a stale or overtaken settlement; callers must fail
 * the enclosing transaction instead of acknowledging it. The stop request and
 * this write both lock the turn row, so exactly one of them lands first.
 */
export const settleChatTurnOnTx = async ({
  assistantMessageId,
  execution,
  failureCode,
  failureRetryable,
  outcome,
  pings,
  tx,
}: SettleChatTurnProps): Promise<ChatTurnSettlementResult> => {
  const settledAt = databaseNow();
  const base = {
    ...closeActiveTiming(),
    timingMessageId: assistantMessageId ?? chatTurns.timingMessageId,
    cancellationReason: null,
    executionId: null,
    leaseExpiresAt: null,
  } as const;

  const values = (() => {
    switch (outcome.type) {
      case "awaiting-user":
        if (assistantMessageId === null) {
          return null;
        }
        return {
          ...base,
          assistantMessageId,
          failureCode: null,
          failureRetryable: null,
          interactionToolCallId: outcome.interaction.toolCallId,
          interactionType: outcome.interaction.type,
          interruptionReason: null,
          settledAt: null,
          status: "awaiting-user" as const,
        };
      // A paused turn owes nothing and runs nothing: its row settles
      // completed (`CHAT_TURN_STATUS_OF_OUTCOME`), the stored message carries
      // the pause, and the user's next message starts the next turn.
      case "completed":
      case "paused":
        if (assistantMessageId === null) {
          return null;
        }
        return {
          ...base,
          assistantMessageId,
          failureCode: null,
          failureRetryable: null,
          interactionToolCallId: null,
          interactionType: null,
          interruptionReason: null,
          settledAt,
          status: CHAT_TURN_STATUS_OF_OUTCOME[outcome.type],
        };
      case "cancelled":
        return {
          ...base,
          assistantMessageId: null,
          cancellationReason: outcome.reason,
          failureCode: null,
          failureRetryable: null,
          interactionToolCallId: null,
          interactionType: null,
          interruptionReason: null,
          settledAt,
          status: "cancelled" as const,
        };
      case "failed":
        if (assistantMessageId === null) {
          return null;
        }
        return {
          ...base,
          assistantMessageId,
          // Admission detail belongs to the server-owned message metadata;
          // the row uses the existing boundary-refusal code accepted by its CHECK.
          failureCode:
            outcome.refusal === undefined
              ? (failureCode ?? AI_ERROR_FAILURE_CODE[outcome.error])
              : "boundary-refusal",

          failureRetryable:
            outcome.refusal === undefined
              ? (failureRetryable ?? AI_ERROR_RETRYABLE[outcome.error])
              : false,
          interactionToolCallId: null,
          interactionType: null,
          interruptionReason: null,
          settledAt,
          status: "failed" as const,
        };
      case "interrupted":
        return {
          ...base,
          assistantMessageId: null,
          failureCode: null,
          failureRetryable: null,
          interactionToolCallId: null,
          interactionType: null,
          interruptionReason: outcome.reason,
          settledAt,
          status: "interrupted" as const,
        };
      default:
        outcome satisfies never;
        return panic(`Unhandled outcome: ${String(outcome)}`);
    }
  })();

  if (values === null) {
    return "not-owned";
  }

  const isUserStop =
    outcome.type === "cancelled" && outcome.reason === USER_STOP_OUTCOME.reason;
  const written = await writeOwnedChatTurnOnTx({
    execution,
    honoursStop: !isUserStop,
    pings,
    tx,
    values,
  });
  if (written.type !== "written") {
    return written.type;
  }
  const settled = written.row;
  await closeChatRunLogOnTx({
    organizationId: settled.organizationId,
    runId: settled.runId,
    turnId: settled.id,
    tx,
  });
  await holdChatQueueAfterTurnOnTx({
    outcome: outcome.type,
    threadId: settled.threadId,
    turnId: settled.id,
    tx,
  });
  return "settled";
};

/**
 * The one write that moves a running turn its execution owns to the turn's
 * next status: a compare-and-set on the owning execution and, unless the
 * write is the member's stop itself, on no stop request. The stop request
 * and this write both lock the turn row, so exactly one of them lands first.
 * Says which refused it when it did not land.
 */
const writeOwnedChatTurnOnTx = async ({
  execution,
  honoursStop,
  pings,
  tx,
  values,
}: {
  execution: ChatTurnExecution;
  /** Whether a stop request recorded first refuses the write. */
  honoursStop: boolean;
  pings: ChatRunPings;
  tx: Transaction;
  values: PgUpdateSetSource<typeof chatTurns>;
}) => {
  const owned = ownedByExecution(execution);
  // audit: skip — internal lifecycle settlement; the assistant message mutation is audited in this transaction
  const updated = await tx
    .update(chatTurns)
    .set(values)
    .where(
      honoursStop ? and(owned, isNull(chatTurns.cancelRequestedAt)) : owned,
    )
    .returning({
      ...CHAT_RUN_OWNER_COLUMNS,
      id: chatTurns.id,
      runId: chatTurns.runId,
    });
  recordChatRunOwners(pings, updated);
  const [row, ...others] = updated;
  if (row !== undefined && others.length === 0) {
    return { type: "written", row } as const;
  }
  const stillOwned = await tx
    .select({ id: chatTurns.id })
    .from(chatTurns)
    .where(owned)
    .limit(1);
  return {
    type: stillOwned.length === 1 ? "stop-requested" : "not-owned",
  } as const;
};

/**
 * How long a released turn waits for another task to adopt it before the
 * reaper ends it as `owner-lost`: past a restart of a single-task
 * deployment, and under the page's 180 s reconnect window.
 */
const CHAT_TURN_ADOPT_BY_MS = 90_000;

/** How a release went; see `ChatTurnSettlementResult` for the refusals. */
type ChatTurnReleaseResult =
  | { type: "released"; turn: ReleasedChatTurn }
  | { type: "not-owned" }
  | { type: "stop-requested" };

/**
 * Release the running turn `execution` owns to another task, with its answer
 * so far stored as `assistantMessageId`: the planned `hand-over` transition,
 * written as one compare-and-set on the owning execution and no stop request.
 * The turn keeps its active time, its run log stays open for the adopter,
 * and its queue waits (`CHAT_QUEUE_AFTER_TURN`). Like a settlement it does
 * not take the thread lock; the adopter's claim does.
 */
export const releaseChatTurnOnTx = async ({
  assistantMessageId,
  execution,
  pings,
  tx,
}: {
  assistantMessageId: SafeId<"chatMessage">;
  execution: ChatTurnExecution;
  pings: ChatRunPings;
  tx: Transaction;
}): Promise<ChatTurnReleaseResult> => {
  const owned = ownedByExecution(execution);
  const current = (
    await tx
      .select({
        adoptBy:
          sql<Date>`now() + ${CHAT_TURN_ADOPT_BY_MS} * interval '1 millisecond'`.mapWith(
            chatTurns.leaseExpiresAt,
          ),
        id: chatTurns.id,
        leaseExpiresAt: chatTurns.leaseExpiresAt,
        threadId: chatTurns.threadId,
        userMessageId: chatTurns.userMessageId,
      })
      .from(chatTurns)
      .where(owned)
      .limit(1)
  ).at(0);
  if (current === undefined) {
    return { type: "not-owned" };
  }
  const planned = planChatTurnTransition(
    {
      executionId: execution.executionId,
      id: current.id,
      leaseExpiresAt:
        current.leaseExpiresAt ?? panic("A running chat turn has no lease"),
      status: "running",
      threadId: current.threadId,
      userMessageId: current.userMessageId,
    },
    { type: "hand-over", adoptBy: current.adoptBy, assistantMessageId },
  );
  if (planned.type !== "applied" || planned.state.status !== "handed-over") {
    return panic("A running chat turn cannot be handed over");
  }
  const handedOver = planned.state;
  const written = await writeOwnedChatTurnOnTx({
    execution,
    honoursStop: true,
    pings,
    tx,
    values: {
      assistantMessageId: handedOver.assistantMessageId,
      executionId: null,
      interactionToolCallId: null,
      interactionType: null,
      leaseExpiresAt: handedOver.adoptBy,
      status: handedOver.status,
    },
  });
  if (written.type !== "written") {
    return { type: written.type };
  }
  const { row } = written;
  await holdChatQueueAfterTurnOnTx({
    outcome: handedOver.status,
    threadId: row.threadId,
    turnId: row.id,
    tx,
  });
  return {
    type: "released",
    turn: {
      organizationId: row.organizationId,
      threadId: row.threadId,
      turnId: row.id,
      userId: brandPersistedUserId(row.userId),
    },
  };
};

/** Read an execution's clock anchor, including its just-settled outcome. */
export const readChatTurnTiming = async ({
  execution,
  safeDb,
}: {
  execution: ChatTurnExecution;
  safeDb: SafeDb;
}): Promise<Result<ChatTurnTiming | null, SafeDbError>> =>
  await safeDb(async (tx) => {
    const rows = await tx
      .select({
        timing: messageTurnTiming({
          messageId: chatTurns.timingMessageId,
          threadId: chatTurns.threadId,
          fallbackTurnId: chatTurns.id,
        }),
      })
      .from(chatTurns)
      .where(
        and(
          eq(chatTurns.id, execution.id),
          or(
            eq(chatTurns.executionId, execution.executionId),
            isNull(chatTurns.executionId),
          ),
        ),
      )
      .limit(1);
    const row = rows.at(0);
    return row?.timing ?? null;
  });
