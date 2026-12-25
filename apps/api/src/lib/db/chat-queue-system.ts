import { panic } from "better-result";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_SEND_REFUSAL,
} from "@stll/api-contract/chat-queue";
import { CHAT_THREAD_SHARE_TARGET } from "@stll/api-contract/chat-thread-shares";
import type { ChatThreadParticipantRole } from "@stll/api-contract/chat-thread-shares";

import { chatQueuedMessages, chatQueueHolds, chatTurns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/lib/chat/turn-status";
import {
  lockChatThreadForTurnOnTx,
  lockChatThreadsSkipLockedOnTx,
} from "@/api/lib/db/aggregate-lock";
import {
  computerAwayExpiryOf,
  type DueQueuedChatMessage,
  holdDueChatQueueOnTx,
  releaseComputerAwayHoldOfHeadOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { executedRows } from "@/api/lib/db/executed-rows";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";
import { memberReachesMatterSql } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * The queue's reads and writes that no member's connection can make: which
 * threads have a message due across every organization, who queued one
 * before that member is proved again, and a hold for a member who can no
 * longer act. Crosses organizations by design, as the turn reaper does; it
 * reads ids and owners only, never a queued message's content, and sends
 * nothing itself. Only the owner connection's doors in `db/root.ts` run
 * these.
 */

/** The due head of a thread's queue and who queued it. */
type DueQueueHead = DueQueuedChatMessage & {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * The thread's first queued message when the drain may try it: no active turn,
 * and either no hold or a `computer-away` hold (`readDrainableChatQueueHeadOnTx`
 * decides again under the member's own connection and the thread lock).
 */
export const readDueQueueHeadOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<DueQueueHead | null> => {
  const head = (
    await tx
      .select({
        id: chatQueuedMessages.id,
        revision: chatQueuedMessages.revision,
        organizationId: chatQueuedMessages.organizationId,
        userId: chatQueuedMessages.userId,
      })
      .from(chatQueuedMessages)
      .where(
        and(
          eq(chatQueuedMessages.threadId, threadId),
          sql`NOT EXISTS (SELECT 1 FROM ${chatQueueHolds} WHERE ${chatQueueHolds.threadId} = ${threadId} AND ${chatQueueHolds.reason} <> ${CHAT_QUEUE_HOLD_REASON.computerAway})`,
          sql`NOT EXISTS (SELECT 1 FROM ${chatTurns} WHERE ${chatTurns.threadId} = ${threadId} AND ${inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES)})`,
        ),
      )
      .orderBy(asc(chatQueuedMessages.position))
      .limit(1)
  ).at(0);
  return head === undefined
    ? null
    : { ...head, userId: brandPersistedUserId(head.userId) };
};

/**
 * Up to `limit` threads, in any organization, whose queue has a message due
 * (no hold, no active turn), the ones a sweep tried longest ago first, and
 * mark them tried now. A thread whose send keeps answering "later" goes to
 * the back each time, so a bounded sweep reaches every due thread in turn.
 */
export const sweepThreadsWithDueQueueOnTx = async ({
  limit,
  tx,
}: {
  limit: number;
  tx: Transaction;
}): Promise<SafeId<"chatThread">[]> => {
  const due = tx
    .select({ threadId: chatQueuedMessages.threadId })
    .from(chatQueuedMessages)
    .where(
      and(
        sql`NOT EXISTS (SELECT 1 FROM ${chatQueueHolds} WHERE ${chatQueueHolds.threadId} = ${chatQueuedMessages.threadId})`,
        sql`NOT EXISTS (SELECT 1 FROM ${chatTurns} WHERE ${chatTurns.threadId} = ${chatQueuedMessages.threadId} AND ${inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES)})`,
      ),
    )
    .groupBy(chatQueuedMessages.threadId)
    .orderBy(
      sql`max(${chatQueuedMessages.sweptAt}) ASC NULLS FIRST`,
      asc(chatQueuedMessages.threadId),
    )
    .limit(limit);
  const mark = replayWrite(chatQueuedMessages, {
    sweptAt: sql`now()`,
    // Bookkeeping of the sweep, not an edit of the message.
    updatedAt: sql`${chatQueuedMessages.updatedAt}`,
  });
  // audit: skip — when a sweep last tried a queue orders the next sweep; no stored content changes
  const swept = await tx
    .update(chatQueuedMessages)
    .set(mark.set)
    .where(and(inArray(chatQueuedMessages.threadId, due), mark.setWhere))
    .returning({ threadId: chatQueuedMessages.threadId });
  return [...new Set(swept.map(({ threadId }) => threadId))];
};

/**
 * Threads held for `computer-away` whose head queued message (`position = 1`)
 * belongs to `(organizationId, userId)` and has no active turn. Read-only:
 * the drain alone decides whether each thread's message can go now.
 */
export const readComputerAwayThreadsOfSenderOnTx = async ({
  organizationId,
  tx,
  userId,
}: {
  organizationId: SafeId<"organization">;
  tx: Transaction;
  userId: SafeId<"user">;
}): Promise<SafeId<"chatThread">[]> => {
  const rows = await tx
    .select({ threadId: chatQueueHolds.threadId })
    .from(chatQueueHolds)
    .innerJoin(
      chatQueuedMessages,
      and(
        eq(chatQueuedMessages.threadId, chatQueueHolds.threadId),
        eq(chatQueuedMessages.position, 1),
      ),
    )
    .where(
      and(
        eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.computerAway),
        eq(chatQueuedMessages.organizationId, organizationId),
        eq(chatQueuedMessages.userId, userId),
        sql`NOT EXISTS (SELECT 1 FROM ${chatTurns} WHERE ${chatTurns.threadId} = ${chatQueueHolds.threadId} AND ${inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES)})`,
      ),
    );
  return rows.map(({ threadId }) => threadId);
};

/**
 * Up to `limit` threads held for `computer-away` with no active turn, after
 * `afterThreadId` in thread-id order. Read-only: no runner prefilter is
 * applied so a thread that can run without a computer (cancelled head leaving
 * a cloud send, unreadable target, departed member) is never skipped; the
 * drain alone decides and leaves still-waiting holds untouched.
 */
export const sweepComputerAwayThreadsOnTx = async ({
  afterThreadId,
  limit,
  tx,
}: {
  afterThreadId: SafeId<"chatThread"> | null;
  limit: number;
  tx: Transaction;
}): Promise<SafeId<"chatThread">[]> => {
  const rows = await tx
    .select({ threadId: chatQueueHolds.threadId })
    .from(chatQueueHolds)
    .where(
      and(
        eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.computerAway),
        afterThreadId === null
          ? undefined
          : gt(chatQueueHolds.threadId, afterThreadId),
        sql`NOT EXISTS (SELECT 1 FROM ${chatTurns} WHERE ${chatTurns.threadId} = ${chatQueueHolds.threadId} AND ${inArray(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES)})`,
      ),
    )
    .orderBy(asc(chatQueueHolds.threadId))
    .limit(limit);
  return rows.map(({ threadId }) => threadId);
};

/** A thread whose `computer-away` hold expired into `send-refused`. */
export type ExpiredComputerAwayHold = {
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

/**
 * Bounded, indexed expiry step for the 15 s queue sweep:
 * 1. Stamp up to `limit` legacy `computer-away` rows with `hold_expires_at IS NULL`
 *    (stored before the migration or by an older task during rollout) using
 *    the head message's `created_at + 3 days` (falling back to the hold's
 *    `created_at + 3 days`), so no row waits forever.
 * 2. Flip up to `limit` `computer-away` rows with `hold_expires_at <= now` to
 *    `send-refused` with `queued_message_id = head.id` and
 *    `refusal_code = 'computer_away_expired'`, locking each `chat_threads` row
 *    with `FOR UPDATE SKIP LOCKED` to serialize cleanly with reconnect, cancel,
 *    edit, and thread delete. Never deletes queued messages.
 */
export const expireComputerAwayHoldsOnTx = async ({
  limit,
  now = new Date(),
  tx,
}: {
  limit: number;
  now?: Date;
  tx: Transaction;
}): Promise<ExpiredComputerAwayHold[]> => {
  const unstamped = await tx
    .select({
      threadId: chatQueueHolds.threadId,
      createdAt: chatQueueHolds.createdAt,
    })
    .from(chatQueueHolds)
    .where(
      and(
        eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.computerAway),
        isNull(chatQueueHolds.holdExpiresAt),
      ),
    )
    .orderBy(asc(chatQueueHolds.threadId))
    .limit(limit);
  if (unstamped.length > 0) {
    const unstampedIds = unstamped.map(({ threadId }) => threadId);
    const heads = await tx
      .select({
        threadId: chatQueuedMessages.threadId,
        createdAt: chatQueuedMessages.createdAt,
      })
      .from(chatQueuedMessages)
      .where(
        and(
          inArray(chatQueuedMessages.threadId, unstampedIds),
          eq(chatQueuedMessages.position, 1),
        ),
      );
    const headCreatedAtByThread = new Map(
      heads.map(({ threadId, createdAt }) => [threadId, createdAt]),
    );
    for (const row of unstamped) {
      const stamp = replayWrite(chatQueueHolds, {
        holdExpiresAt: computerAwayExpiryOf(
          headCreatedAtByThread.get(row.threadId) ?? row.createdAt,
        ),
      });
      // audit: skip — stamping missing expiry on legacy computer-away holds changes no message content
      await tx
        .update(chatQueueHolds)
        .set(stamp.set)
        .where(
          and(
            eq(chatQueueHolds.threadId, row.threadId),
            eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.computerAway),
            isNull(chatQueueHolds.holdExpiresAt),
            stamp.setWhere,
          ),
        );
    }
  }

  const candidates = await tx
    .select({ threadId: chatQueueHolds.threadId })
    .from(chatQueueHolds)
    .where(
      and(
        eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.computerAway),
        isNotNull(chatQueueHolds.holdExpiresAt),
        // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
        lte(chatQueueHolds.holdExpiresAt, now),
      ),
    )
    .orderBy(asc(chatQueueHolds.holdExpiresAt), asc(chatQueueHolds.threadId))
    .limit(limit);
  if (candidates.length === 0) {
    return [];
  }

  const lockedIds = await lockChatThreadsSkipLockedOnTx({
    threadIds: candidates.map(({ threadId }) => threadId),
    tx,
  });
  if (lockedIds.length === 0) {
    return [];
  }

  const heads = await tx
    .select({
      threadId: chatQueuedMessages.threadId,
      headId: chatQueuedMessages.id,
    })
    .from(chatQueuedMessages)
    .where(
      and(
        inArray(chatQueuedMessages.threadId, lockedIds),
        eq(chatQueuedMessages.position, 1),
      ),
    );
  const headByThread = new Map(
    heads.map(({ threadId, headId }) => [threadId, headId]),
  );

  const expired: ExpiredComputerAwayHold[] = [];
  for (const threadId of lockedIds) {
    const headId = headByThread.get(threadId);
    if (headId === undefined) {
      continue;
    }
    const expire = replayWrite(chatQueueHolds, {
      reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
      turnId: null,
      queuedMessageId: headId,
      refusalCode: CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired,
      holdExpiresAt: null,
    });
    // audit: skip — expiring past-due computer-away holds into send-refused changes no message content
    const updated = await tx
      .update(chatQueueHolds)
      .set(expire.set)
      .where(
        and(
          eq(chatQueueHolds.threadId, threadId),
          eq(chatQueueHolds.reason, CHAT_QUEUE_HOLD_REASON.computerAway),
          isNotNull(chatQueueHolds.holdExpiresAt),
          // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- cutoff read from the caller's clock, never round-tripped through the database
          lte(chatQueueHolds.holdExpiresAt, now),
          expire.setWhere,
        ),
      )
      .returning({
        threadId: chatQueueHolds.threadId,
        organizationId: chatQueueHolds.organizationId,
        userId: chatQueueHolds.userId,
      });
    const row = updated.at(0);
    if (row !== undefined) {
      expired.push({
        organizationId: row.organizationId,
        threadId: row.threadId,
        userId: brandPersistedUserId(row.userId),
      });
    }
  }
  return expired;
};

