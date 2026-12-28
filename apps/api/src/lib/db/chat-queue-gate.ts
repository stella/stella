import { panic } from "better-result";
import { and, eq, getColumns, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
  type ChatQueueHoldReason,
  type QueuedMessageFilesOnRemove,
} from "@stll/api-contract/chat-queue";
import { CHAT_RUN_TARGET_KIND } from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";

import { lifecycleIn } from "@/api/db/literal-comparison";
import { SETTING_USER_ID } from "@/api/db/rls";
import {
  chatKeptQueuedMessages,
  chatMessages,
  chatQueuedMessages,
  chatQueueHolds,
  chatThreads,
  chatTurns,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import {
  lockChatThreadForTurnOnTx,
  requireChatThreadRow,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import {
  chatQueuedMessageHeld,
  requireLegalHoldFence,
} from "@/api/lib/workspaces/legal-holds/holds";

/**
 * When a thread's queue may send, and the writes that keep it consistent
 * with the thread's turns: holds, and taking the next message for a turn.
 * Every write here runs under the thread lock, so this module reads no
 * message content and decides nothing about a turn.
 */

/** Whether `id` was sent: it is a stored message of the thread. */
export const wasSentOnTx = async ({
  id,
  threadId,
  tx,
}: {
  id: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<boolean> =>
  (
    await tx
      .select({ id: chatMessages.id })
      .from(chatMessages)
      .where(and(eq(chatMessages.id, id), eq(chatMessages.threadId, threadId)))
      .limit(1)
  ).length === 1;

/** Delete the hold once its thread has nothing queued (one hold, only with rows). */
const dropHoldOfEmptyQueueOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  // audit: skip — a hold only describes why queued messages wait; with none left it describes nothing
  await tx
    .delete(chatQueueHolds)
    .where(
      and(
        eq(chatQueueHolds.threadId, threadId),
        sql`NOT EXISTS (SELECT 1 FROM ${chatQueuedMessages} WHERE ${chatQueuedMessages.threadId} = ${threadId})`,
      ),
    );
};

/**
 * Number the thread's queue 1..n again after messages left it. The caller
 * holds the thread lock.
 */
const renumberChatQueueOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const ordered = tx
    .select({
      id: chatQueuedMessages.id,
      place:
        sql<number>`row_number() OVER (ORDER BY ${chatQueuedMessages.position}, ${chatQueuedMessages.createdAt}, ${chatQueuedMessages.id})::integer`.as(
          "place",
        ),
    })
    .from(chatQueuedMessages)
    .where(eq(chatQueuedMessages.threadId, threadId))
    .as("ordered");
  const renumber = replayWrite(chatQueuedMessages, {
    position: sql`${ordered.place}`,
    // Moving up is not an edit of the message.
    updatedAt: sql`${chatQueuedMessages.updatedAt}`,
  });
  // audit: skip — renumbering what is still queued after one was sent or ended
  await tx
    .update(chatQueuedMessages)
    .set(renumber.set)
    .from(ordered)
    .where(and(eq(chatQueuedMessages.id, ordered.id), renumber.setWhere));
};

/** Why a queued message could not be taken back. */
type QueuedMessageMissed =
  { type: "changed" } | { type: "sent" } | { type: "not-found" };

/**
 * What a queued message's own wait for its sender's computer amounts to:
 * `running` while a `computer-away` hold stands, `expired` once it waited
 * `CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS` in all (only the member's Resume or Send
 * now lets it go again), `idle` otherwise: never waited, or interrupted
 * before that.
 */
export type ComputerWait = "expired" | "running" | "idle";

/**
 * The wait of a `chat_queued_messages` row, by the database's clock. An open
 * wait counts only under the hold it belongs to.
 */
export const computerWaitSql = sql<ComputerWait>`(
  SELECT CASE
    WHEN extract(epoch FROM w.until - ${chatQueuedMessages.computerWaitStartedAt}) * 1000
      >= ${CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS} THEN 'expired'
    WHEN ${chatQueuedMessages.computerWaitStartedAt} IS NOT NULL
      AND ${chatQueuedMessages.computerWaitEndedAt} IS NULL
      AND w.until IS NOT NULL THEN 'running'
    ELSE 'idle'
  END
  FROM (
    SELECT COALESCE(
      ${chatQueuedMessages.computerWaitEndedAt},
      (
        SELECT now() FROM ${chatQueueHolds}
        WHERE ${chatQueueHolds.threadId} = ${chatQueuedMessages.threadId}
          AND ${chatQueueHolds.reason} = ${CHAT_QUEUE_HOLD_REASON.computerAway}
      )
    ) AS until
  ) w
)`;

/**
 * Whether the stored send of queued message `q` runs on its sender's computer,
 * as far as it says (`waitsForComputer` in the queue's store).
 */
const requestWaitsForComputerSql = sql`COALESCE(
  q.request -> 'runTarget' ->> 'kind',
  q.request -> 'shownPlace' ->> 'kind'
) IS DISTINCT FROM ${CHAT_RUN_TARGET_KIND.cloud}`;

/**
 * The CTE every statement that ends a thread's `computer-away` hold carries,
 * so no wait goes on counting without its hold. The waits are read from the
 * snapshot in which the hold still stands. `now()` is when the transaction
 * began, which may be before a wait another one started. `when` is the
 * condition the statement ends the hold under, if it has one.
 */
const endedComputerWaitsCte = (
  threadId: SafeId<"chatThread">,
  when = sql`true`,
) => sql`
  ended_waits AS (
    UPDATE chat_queued_messages q
    SET computer_wait_ended_at = GREATEST(q.computer_wait_started_at, now())
    FROM chat_queue_holds h
    WHERE ${when}
      AND h.thread_id = ${threadId}
      AND h.reason = ${CHAT_QUEUE_HOLD_REASON.computerAway}
      AND q.thread_id = h.thread_id
      AND q.computer_wait_started_at IS NOT NULL
      AND q.computer_wait_ended_at IS NULL
  )`;

/**
 * The message a thread's queue sends next: its first by position whose wait
 * for the computer has not expired, so an expired one blocks nobody. With
 * nothing but expired messages left it is the first of those, which holds the
 * queue. The one place that says so; every reader of the head goes through it.
 */
export const nextQueuedMessageIdSql = (
  threadId: SafeId<"chatThread"> | typeof chatQueueHolds.threadId,
) => sql<SafeId<"chatMessage"> | null>`(
  SELECT ${chatQueuedMessages.id} FROM ${chatQueuedMessages}
  WHERE ${chatQueuedMessages.threadId} = ${threadId}
  ORDER BY ${computerWaitSql} = 'expired', ${chatQueuedMessages.position}
  LIMIT 1
)`;

/**
 * Release a `send-refused` hold that names a message no longer next: it said
 * why that message did not go, and the drain looks at the new one. Every
 * change of which message is next (one queued, moved or removed) ends with
 * this. What the named message itself waited for stays with it. The caller
 * holds the thread lock.
 */
export const releaseRefusalOfPassedMessageOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const passed = await tx
    .select({ threadId: chatQueueHolds.threadId })
    .from(chatQueueHolds)
    .where(
      and(
        eq(chatQueueHolds.threadId, threadId),
        eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.sendRefused),
        sql`${chatQueueHolds.queuedMessageId} IS DISTINCT FROM ${nextQueuedMessageIdSql(threadId)}`,
      ),
    )
    .limit(1);
  if (passed.length > 0) {
    await releaseChatQueueOnTx({ threadId, tx });
  }
};

