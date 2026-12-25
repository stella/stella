import { panic } from "better-result";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";

import {
  CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS,
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
  type ChatQueueHoldReason,
} from "@stll/api-contract/chat-queue";

import { SETTING_USER_ID } from "@/api/db/rls";
import {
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
import { lockChatThreadForTurnOnTx } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";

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

/** Close the gap a removed row left, so positions stay 1..n. */
const closePositionGapOnTx = async ({
  position,
  threadId,
  tx,
}: {
  position: number;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const shift = replayWrite(chatQueuedMessages, {
    position: sql`${chatQueuedMessages.position} - 1`,
  });
  // audit: skip — renumbering the remaining queue after an audited removal
  await tx
    .update(chatQueuedMessages)
    .set(shift.set)
    .where(
      and(
        eq(chatQueuedMessages.threadId, threadId),
        gt(chatQueuedMessages.position, position),
        shift.setWhere,
      ),
    );
};

export type QueuedMessageRemoval =
  | {
      type: "removed";
      request: unknown;
      /** The chat files the enqueue stored for it. */
      uploadedFileIds: SafeId<"userFile">[];
    }
  | { type: "changed" }
  | { type: "sent" }
  | { type: "not-found" };

/** When a `computer-away` hold started at `sentAt` expires (3 days later). */
export const computerAwayExpiryOf = (sentAt: Date): Date =>
  new Date(sentAt.getTime() + CHAT_QUEUE_COMPUTER_AWAY_HOLD_MS);

/**
 * Sync the thread's hold after its head message (`position = 1`) leaves
 * position 1 (removed or moved away):
 * - Under a `computer-away` hold, the new head gets its own 3 days from its
 *   own `createdAt`.
 * - Under a `send-refused` hold naming `previousHeadId` (including
 *   `computer_away_expired`), the hold belonged to that head and is cleared so
 *   the drain inspects the new head next.
 * The caller holds the thread lock.
 */
export const syncQueueHoldAfterHeadChangeOnTx = async ({
  previousHeadId,
  threadId,
  tx,
}: {
  previousHeadId: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  const hold = (
    await tx
      .select({
        reason: chatQueueHolds.reason,
        queuedMessageId: chatQueueHolds.queuedMessageId,
      })
      .from(chatQueueHolds)
      .where(eq(chatQueueHolds.threadId, threadId))
      .limit(1)
  ).at(0);
  if (hold === undefined) {
    return;
  }
  if (
    hold.reason === CHAT_QUEUE_HOLD_REASON.sendRefused &&
    hold.queuedMessageId === previousHeadId
  ) {
    // audit: skip — the refused head left position 1; the drain inspects the new head
    await tx
      .delete(chatQueueHolds)
      .where(
        and(
          eq(chatQueueHolds.threadId, threadId),
          eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.sendRefused),
          eq(chatQueueHolds.queuedMessageId, previousHeadId),
        ),
      );
    return;
  }
  if (hold.reason === CHAT_QUEUE_HOLD_REASON.computerAway) {
    const newHead = (
      await tx
        .select({ createdAt: chatQueuedMessages.createdAt })
        .from(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId))
        .orderBy(asc(chatQueuedMessages.position))
        .limit(1)
    ).at(0);
    if (newHead === undefined) {
      return;
    }
    const refresh = replayWrite(chatQueueHolds, {
      holdExpiresAt: computerAwayExpiryOf(newHead.createdAt),
    });
    // audit: skip — each queued message carries its own 3-day computer-away clock
    await tx
      .update(chatQueueHolds)
      .set(refresh.set)
      .where(
        and(
          eq(chatQueueHolds.threadId, threadId),
          eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.computerAway),
          refresh.setWhere,
        ),
      );
  }
};

/**
 * Remove a queued message at the revision the caller read, keeping positions
 * 1..n and the hold only while something is queued. One edited since
 * (another revision) stays and answers `changed`. The caller holds the
 * thread lock.
 */
