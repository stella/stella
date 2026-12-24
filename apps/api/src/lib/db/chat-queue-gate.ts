import { panic } from "better-result";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";

import {
  CHAT_QUEUE_HOLD_REASON,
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
import { hasDefiniteComputerRouteSql } from "@/api/lib/desktop-runner/ready-runner-predicate";
import {
  brandPersistedChatThreadId,
  brandPersistedOrganizationId,
  brandPersistedUserId,
} from "@/api/lib/safe-id-boundaries";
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
  return {
    type: "removed",
    request: removed.request,
    uploadedFileIds: removed.uploadedFileIds,
  };
};

export type ChatQueueHoldWrite =
  | { reason: "member" | "usage-limit" | "computer-away" }
  | { reason: "turn-failed" | "turn-interrupted"; turnId: SafeId<"chatTurn"> }
  | {
      reason: "send-refused";
      queuedMessageId: SafeId<"chatMessage">;
      refusalCode: string;
    };

/**
 * Hold the thread's queue, only while it has queued messages. A hold already
 * there stands until it is released: a member's pause is never replaced by
 * a reason the server finds later, and any hold keeps the queue alike.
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
  // audit: skip — a hold records why queued messages wait; the turn or refusal that caused it is recorded where it happened
  await tx.execute(sql`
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
    ON CONFLICT (thread_id) DO NOTHING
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
 * when it is admitted. The caller holds the thread lock and has refused a
 * running turn; a refusal changes nothing.
 */
export const admitMemberMessageOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<MemberMessageAdmission> => {
  // One statement on the send path: the waiting turn is read once, the hold
  // is released only when no turn waits, and a queue the statement did not
  // release was not held.
  // audit: skip — releasing a hold changes no stored content; the message it admits is audited in this transaction
  const row = executedRows(
    await tx.execute(sql`
      WITH awaiting AS (
        SELECT EXISTS (
          SELECT 1 FROM ${chatTurns}
          WHERE ${chatTurns.threadId} = ${threadId}
            AND ${chatTurns.status} = 'awaiting-user'
        ) AS yes
      ), released AS (
        DELETE FROM ${chatQueueHolds}
        WHERE ${chatQueueHolds.threadId} = ${threadId}
          AND NOT (SELECT yes FROM awaiting)
        RETURNING ${chatQueueHolds.threadId}
      )
      SELECT
        (SELECT yes FROM awaiting) AS awaiting,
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
  return row["queued"] === true && row["released"] !== true
    ? "queued-ahead"
    : "admitted";
};

/** The next queued message, as stored. */
type QueuedChatHead = {
  id: SafeId<"chatMessage">;
  revision: number;
  /** The stored send; `parseQueuedChatSend` reads it. */
  request: unknown;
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
        request: chatQueuedMessages.request,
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
      request: head.request,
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
  head,
  hold,
  threadId,
  tx,
}: {
  head: DueQueuedChatMessage;
  hold: ChatQueueHoldWrite;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<"held" | "not-due"> => {
  if (
    !(await lockChatThreadForTurnOnTx({ threadId, tx })) ||
    !(await isDueHeadOnTx({ ...head, threadId, tx }))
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

/** A `computer-away` hold released because routing for its target has a definite answer. */
export type ReleasedComputerAwayHold = {
  threadId: SafeId<"chatThread">;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * The one release rule for `computer-away` holds, shared by both the live
 * computer-ready event and the 15 s sweep: release a held thread when routing
 * for its waiting head's effective run target has a definite answer (a fresh
 * connected runner that can be chosen for it has reported about its harness,
 * whatever that report says; or the head no longer targets a computer).
 */
export const releaseReadyComputerAwayHoldsOnTx = async ({
  limit,
  owner,
  seenSince,
  tx,
}: {
  limit?: number;
  owner?: {
    organizationId: SafeId<"organization">;
    userId: SafeId<"user">;
  };
  seenSince: Date;
  tx: Transaction;
}): Promise<ReleasedComputerAwayHold[]> => {
  const ownerFilter =
    owner === undefined
      ? sql``
      : sql`AND h.organization_id = ${owner.organizationId} AND h.user_id = ${owner.userId}`;
  const limitClause = limit === undefined ? sql`` : sql`LIMIT ${limit}`;
  const activeStatuses = sql.join(
    ACTIVE_CHAT_TURN_STATUSES.map((value) => sql`${value}`),
    sql`, `,
  );
  // audit: skip — releasing a hold changes no stored content; the queued message it lets go is audited when sent
  const rows = executedRows(
    await tx.execute(sql`
      WITH candidates AS (
        SELECT
          h.thread_id,
          h.organization_id,
          h.user_id,
          h.created_at,
          CASE
            WHEN head.request ? 'consult' AND head.request->'consult' IS NOT NULL THEN NULL
            WHEN head.request ? 'runMode' AND head.request->>'runMode' = 'agent' THEN NULL
            WHEN head.request ? 'runTarget' AND head.request->'runTarget' IS NOT NULL THEN head.request->'runTarget'
            ELSE ct.chat_local_run_target
          END AS target
        FROM ${chatQueueHolds} h
        JOIN ${chatThreads} ct ON ct.id = h.thread_id
        LEFT JOIN LATERAL (
          SELECT q.request
          FROM ${chatQueuedMessages} q
          WHERE q.thread_id = h.thread_id
          ORDER BY q.position ASC
          LIMIT 1
        ) head ON true
        WHERE h.reason = ${CHAT_QUEUE_HOLD_REASON.computerAway}
          ${ownerFilter}
          AND NOT EXISTS (
            SELECT 1 FROM ${chatTurns} t
            WHERE t.thread_id = h.thread_id
              AND t.status IN (${activeStatuses})
          )
      ), ready AS (
        SELECT c.thread_id
        FROM candidates c
        WHERE
          c.target IS NULL
          OR c.target->>'kind' <> 'local'
          OR ${hasDefiniteComputerRouteSql({
            userId: sql`c.user_id`,
            organizationId: sql`c.organization_id`,
            harness: sql`c.target->>'harness'`,
            folderDesktopId: sql`c.target->'folder'->>'desktopId'`,
            seenSince,
          })}
        ORDER BY c.created_at ASC, c.thread_id ASC
        ${limitClause}
      )
      DELETE FROM ${chatQueueHolds}
      WHERE reason = ${CHAT_QUEUE_HOLD_REASON.computerAway}
        AND thread_id IN (SELECT thread_id FROM ready)
      RETURNING thread_id, organization_id, user_id
    `),
  );
  return rows.map((row) => {
    if (
      !isRecord(row) ||
      typeof row["thread_id"] !== "string" ||
      typeof row["organization_id"] !== "string" ||
      typeof row["user_id"] !== "string"
    ) {
      return panic("Released computer-away hold row is malformed");
    }
    return {
      threadId: brandPersistedChatThreadId(row["thread_id"]),
      organizationId: brandPersistedOrganizationId(row["organization_id"]),
      userId: brandPersistedUserId(row["user_id"]),
    };
  });
};

/**
 * Release every `computer-away` queue of the member whose target now has a
 * definite answer from a freshly connected computer.
 */
export const releaseComputerAwayHoldsOnTx = async ({
  organizationId,
  seenSince,
  tx,
  userId,
}: {
  organizationId: SafeId<"organization">;
  seenSince: Date;
  tx: Transaction;
  userId: SafeId<"user">;
}): Promise<SafeId<"chatThread">[]> =>
  (
    await releaseReadyComputerAwayHoldsOnTx({
      owner: { organizationId, userId },
      seenSince,
      tx,
    })
  ).map(({ threadId }) => threadId);