/**
 * Forget the waits of the messages of `which` that a member's click sends: an
 * expired one may go again, and the next time one waits for the computer it
 * waits the full time. The caller holds the thread lock.
 */
const resetComputerWaitsOnTx = async ({
  threadId,
  tx,
  which,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  which: SQL;
}): Promise<void> => {
  const reset = replayWrite(chatQueuedMessages, {
    computerWaitStartedAt: null,
    computerWaitEndedAt: null,
    // The member's click is not an edit of the message.
    updatedAt: sql`${chatQueuedMessages.updatedAt}`,
  });
  // audit: skip — how long a message waited is not its content; the send it lets go is audited when accepted
  await tx
    .update(chatQueuedMessages)
    .set(reset.set)
    .where(
      and(eq(chatQueuedMessages.threadId, threadId), which, reset.setWhere),
    );
};

/**
 * Send now's release of the queue: `messageId`, which the caller has moved
 * first, goes whatever it waited; the others keep their waits. The caller
 * holds the thread lock.
 */
export const releaseQueueForMessageOnTx = async ({
  messageId,
  threadId,
  tx,
}: {
  messageId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  await resetComputerWaitsOnTx({
    threadId,
    tx,
    which: eq(chatQueuedMessages.id, messageId),
  });
  await releaseChatQueueOnTx({ threadId, tx });
};

/**
 * Resume the queue as `userId`: release its hold and start the waits of their
 * own messages again. Another member's message that expired goes only on that
 * member's click, so a queue left with those alone stays held and answers
 * `others-expired`.
 *
 * While a message still waits its turn, Resume sends that one, as the queue's
 * notice says, and an expired one keeps its own Send now; it lets expired
 * messages go when nothing else is left. The caller holds the thread lock.
 */
export const resumeChatQueueOnTx = async ({
  threadId,
  tx,
  userId,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
}): Promise<"resumed" | "others-expired"> => {
  const state = await readQueueHeadHoldAndActiveOnTx({ threadId, tx });
  const own = sql`${chatQueuedMessages.userId} = ${userId}`;
  await resetComputerWaitsOnTx({
    threadId,
    tx,
    which:
      state?.head.computerWait === "expired"
        ? own
        : sql`${own} AND ${computerWaitSql} <> 'expired'`,
  });
  // Still held by expired messages: none of them was this member's.
  if ((await readExpiredChatQueueHoldOnTx({ threadId, tx })) !== null) {
    return "others-expired";
  }
  await releaseChatQueueOnTx({ threadId, tx });
  return "resumed";
};

type QueuedMessageAtRevision = {
  id: SafeId<"chatMessage">;
  revision: number;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
};

/** The queued message `id` as the caller read it, in the enclosing statement. */
const queuedAtRevision = ({
  id,
  revision,
  threadId,
}: Omit<QueuedMessageAtRevision, "tx">) =>
  and(
    eq(chatQueuedMessages.id, id),
    eq(chatQueuedMessages.threadId, threadId),
    eq(chatQueuedMessages.revision, revision),
  );

/** Why no message was queued under `id` at the revision the caller read. */
const missedRemovalOnTx = async ({
  id,
  threadId,
  tx,
}: Omit<QueuedMessageAtRevision, "revision">): Promise<QueuedMessageMissed> => {
  const queued = await tx
    .select({ id: chatQueuedMessages.id })
    .from(chatQueuedMessages)
    .where(
      and(
        eq(chatQueuedMessages.id, id),
        eq(chatQueuedMessages.threadId, threadId),
      ),
    )
    .limit(1);
  if (queued.length > 0) {
    return { type: "changed" };
  }
  return (await wasSentOnTx({ id, threadId, tx }))
    ? { type: "sent" }
    : { type: "not-found" };
};

/** A message that left the queue without being sent. */
export type EndedQueuedMessage = {
  id: SafeId<"chatMessage">;
  request: unknown;
  /** The chat files the enqueue stored for it. */
  uploadedFileIds: SafeId<"userFile">[];
  /** `kept` while a legal hold retains the chat (`chatKeptQueuedMessages`). */
  outcome: "deleted" | "kept";
};

type EndQueuedMessagesOptions = {
  /** What becomes of the files of a kept one (`chatKeptQueuedMessages`). */
  filesOnRemove: QueuedMessageFilesOnRemove;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  /** Which of the thread's queued messages. */
  which: SQL | undefined;
};

/** Every column of a queued message, under the name its kept row has it. */
type KeptQueuedMessageColumn =
  | "id"
  | "messageId"
  | "endedAt"
  | "filesOnRemove"
  | Exclude<keyof typeof chatQueuedMessages.$inferSelect, "id">;

/**
 * End the messages `which` names of a thread's queue, which are not sent any
 * more: the queue holds only what is still to be sent. One a legal hold
 * retains moves to `chatKeptQueuedMessages` as it is, in the statement that
 * takes it out (`deleteReleasedQueuedMessages` finishes those). The queue
 * keeps positions 1..n, and no hold of an ended message or of a queue with
 * nothing left in it. The caller holds the organization's hold fence and then
 * the thread lock, and records what ended.
 */
export const endQueuedMessagesOnTx = async ({
  filesOnRemove,
  organizationId,
  threadId,
  tx,
  which,
}: EndQueuedMessagesOptions): Promise<EndedQueuedMessage[]> => {
  requireLegalHoldFence(tx, organizationId);
  requireChatThreadRow(tx, threadId);
  const ended = tx.$with("ended_queued_messages").as(
    // audit: skip — the caller records in its own entry what ended
    tx
      .delete(chatQueuedMessages)
      .where(and(eq(chatQueuedMessages.threadId, threadId), which))
      .returning({
        ...getColumns(chatQueuedMessages),
        held: chatQueuedMessageHeld.as("held"),
      }),
  );
  const kept = tx.$with("kept_queued_messages").as(
    tx
      .insert(chatKeptQueuedMessages)
      .select(
        tx
          .select({
            id: sql`gen_random_uuid()`.as("id"),
            messageId: ended.id,
            organizationId: ended.organizationId,
            workspaceId: ended.workspaceId,
            userId: ended.userId,
            threadId: ended.threadId,
            position: ended.position,
            request: ended.request,
            revision: ended.revision,
            acceptedApprovals: ended.acceptedApprovals,
            uploadedFileIds: ended.uploadedFileIds,
            steeredRevision: ended.steeredRevision,
            computerWaitStartedAt: ended.computerWaitStartedAt,
            computerWaitEndedAt: ended.computerWaitEndedAt,
            sweptAt: ended.sweptAt,
            createdAt: ended.createdAt,
            updatedAt: ended.updatedAt,
            endedAt: sql`now()`.as("ended_at"),
            filesOnRemove: sql`${filesOnRemove}::text`.as("files_on_remove"),
          } satisfies Record<KeptQueuedMessageColumn, unknown>)
          .from(ended)
          .where(sql`${ended.held}`),
      )
      .returning({ id: chatKeptQueuedMessages.id }),
  );
  const messages = await tx
    .with(ended, kept)
    .select({
      id: ended.id,
      request: ended.request,
      uploadedFileIds: ended.uploadedFileIds,
      held: ended.held,
    })
    .from(ended);
  if (messages.length > 0) {
    await renumberChatQueueOnTx({ threadId, tx });
    await dropHoldOfEmptyQueueOnTx({ threadId, tx });
    await releaseRefusalOfPassedMessageOnTx({ threadId, tx });
  }
  return messages.map(({ held, ...message }) => ({
    ...message,
    outcome: held ? "kept" : "deleted",
  }));
};

/**
 * End a queued message at the revision the caller read: its sender or the
 * thread's owner takes it back, or a running turn took it as a steer
 * (`endQueuedMessagesOnTx`, whose locks this needs). One edited since stays
 * and answers `changed`.
 */
export const withdrawQueuedChatMessageOnTx = async ({
  filesOnRemove,
  id,
  organizationId,
  revision,
  threadId,
  tx,
}: QueuedMessageAtRevision &
  Pick<EndQueuedMessagesOptions, "filesOnRemove" | "organizationId">): Promise<
  { type: "withdrawn"; message: EndedQueuedMessage } | QueuedMessageMissed
> => {
  const [message] = await endQueuedMessagesOnTx({
    filesOnRemove,
    organizationId,
    threadId,
    tx,
    which: queuedAtRevision({ id, revision, threadId }),
  });
  return message === undefined
    ? await missedRemovalOnTx({ id, threadId, tx })
    : { type: "withdrawn", message };
};

export type ChatQueueHoldWrite =
  | { reason: "member" | "usage-limit" | "computer-away" }
  | { reason: "turn-failed" | "turn-interrupted"; turnId: SafeId<"chatTurn"> }
  | {
      reason: "send-refused";
      queuedMessageId: SafeId<"chatMessage">;
      refusalCode: string;
    };

/** The hold of a queue left with messages that waited out their time alone,
 *  naming the first of them. */
export const expiredComputerWaitHold = (
  queuedMessageId: SafeId<"chatMessage">,
) =>
  ({
    reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
    queuedMessageId,
    refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
  }) as const satisfies ChatQueueHoldWrite;

const isExpiredComputerWaitHold = (hold: ChatQueueHoldWrite): boolean =>
  hold.reason === CHAT_QUEUE_HOLD_REASON.sendRefused &&
  hold.refusalCode === CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired;

/**
 * Hold the thread's queue, only while it has queued messages. A member's pause
 * replaces a `computer-away` hold so the queue does not send when the computer
 * comes back; every other existing hold stands until released.
 *
 * Under a `computer-away` hold every queued message bound for the computer
 * waits for it, each on its own clock: one interrupted before goes on from
 * the time it had waited, not from the start.
 */
export const holdChatQueueOnTx = async ({
  hold,
  threadId,
  tx,
}: {
  hold: ChatQueueHoldWrite;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const values = (() => {
    switch (hold.reason) {
      case "member":
      case "usage-limit":
      case "computer-away":
        return { turnId: null, queuedMessageId: null, refusalCode: null };
      case "turn-failed":
      case "turn-interrupted":
        return {
          turnId: hold.turnId,
          queuedMessageId: null,
          refusalCode: null,
        };
      case "send-refused":
        return {
          turnId: null,
          queuedMessageId: hold.queuedMessageId,
          refusalCode: hold.refusalCode,
        };
      default:
        hold satisfies never;
        return panic("Unhandled queue hold");
    }
  })();
  // Tenant columns come from the thread, and the row is written only while
  // the thread has a queued message. It names who held the queue: the
  // member whose session writes it (the thread's owner or a co-worker), or
  // the owner when a connection with no member writes it.
  // The table is named in the text so the conflict target reads as this
  // table's key, not a chat turn's (scripts/check-online-index-dependencies.ts).
  const replacesComputerAway =
    hold.reason === CHAT_QUEUE_HOLD_REASON.member ||
    hold.reason === CHAT_QUEUE_HOLD_REASON.sendRefused;
  const whenHeld = replacesComputerAway
    ? sql`DO UPDATE SET
          user_id = EXCLUDED.user_id,
          reason = EXCLUDED.reason,
          turn_id = EXCLUDED.turn_id,
          queued_message_id = EXCLUDED.queued_message_id,
          refusal_code = EXCLUDED.refusal_code,
          created_at = now()
        WHERE chat_queue_holds.reason = ${CHAT_QUEUE_HOLD_REASON.computerAway}`
    : sql`DO NOTHING`;
  const placeHold = sql`
    INSERT INTO chat_queue_holds (
      thread_id, organization_id, workspace_id, user_id, reason,
      turn_id, queued_message_id, refusal_code
    )
    SELECT ct.id, ct.organization_id, ct.workspace_id,
      COALESCE(
        NULLIF((SELECT pg_catalog.current_setting(${SETTING_USER_ID}, true)), ''),
        ct.user_id
      ),
      ${hold.reason}, ${values.turnId}::uuid, ${values.queuedMessageId}::uuid,
      ${values.refusalCode}::text
    FROM ${chatThreads} ct
    WHERE ct.id = ${threadId}
      AND EXISTS (
        SELECT 1 FROM ${chatQueuedMessages} q WHERE q.thread_id = ${threadId}
      )
    ON CONFLICT (thread_id) ${whenHeld}`;
  const statement = (() => {
    if (hold.reason === CHAT_QUEUE_HOLD_REASON.computerAway) {
      // A wait left open without a hold (an older server released it) is not
      // continued: nothing says when it stopped waiting.
      return sql`
        WITH placed AS (${placeHold} RETURNING thread_id, created_at),
        standing AS (
          SELECT thread_id, created_at, true AS is_new FROM placed
          UNION ALL
          SELECT thread_id, created_at, false FROM chat_queue_holds
          WHERE thread_id = ${threadId}
            AND reason = ${CHAT_QUEUE_HOLD_REASON.computerAway}
        )
        UPDATE chat_queued_messages q
        SET computer_wait_started_at = CASE
              WHEN q.computer_wait_ended_at IS NULL
                THEN GREATEST(standing.created_at, q.created_at)
              ELSE now() - (q.computer_wait_ended_at - q.computer_wait_started_at)
            END,
            computer_wait_ended_at = NULL
        FROM standing
        WHERE q.thread_id = standing.thread_id
          AND ${requestWaitsForComputerSql}
          AND (
            standing.is_new
            OR q.computer_wait_started_at IS NULL
            OR q.computer_wait_ended_at IS NOT NULL
          )`;
    }
    return replacesComputerAway
      ? sql`WITH ${endedComputerWaitsCte(threadId)} ${placeHold}`
      : placeHold;
  })();
  // audit: skip — a hold records why queued messages wait; the turn or refusal that caused it is recorded where it happened
  await tx.execute(statement);
};

/** Release the thread's queue: the member resumed it or sent a message. */
export const releaseChatQueueOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  // audit: skip — releasing a hold changes no stored content; the send or resume that released it is the record
  await tx.execute(sql`
    WITH ${endedComputerWaitsCte(threadId)}
    DELETE FROM chat_queue_holds WHERE thread_id = ${threadId}
  `);
};

/**
 * Whether a member's new message may start a turn now: `admitted`, or why it
 * waits. A plain message never replaces a turn that waits on the member, and
 * never goes ahead of messages queued before it that nothing holds (the queue
 * sends those as soon as the thread is free). A held queue does not stop it:
 * the member's message is their next word, so it releases the hold and the
 * queue waits behind its turn. Nor do messages that waited out their time for
 * the computer, which wait for the member's click alone.
 */
export type MemberMessageAdmission =
  "admitted" | "turn-awaiting-member" | "queued-ahead" | "ended";

/**
 * Admit a member's new message, releasing a held queue in the same statement
 * when it is admitted. When a message with the same id already waits in this
 * thread's queue, the send is refused as `queued-ahead` and any hold stays
 * untouched, so the waiting copy and its files remain in the queue. A message
 * that ended in this queue and is kept is refused as `ended`: nothing brings
 * it back. The caller holds the thread lock and has refused a running turn; a
 * refusal changes nothing.
 *
 * The one admission of a message, whether its turn starts now or it first
 * waits for the member's computer: what it does to a held queue does not
 * depend on whether a computer is connected.
 */
export const admitMemberMessageOnTx = async ({
  messageId,
  threadId,
  tx,
}: {
  messageId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<MemberMessageAdmission> => {
  const admitted = sql`NOT (SELECT yes FROM awaiting)
          AND NOT (SELECT yes FROM same_id)
          AND NOT (SELECT yes FROM kept)`;
  // One statement on the send path: the waiting turn and any queued or kept
  // message with this id are read once, the hold is released only when none is,
  // and a queue the statement did not release was either not held or already
  // holds this message id.
  // audit: skip — releasing a hold changes no stored content; the message it admits is audited in this transaction
  const row = executedRows(
    await tx.execute(sql`
      WITH awaiting AS (
        SELECT EXISTS (
          SELECT 1 FROM ${chatTurns}
          WHERE ${chatTurns.threadId} = ${threadId}
            AND ${chatTurns.status} = 'awaiting-user'
        ) AS yes
      ), same_id AS (
        SELECT EXISTS (
          SELECT 1 FROM ${chatQueuedMessages}
          WHERE ${chatQueuedMessages.threadId} = ${threadId}
            AND ${chatQueuedMessages.id} = ${messageId}
        ) AS yes
      ), kept AS (
        SELECT EXISTS (
          SELECT 1 FROM ${chatKeptQueuedMessages}
          WHERE ${chatKeptQueuedMessages.threadId} = ${threadId}
            AND ${chatKeptQueuedMessages.messageId} = ${messageId}
        ) AS yes
      ), released AS (
        DELETE FROM ${chatQueueHolds}
        WHERE ${chatQueueHolds.threadId} = ${threadId}
          AND ${admitted}
        RETURNING ${chatQueueHolds.threadId}
      ), ${endedComputerWaitsCte(threadId, admitted)}
      SELECT
        (SELECT yes FROM awaiting) AS awaiting,
        (SELECT yes FROM same_id) AS same_id,
        (SELECT yes FROM kept) AS kept,
        EXISTS (SELECT 1 FROM released) AS released,
        EXISTS (
          SELECT 1 FROM ${chatQueuedMessages}
          WHERE ${chatQueuedMessages.threadId} = ${threadId}
            AND ${computerWaitSql} <> 'expired'
        ) AS queued
    `),
  ).at(0);
  if (!isRecord(row)) {
    return panic("The member message admission returned no row");
  }
  if (row["awaiting"] === true) {
    return "turn-awaiting-member";
  }
  if (row["same_id"] === true) {
    return "queued-ahead";
  }
  if (row["kept"] === true) {
    return "ended";
  }
  return row["queued"] === true && row["released"] !== true
    ? "queued-ahead"
    : "admitted";
};

/** The next queued message (`nextQueuedMessageIdSql`), as stored. */
export type QueuedChatHead = {
  id: SafeId<"chatMessage">;
  revision: number;
  userId: string;
  /** The stored send; `parseQueuedChatSend` reads it. */
  request: unknown;
  /** The level it was accepted at; null for a row stored without one. */
  acceptedApprovals: DesktopRunnerApprovalMode | null;
  computerWait: ComputerWait;
};

/** Whether the thread's queue may send its next message now, and which. */
export type ChatQueueGate =
  | { type: "due"; head: QueuedChatHead }
  | { type: "empty" }
  | { type: "held"; reason: ChatQueueHoldReason }
  | { type: "turn-active" };

/** The status of the thread's active turn, or undefined while it has none. */
export const readActiveChatTurnStatusOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}) =>
  (
    await tx
      .select({ status: chatTurns.status })
      .from(chatTurns)
      .where(
        and(
          eq(chatTurns.threadId, threadId),
          lifecycleIn(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
        ),
      )
      .limit(1)
  ).at(0)?.status;

const readQueueHeadHoldAndActiveOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}) => {
  const head = (
    await tx
      .select({
        id: chatQueuedMessages.id,
        revision: chatQueuedMessages.revision,
        userId: chatQueuedMessages.userId,
        request: chatQueuedMessages.request,
        acceptedApprovals: chatQueuedMessages.acceptedApprovals,
        computerWait: computerWaitSql,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.id, nextQueuedMessageIdSql(threadId)))
      .limit(1)
  ).at(0);
  if (head === undefined) {
    return null;
  }
  const hold = (
    await tx
      .select({
        reason: chatQueueHolds.reason,
        refusalCode: chatQueueHolds.refusalCode,
      })
      .from(chatQueueHolds)
      .where(eq(chatQueueHolds.threadId, threadId))
      .limit(1)
  ).at(0);
  const activeTurn = await readActiveChatTurnStatusOnTx({ threadId, tx });
  return { head, hold, hasActiveTurn: activeTurn !== undefined };
};