export const removeQueuedChatMessageOnTx = async ({
  id,
  revision,
  threadId,
  tx,
}: {
  id: SafeId<"chatMessage">;
  revision: number;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<QueuedMessageRemoval> => {
  // audit: skip — the caller records the cancel, or stores the message it sends, in this transaction
  const [removed] = await tx
    .delete(chatQueuedMessages)
    .where(
      and(
        eq(chatQueuedMessages.id, id),
        eq(chatQueuedMessages.threadId, threadId),
        eq(chatQueuedMessages.revision, revision),
      ),
    )
    .returning({
      position: chatQueuedMessages.position,
      request: chatQueuedMessages.request,
      uploadedFileIds: chatQueuedMessages.uploadedFileIds,
    });
  if (removed === undefined) {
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
  }
  await closePositionGapOnTx({ position: removed.position, threadId, tx });
  await dropHoldOfEmptyQueueOnTx({ threadId, tx });
  if (removed.position === 1) {
    await syncQueueHoldAfterHeadChangeOnTx({
      previousHeadId: id,
      threadId,
      tx,
    });
  }
  return {
    type: "removed",
    request: removed.request,
    uploadedFileIds: removed.uploadedFileIds,
  };
};

export type ChatQueueHoldWrite =
  | { reason: "member" | "usage-limit" }
  | { reason: "computer-away"; holdExpiresAt: Date }
  | { reason: "turn-failed" | "turn-interrupted"; turnId: SafeId<"chatTurn"> }
  | {
      reason: "send-refused";
      queuedMessageId: SafeId<"chatMessage">;
      refusalCode: string;
    };

/**
 * Hold the thread's queue, only while it has queued messages. A member's pause
 * replaces a `computer-away` hold so the queue does not send when the computer
 * comes back; every other existing hold stands until released.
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
        return {
          turnId: null,
          queuedMessageId: null,
          refusalCode: null,
          holdExpiresAt: null,
        };
      case "computer-away":
        return {
          turnId: null,
          queuedMessageId: null,
          refusalCode: null,
          holdExpiresAt: hold.holdExpiresAt,
        };
      case "turn-failed":
      case "turn-interrupted":
        return {
          turnId: hold.turnId,
          queuedMessageId: null,
          refusalCode: null,
          holdExpiresAt: null,
        };
      case "send-refused":
        return {
          turnId: null,
          queuedMessageId: hold.queuedMessageId,
          refusalCode: hold.refusalCode,
          holdExpiresAt: null,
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
          hold_expires_at = EXCLUDED.hold_expires_at,
          created_at = now()
        WHERE chat_queue_holds.reason = ${CHAT_QUEUE_HOLD_REASON.computerAway}`
    : sql`DO NOTHING`;
  // audit: skip — a hold records why queued messages wait; the turn or refusal that caused it is recorded where it happened
  await tx.execute(sql`
    INSERT INTO chat_queue_holds (
      thread_id, organization_id, workspace_id, user_id, reason,
      turn_id, queued_message_id, refusal_code, hold_expires_at
    )
    SELECT ct.id, ct.organization_id, ct.workspace_id,
      COALESCE(
        NULLIF((SELECT pg_catalog.current_setting(${SETTING_USER_ID}, true)), ''),
        ct.user_id
      ),
      ${hold.reason}, ${values.turnId}::uuid, ${values.queuedMessageId}::uuid,
      ${values.refusalCode}::text, ${values.holdExpiresAt}::timestamptz
    FROM ${chatThreads} ct
    WHERE ct.id = ${threadId}
      AND EXISTS (
        SELECT 1 FROM ${chatQueuedMessages} q WHERE q.thread_id = ${threadId}
      )
    ON CONFLICT (thread_id) ${whenHeld}
  `);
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
  await tx.delete(chatQueueHolds).where(eq(chatQueueHolds.threadId, threadId));
};

/**
 * Resume the thread's queue on a member's click:
 * - An expired computer-away hold (`send-refused` with
 *   `computer_away_expired`) becomes a fresh `computer-away` hold with
 *   `now + 3 days` in this transaction so it does not expire immediately if
 *   the computer is still off; the drain releases it when the computer is
 *   ready.
 * - Any other hold is released as before.
 * The caller holds the thread lock.
 */
export const resumeChatQueueOnTx = async ({
  now = new Date(),
  threadId,
  tx,
}: {
  now?: Date;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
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
  if (
    hold?.reason === CHAT_QUEUE_HOLD_REASON.sendRefused &&
    hold.refusalCode === CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired
  ) {
    const restart = replayWrite(chatQueueHolds, {
      reason: CHAT_QUEUE_HOLD_REASON.computerAway,
      turnId: null,
      queuedMessageId: null,
      refusalCode: null,
      holdExpiresAt: computerAwayExpiryOf(now),
      createdAt: now,
    });
    // audit: skip — restarting the 3-day computer-away hold on member resume
    await tx
      .update(chatQueueHolds)
      .set(restart.set)
      .where(
        and(
          eq(chatQueueHolds.threadId, threadId),
          eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.sendRefused),
          eq(
            chatQueueHolds.refusalCode,
            CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
          ),
          restart.setWhere,
        ),
      );
    return;
  }
  await releaseChatQueueOnTx({ threadId, tx });
};

/**
 * Whether a member's new message may start a turn now: `admitted`, or why it
 * waits. A plain message never replaces a turn that waits on the member, and
 * never goes ahead of messages queued before it that nothing holds (the queue
 * sends those as soon as the thread is free). A held queue does not stop it:
 * the member's message is their next word, so it releases the hold and the
 * queue waits behind its turn.
 */
export type MemberMessageAdmission =
  "admitted" | "turn-awaiting-member" | "queued-ahead";

/**
 * Admit a member's new message, releasing a held queue in the same statement
 * when it is admitted. When a message with the same id already waits in this
 * thread's queue, the send is refused as `queued-ahead` and any hold stays
 * untouched, so the waiting copy and its files remain in the queue. The
 * caller holds the thread lock and has refused a running turn; a refusal
 * changes nothing.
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
  // One statement on the send path: the waiting turn and any queued message
  // with this id are read once, the hold is released only when neither waits,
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
      ), released AS (
        DELETE FROM ${chatQueueHolds}
        WHERE ${chatQueueHolds.threadId} = ${threadId}
          AND NOT (SELECT yes FROM awaiting)
          AND NOT (SELECT yes FROM same_id)
        RETURNING ${chatQueueHolds.threadId}
      )
      SELECT
        (SELECT yes FROM awaiting) AS awaiting,
        (SELECT yes FROM same_id) AS same_id,
        EXISTS (SELECT 1 FROM released) AS released,
        EXISTS (
          SELECT 1 FROM ${chatQueuedMessages}
          WHERE ${chatQueuedMessages.threadId} = ${threadId}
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
  return row["queued"] === true && row["released"] !== true
    ? "queued-ahead"
    : "admitted";
};

/** The next queued message, as stored. */
type QueuedChatHead = {
  id: SafeId<"chatMessage">;
  revision: number;
  userId: string;
  /** The stored send; `parseQueuedChatSend` reads it. */
  request: unknown;
  createdAt: Date;
};

/** Whether the thread's queue may send its first message now, and which. */
export type ChatQueueGate =
  | { type: "due"; head: QueuedChatHead }
  | { type: "empty" }
  | { type: "held"; reason: ChatQueueHoldReason }
  | { type: "turn-active" };

/**
 * The one gate of the queue: a queued message goes only when the thread has
 * no hold and no active turn. A turn waiting on the member is active, so no
 * wait of any kind lets the queue go; Send now ends such a turn first. The
 * caller holds the thread lock and has ended a running turn whose lease
 * lapsed (`canAcceptChatTurnOnTx`).
 */
export const readChatQueueGateOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<ChatQueueGate> => {
  const head = (
    await tx
      .select({
        id: chatQueuedMessages.id,
        revision: chatQueuedMessages.revision,
        userId: chatQueuedMessages.userId,
        request: chatQueuedMessages.request,
        createdAt: chatQueuedMessages.createdAt,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId))
      .orderBy(asc(chatQueuedMessages.position))
      .limit(1)
  ).at(0);
  if (head === undefined) {
    return { type: "empty" };
  }
  const hold = (
    await tx
      .select({ reason: chatQueueHolds.reason })
      .from(chatQueueHolds)
      .where(eq(chatQueueHolds.threadId, threadId))
      .limit(1)
  ).at(0);
  if (hold !== undefined) {
    return { type: "held", reason: hold.reason };
  }
  const active = await tx
    .select({ id: chatTurns.id })
    .from(chatTurns)
    .where(
      and(
        eq(chatTurns.threadId, threadId),
        inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
      ),
    )
    .limit(1);
  if (active.length > 0) {
    return { type: "turn-active" };
  }
  return {
    type: "due",
    head: {
      id: head.id,
      revision: head.revision,
      userId: head.userId,
      request: head.request,
      createdAt: head.createdAt,
    },
  };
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
 * removal or a turn since then is newer than the refusal and stands.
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
  const matches = allowComputerAway
    ? await (async () => {
        const gate = await readDrainableChatQueueHeadOnTx({ threadId, tx });
        return (
          gate.type !== "not-due" &&
          gate.head.id === head.id &&
          gate.head.revision === head.revision
        );
      })()
    : await isDueHeadOnTx({ ...head, threadId, tx });
  if (!matches) {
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
 * and the sender starts over with the new body.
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
  const removed = await removeQueuedChatMessageOnTx({
    id,
    revision,
    threadId,
    tx,
  });
  return removed.type === "removed" ? "taken" : "not-due";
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
  const head = (
    await tx
      .select({
        id: chatQueuedMessages.id,
        revision: chatQueuedMessages.revision,
        userId: chatQueuedMessages.userId,
        request: chatQueuedMessages.request,
        createdAt: chatQueuedMessages.createdAt,
      })
      .from(chatQueuedMessages)
      .where(eq(chatQueuedMessages.threadId, threadId))
      .orderBy(asc(chatQueuedMessages.position))
      .limit(1)
  ).at(0);
  if (head === undefined) {
    return { type: "not-due" };
  }
  const hold = (
    await tx
      .select({ reason: chatQueueHolds.reason })
      .from(chatQueueHolds)
      .where(eq(chatQueueHolds.threadId, threadId))
      .limit(1)
  ).at(0);
  if (
    hold !== undefined &&
    hold.reason !== CHAT_QUEUE_HOLD_REASON.computerAway
  ) {
    return { type: "not-due" };
  }
  const active = await tx
    .select({ id: chatTurns.id })
    .from(chatTurns)
    .where(
      and(
        eq(chatTurns.threadId, threadId),
        inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
      ),
    )
    .limit(1);
  if (active.length > 0) {
    return { type: "not-due" };
  }
  return hold === undefined
    ? { type: "due", head }
    : { type: "computer-away", head };
};

/**
 * Release the `computer-away` hold of `threadId` only if `head` at its exact
 * revision is still the first queued message under a `computer-away` hold with
 * no active turn. A concurrent release, pause, edit, or turn leaves it alone
 * and answers `not-due`. The caller holds the thread lock.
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
    gate.head.revision !== head.revision
  ) {
    return "not-due";
  }
  // audit: skip — releasing a hold changes no stored content; the queued message it lets go is audited when sent
  const deleted = await tx
    .delete(chatQueueHolds)
    .where(
      and(
        eq(chatQueueHolds.threadId, threadId),
        eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.computerAway),
      ),
    )
    .returning({ threadId: chatQueueHolds.threadId });
  return deleted.length === 1 ? "released" : "not-due";
};