/**
 * The most members one queue change is announced to. The owner and the named
 * co-workers come first; past this, members who co-work only through a
 * matter share see the change on their next turn's start or end instead.
 */
const CHAT_QUEUE_AUDIENCE_LIMIT = 500;

/**
 * Who reads the queues of `threadIds` in `organizationId`, so a change one of
 * them makes reaches the others' open chats: each thread's owner, every
 * member a share of one of `roles` names, and every member who reaches the
 * matter a matter share of one of `roles` names. Which roles read the queue
 * is the reader view's decision (`QUEUE_READING_ROLES`). No member's
 * connection can list these: a co-worker sees only the share that names
 * them. Ids only; each member reads the queue again under their own row
 * policies, so a member listed here who lost the thread since reads nothing.
 */
export const readChatQueueAudienceOnTx = async ({
  organizationId,
  roles,
  threadIds,
  tx,
}: {
  organizationId: SafeId<"organization">;
  roles: readonly ChatThreadParticipantRole[];
  threadIds: readonly SafeId<"chatThread">[];
  tx: Transaction;
}): Promise<SafeId<"user">[]> => {
  if (threadIds.length === 0) {
    return [];
  }
  const threads = sql.join(
    threadIds.map((threadId) => sql`${threadId}`),
    sql`, `,
  );
  const sharedRole = sql`cts.role = ANY(${`{${roles.join(",")}}`}::text[])`;
  // A participant reads the queue only while they reach the thread's matter
  // and every matter pinned to it, as its row policies require.
  const reachesThread = (userId: SQL) => sql`(
    (ct.workspace_id IS NULL OR ${memberReachesMatterSql(
      { organizationId, userId },
      sql`ct.workspace_id`,
    )})
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ct.context_matter_ids) AS pin(workspace_id)
      WHERE NOT ${memberReachesMatterSql(
        { organizationId, userId },
        sql`pin.workspace_id`,
      )}
    )
  )`;
  const rows = executedRows(
    await tx.execute(sql`
      SELECT audience.user_id
      FROM (
        SELECT ct.user_id, 0 AS rank
        FROM chat_threads ct
        WHERE ct.id IN (${threads}) AND ct.organization_id = ${organizationId}
        UNION ALL
        SELECT cts.user_id, 1 AS rank
        FROM chat_thread_shares cts
        JOIN chat_threads ct ON ct.id = cts.thread_id
        WHERE cts.thread_id IN (${threads})
          AND cts.organization_id = ${organizationId}
          AND ${sharedRole}
          AND cts.target_kind = ${CHAT_THREAD_SHARE_TARGET.member}
          AND cts.user_id IS NOT NULL
          AND ${reachesThread(sql`cts.user_id`)}
        UNION ALL
        SELECT m.user_id, 2 AS rank
        FROM chat_thread_shares cts
        JOIN chat_threads ct ON ct.id = cts.thread_id
        JOIN member m ON m.organization_id = cts.organization_id
        WHERE cts.thread_id IN (${threads})
          AND cts.organization_id = ${organizationId}
          AND ${sharedRole}
          AND cts.target_kind = ${CHAT_THREAD_SHARE_TARGET.matter}
          AND ${reachesThread(sql`m.user_id`)}
      ) audience
      GROUP BY audience.user_id
      ORDER BY min(audience.rank), audience.user_id
      LIMIT ${CHAT_QUEUE_AUDIENCE_LIMIT}
    `),
  );
  return rows.map((row) =>
    isRecord(row) && typeof row["user_id"] === "string"
      ? brandPersistedUserId(row["user_id"])
      : panic("Invalid chat queue audience row"),
  );
};

/**
 * Hold a thread's queue because its member can no longer be proved: no
 * connection of that member can write it. Only while the message tried is
 * still the due head, so a pause or an edit since stands. The refusal names
 * the head.
 */
export const holdQueueOfUnavailableMemberOnTx = async ({
  head,
  threadId,
  tx,
}: {
  head: DueQueuedChatMessage;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<void> => {
  if (!(await lockChatThreadForTurnOnTx({ threadId, tx }))) {
    return;
  }
  await releaseComputerAwayHoldOfHeadOnTx({ head, threadId, tx });
  await holdDueChatQueueOnTx({
    head,
    hold: {
      reason: CHAT_QUEUE_HOLD_REASON.sendRefused,
      queuedMessageId: head.id,
      refusalCode: CHAT_QUEUE_SEND_REFUSAL.memberUnavailable,
    },
    threadId,
    tx,
  });
};