/**
 * The one gate of the queue: a queued message goes only when the thread has
 * no hold and no active turn, and its wait for the computer has not expired
 * (one behind an expired message goes in its place).
 * A turn waiting on the member is active, so no wait of any kind lets the
 * queue go; Send now ends such a turn first. The caller holds the thread lock
 * and has ended a running turn whose lease lapsed (`reserveChatTurnOnTx`).
 */
export const readChatQueueGateOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<ChatQueueGate> => {
  const state = await readQueueHeadHoldAndActiveOnTx({ threadId, tx });
  if (state === null) {
    return { type: "empty" };
  }
  if (state.hold !== undefined) {
    return { type: "held", reason: state.hold.reason };
  }
  if (state.hasActiveTurn) {
    return { type: "turn-active" };
  }
  // The drain names it in a hold when it finds it; until then it does not go.
  if (state.head.computerWait === "expired") {
    return { type: "held", reason: CHAT_QUEUE_HOLD_REASON.sendRefused };
  }
  return { type: "due", head: state.head };
};

/**
 * The hold of a queue left with expired messages alone, whether or not the
 * drain has stored it yet and whether or not a turn runs: that turn's end
 * sends none of them. Null for any other queue, and while a hold stored for
 * another reason stands.
 */
export const readExpiredChatQueueHoldOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<ReturnType<typeof expiredComputerWaitHold> | null> => {
  const state = await readQueueHeadHoldAndActiveOnTx({ threadId, tx });
  if (state?.head.computerWait !== "expired") {
    return null;
  }
  const { head, hold } = state;
  const isHeldForAnotherReason =
    hold !== undefined &&
    hold.reason !== CHAT_QUEUE_HOLD_REASON.computerAway &&
    hold.refusalCode !== CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired;
  return isHeldForAnotherReason ? null : expiredComputerWaitHold(head.id);
};

/** The queued message the sender read, by id and revision. */
export type DueQueuedChatMessage = {
  id: SafeId<"chatMessage">;
  revision: number;
};

/** Whether `id` at `revision` is still the due head of an open gate. */
const isDueHeadOnTx = async ({
  id,
  revision,
  threadId,
  tx,
}: DueQueuedChatMessage & {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<boolean> => {
  const gate = await readChatQueueGateOnTx({ threadId, tx });
  return (
    gate.type === "due" &&
    gate.head.id === id &&
    gate.head.revision === revision
  );
};

/**
 * Hold the queue for a refusal the sender met outside the thread lock, only
 * while the message it tried is still the due head: a pause, an edit, a
 * removal or a turn since then is newer than the refusal and stands. So does
 * a `computer-away` hold, unless the sender read the head under it. That its
 * wait expired is read again too: the member's click since then resets it.
 */
export const holdDueChatQueueOnTx = async ({
  allowComputerAway = false,
  head,
  hold,
  threadId,
  tx,
}: {
  allowComputerAway?: boolean;
  head: DueQueuedChatMessage;
  hold: ChatQueueHoldWrite;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<"held" | "not-due"> => {
  if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
    return "not-due";
  }
  const gate = await readDrainableChatQueueHeadOnTx({ threadId, tx });
  if (
    gate.type === "not-due" ||
    (gate.type === "computer-away" && !allowComputerAway) ||
    gate.head.id !== head.id ||
    gate.head.revision !== head.revision ||
    (isExpiredComputerWaitHold(hold) && gate.head.computerWait !== "expired")
  ) {
    return "not-due";
  }
  await holdChatQueueOnTx({ hold, threadId, tx });
  return "held";
};

/**
 * Take the queued message `id` at `revision` for the turn being accepted in
 * this transaction: it must be the due head of an open gate. Deleting it here,
 * in the transaction that stores it as a message, puts it in exactly one of
 * the two places at every commit; a later failure rolls both back. An edit
 * committed since the sender read it changed `revision`, so nothing is taken
 * and the sender starts over with the new body. A message that is not stored
 * leaves through `endQueuedMessagesOnTx`.
 */
export const takeQueuedChatMessageOnTx = async ({
  id,
  revision,
  threadId,
  tx,
}: {
  id: SafeId<"chatMessage">;
  revision: number;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<"taken" | "not-due"> => {
  if (!(await isDueHeadOnTx({ id, revision, threadId, tx }))) {
    return "not-due";
  }
  // audit: skip — the caller stores the message it sends, in this transaction
  const taken = await tx
    .delete(chatQueuedMessages)
    .where(queuedAtRevision({ id, revision, threadId }))
    .returning({ id: chatQueuedMessages.id });
  if (taken.length === 0) {
    return "not-due";
  }
  await renumberChatQueueOnTx({ threadId, tx });
  await dropHoldOfEmptyQueueOnTx({ threadId, tx });
  await releaseRefusalOfPassedMessageOnTx({ threadId, tx });
  return "taken";
};

/** Whether the thread's queue may be tried by the drain now, and its head. */
export type DrainableChatQueueHead =
  | { type: "due"; head: QueuedChatHead }
  | { type: "computer-away"; head: QueuedChatHead }
  | { type: "not-due" };

/**
 * Like `readChatQueueGateOnTx`, but also surfaces a queue held solely for
 * `computer-away` (with no active turn) so the drain can try routing it and
 * release the hold only when routing has a definite answer. Every other hold
 * reason stays closed. The caller holds the thread lock.
 */
export const readDrainableChatQueueHeadOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<DrainableChatQueueHead> => {
  const state = await readQueueHeadHoldAndActiveOnTx({ threadId, tx });
  if (state === null || state.hasActiveTurn) {
    return { type: "not-due" };
  }
  if (
    state.hold !== undefined &&
    state.hold.reason !== CHAT_QUEUE_HOLD_REASON.computerAway
  ) {
    return { type: "not-due" };
  }
  return state.hold === undefined
    ? { type: "due", head: state.head }
    : { type: "computer-away", head: state.head };
};

/**
 * Release the `computer-away` hold of `threadId` only if `head` at its exact
 * revision is still the next queued message under a `computer-away` hold with
 * no active turn, and its wait has not expired. A concurrent release, pause,
 * edit, or turn leaves it alone and answers `not-due`. The caller holds the
 * thread lock.
 */
export const releaseComputerAwayHoldOfHeadOnTx = async ({
  head,
  threadId,
  tx,
}: {
  head: DueQueuedChatMessage;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<"released" | "not-due"> => {
  const gate = await readDrainableChatQueueHeadOnTx({ threadId, tx });
  if (
    gate.type !== "computer-away" ||
    gate.head.id !== head.id ||
    gate.head.revision !== head.revision ||
    gate.head.computerWait === "expired"
  ) {
    return "not-due";
  }
  await releaseChatQueueOnTx({ threadId, tx });
  return "released";
};
