import { panic, Result } from "better-result";
import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  CHAT_QUEUE_HOLD_REASON,
  CHAT_QUEUE_HOLD_REASONS,
  CHAT_QUEUE_LIMIT,
  CHAT_QUEUE_PER_SENDER_LIMIT,
  CHAT_QUEUE_PREVIEW_MAX_CHARS,
  CHAT_QUEUE_SEND_REFUSAL,
  type ChatQueueHoldReason,
} from "@stll/api-contract/chat-queue";
import {
  CHAT_RUN_TARGET_KIND,
  chatRunTargetSchema,
} from "@stll/api-contract/chat-run-target";
import type { DesktopRunnerApprovalMode } from "@stll/api-contract/desktop-runner";

import {
  chatKeptQueuedMessages,
  chatQueuedMessages,
  chatQueueHolds,
  chatThreads,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  getChatAttachmentUrl,
  isChatAttachmentPart,
} from "@/api/handlers/chat/chat-message-parts";
import {
  type QueuedChatSend,
  queuedChatSendSchema,
} from "@/api/handlers/chat/chat-schema";
import type { SafeId } from "@/api/lib/branded-types";
import { readLocalRunApprovalCeilingOnTx } from "@/api/lib/chat/local-run-approval-ceiling";
import {
  acceptedQueuedLevel,
  chatRunTargetOf,
  editedQueuedPlace,
  heldToAccepted,
} from "@/api/lib/chat/run-target";
import { headOf } from "@/api/lib/chat/text-head";
import {
  chatThreadWriterColumns,
  chatThreadWriterOf,
  readableChatThreadPredicate,
} from "@/api/lib/chat/thread-access";
import { userIdSchema } from "@/api/lib/custom-schema";
import {
  lockMemberAccessRow,
  withAggregateLock,
} from "@/api/lib/db/aggregate-lock";
import {
  type ComputerWait,
  computerWaitSql,
  readExpiredChatQueueHoldOnTx,
  releaseRefusalOfPassedMessageOnTx,
  wasSentOnTx,
} from "@/api/lib/db/chat-queue-gate";
import { type BoundedReadResult, readBounded } from "@/api/lib/db/read-bounded";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import { sqlCaseFragment } from "@/api/lib/sql-case-expression";
import { isRecord } from "@/api/lib/type-guards";
import { isUserFileUrl } from "@/api/lib/user-files/types";

/** One queued message as the queue shows it; its body stays on the server. */
export type ChatQueueItem = {
  id: SafeId<"chatMessage">;
  position: number;
  revision: number;
  preview: string;
  attachmentCount: number;
  /** The target it names, at the level it was accepted at, at most. */
  runTarget: NonNullable<QueuedChatSend["runTarget"]> | null;
  /** Whether it goes anonymized; a client hands a running turn only a
   *  message queued to be sent raw. */
  sendMode: QueuedChatSend["sendMode"];
  /** Who queued it, set by the server: it runs as them when sent. */
  senderUserId: string;
  /** Why this message does not go by itself, whatever holds the queue: only
   *  Resume or Send now sends it. Null for one that goes in its turn. */
  refusalCode: typeof CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired | null;
  createdAt: Date;
};

export type ChatQueueHold = {
  reason: ChatQueueHoldReason;
  turnId: SafeId<"chatTurn"> | null;
  queuedMessageId: SafeId<"chatMessage"> | null;
  refusalCode: string | null;
};

/** What a send answers with 202 when its message waits in the queue. */
export const queuedSendAnswerSchema = v.object({
  queued: v.literal(true),
  item: v.object({
    id: v.string(),
    position: v.number(),
    revision: v.number(),
    preview: v.string(),
    attachmentCount: v.number(),
    runTarget: v.nullable(chatRunTargetSchema),
    sendMode: queuedChatSendSchema.entries.sendMode,
    senderUserId: userIdSchema,
    refusalCode: v.nullable(
      v.literal(CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired),
    ),
    createdAt: v.date(),
  } satisfies Record<keyof ChatQueueItem, v.GenericSchema>),
  hold: v.nullable(
    v.object({
      reason: v.picklist(CHAT_QUEUE_HOLD_REASONS),
      turnId: v.nullable(v.string()),
      queuedMessageId: v.nullable(v.string()),
      refusalCode: v.nullable(v.string()),
    } satisfies Record<keyof ChatQueueHold, v.GenericSchema>),
  ),
});

export type QueuedSendAnswer = v.InferInput<typeof queuedSendAnswerSchema>;

/**
 * A stored queued send, validated on read: the column is written only
 * through `queuedChatSendSchema`, so a row that no longer parses is a defect.
 */
export const parseQueuedChatSend = (request: unknown): QueuedChatSend => {
  const parsed = v.safeParse(queuedChatSendSchema, request);
  return parsed.success
    ? parsed.output
    : panic("A stored queued chat message does not parse");
};

/** Whether every attachment the message carries is a stored file already. */
export const hasOnlyStoredAttachments = (send: QueuedChatSend): boolean =>
  send.message.parts.every(
    (part) =>
      !isChatAttachmentPart(part) || isUserFileUrl(getChatAttachmentUrl(part)),
  );

const textOfPart = (part: unknown): string | null =>
  isRecord(part) &&
  part["type"] === "text" &&
  typeof part["content"] === "string"
    ? part["content"]
    : null;

/** The text the member wrote in a queued message, part by part. */
export const queuedChatSendTexts = (send: QueuedChatSend): string[] =>
  send.message.parts.map(textOfPart).filter((piece) => piece !== null);

const itemOfRow = (row: {
  id: SafeId<"chatMessage">;
  position: number;
  revision: number;
  request: unknown;
  acceptedApprovals: DesktopRunnerApprovalMode | null;
  userId: string;
  computerWait: ComputerWait;
  createdAt: Date;
}): ChatQueueItem => {
  const send = parseQueuedChatSend(row.request);
  const text = queuedChatSendTexts(send).join("\n").trim();
  return {
    id: row.id,
    position: row.position,
    revision: row.revision,
    preview: headOf(text, CHAT_QUEUE_PREVIEW_MAX_CHARS),
    attachmentCount: send.message.parts.filter(isChatAttachmentPart).length,
    runTarget:
      send.runTarget === undefined
        ? null
        : heldToAccepted(send.runTarget, row.acceptedApprovals),
    sendMode: send.sendMode,
    senderUserId: row.userId,
    refusalCode:
      row.computerWait === "expired"
        ? CHAT_QUEUE_SEND_REFUSAL.computerAwayExpired
        : null,
    createdAt: row.createdAt,
  };
};

/**
 * Every queued message of a thread. Enqueue admits at most
 * `CHAT_QUEUE_LIMIT` under the thread lock, so more is a defect, not a page.
 */
const wholeQueue = <TRow>(read: BoundedReadResult<TRow>): TRow[] =>
  read.type === "complete"
    ? read.rows
    : panic("A chat thread holds more queued messages than its limit");

const QUEUE_ROW_COLUMNS = {
  id: chatQueuedMessages.id,
  position: chatQueuedMessages.position,
  revision: chatQueuedMessages.revision,
  request: chatQueuedMessages.request,
  acceptedApprovals: chatQueuedMessages.acceptedApprovals,
  userId: chatQueuedMessages.userId,
  computerWait: computerWaitSql,
  createdAt: chatQueuedMessages.createdAt,
} as const;

/**
 * What holds the thread's queue, if anything. One left with messages whose
 * time for the computer is up is held as such from that moment, not from when
 * a sweep stores the hold.
 */
export const readChatQueueHoldOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<ChatQueueHold | null> => {
  const expired = await readExpiredChatQueueHoldOnTx({ threadId, tx });
  if (expired !== null) {
    return { ...expired, turnId: null };
  }
  return (
    (
      await tx
        .select({
          reason: chatQueueHolds.reason,
          turnId: chatQueueHolds.turnId,
          queuedMessageId: chatQueueHolds.queuedMessageId,
          refusalCode: chatQueueHolds.refusalCode,
        })
        .from(chatQueueHolds)
        .where(eq(chatQueueHolds.threadId, threadId))
        .limit(1)
    ).at(0) ?? null
  );
};

/** The thread's queue in order, and what holds it. */
export const readChatQueueOnTx = async ({
  threadId,
  tx,
}: {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<{ items: ChatQueueItem[]; hold: ChatQueueHold | null }> => {
  const rows = wholeQueue(
    await readBounded(
      tx
        .select(QUEUE_ROW_COLUMNS)
        .from(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId))
        .orderBy(asc(chatQueuedMessages.position)),
      CHAT_QUEUE_LIMIT,
    ),
  );
  return {
    items: rows.map(itemOfRow),
    // A hold stands only while something is queued.
    hold:
      rows.length === 0 ? null : await readChatQueueHoldOnTx({ threadId, tx }),
  };
};

/**
 * Whether a queued send runs on the sender's computer, as far as it says: by
 * the target it names, else by the place it was shown.
 * `requestWaitsForComputerSql` is the same of a stored one.
 */
const waitsForComputer = ({ runTarget, shownPlace }: QueuedChatSend): boolean =>
  (runTarget ?? shownPlace)?.kind !== CHAT_RUN_TARGET_KIND.cloud;

/** Now, while the thread's queue waits for the computer; null otherwise. */
const computerAwaySinceNowSql = (threadId: SafeId<"chatThread">) =>
  sql<Date | null>`(SELECT now() FROM ${chatQueueHolds} WHERE ${chatQueueHolds.threadId} = ${threadId} AND ${chatQueueHolds.reason} = ${CHAT_QUEUE_HOLD_REASON.computerAway})`;

/** `column` as it is on a message whose wait expired; null on any other. */
const whenExpiredSql = (
  column: typeof chatQueuedMessages.computerWaitStartedAt,
) =>
  sql<Date | null>`CASE WHEN ${computerWaitSql} = 'expired' THEN ${column} END`;

/** Why the queue takes no new row for a message. */
export type EnqueueRefusal =
  | { type: "already-queued"; item: ChatQueueItem }
  | { type: "not-sender" }
  | { type: "full" }
  | { type: "sender-full" }
  | { type: "sent" }
  /** A message queued under this id ended and is kept (`chatKeptQueuedMessages`). */
  | { type: "ended" };

export type EnqueueOutcome =
  { type: "queued"; item: ChatQueueItem } | EnqueueRefusal;

type EnqueuedChatMessage = {
  id: SafeId<"chatMessage">;
  send: QueuedChatSend;
  /** Who queues it: the thread's owner or a co-worker; it is sent as them. */
  senderUserId: SafeId<"user">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  uploadedFileIds: readonly SafeId<"userFile">[];
};

/**
 * Whether the queue takes message `id`, and at which position. Idempotent on
 * `id` for the member who queued it: a message already queued by the same
 * sender answers as already queued (keeping the files it was queued with), one
 * already queued by another member answers as `not-sender`, and one already
 * sent as sent. Writes nothing; the caller holds the thread lock.
 */
export const checkEnqueueOnTx = async ({
  id,
  senderUserId,
  threadId,
  tx,
}: Pick<
  EnqueuedChatMessage,
  "id" | "senderUserId" | "threadId" | "tx"
>): Promise<{ type: "free"; position: number } | EnqueueRefusal> => {
  const existing = (
    await tx
      .select(QUEUE_ROW_COLUMNS)
      .from(chatQueuedMessages)
      .where(
        and(
          eq(chatQueuedMessages.id, id),
          eq(chatQueuedMessages.threadId, threadId),
        ),
      )
      .limit(1)
  ).at(0);
  if (existing !== undefined) {
    return existing.userId === senderUserId
      ? { type: "already-queued", item: itemOfRow(existing) }
      : { type: "not-sender" };
  }
  if (await wasSentOnTx({ id, threadId, tx })) {
    return { type: "sent" };
  }
  const [
    { queued, bySender, ended } = { queued: 0, bySender: 0, ended: false },
  ] = await tx
    .select({
      // The message a repeat names; nothing brings it back.
      ended: sql<boolean>`EXISTS (SELECT 1 FROM ${chatKeptQueuedMessages} WHERE ${chatKeptQueuedMessages.threadId} = ${threadId} AND ${chatKeptQueuedMessages.messageId} = ${id})`,
      queued: count(),
      bySender: count(
        sql`CASE WHEN ${chatQueuedMessages.userId} = ${senderUserId} THEN 1 END`,
      ),
    })
    .from(chatQueuedMessages)
    .where(eq(chatQueuedMessages.threadId, threadId));
  if (ended) {
    return { type: "ended" };
  }
  if (queued >= CHAT_QUEUE_LIMIT) {
    return { type: "full" };
  }
  if (bySender >= CHAT_QUEUE_PER_SENDER_LIMIT) {
    return { type: "sender-full" };
  }
  return { type: "free", position: queued + 1 };
};

/**
 * Store `send` at the free `position` at the queue's end that
 * `checkEnqueueOnTx` answered under the same thread lock, with the chat files
 * its enqueue stored (`uploadedFileIds`) and the level it is accepted at. What
 * the send itself changes of its thread is stored before.
 */
export const insertQueuedChatMessageOnTx = async ({
  id,
  position,
  send,
  senderUserId,
  threadId,
  tx,
  uploadedFileIds,
}: EnqueuedChatMessage & { position: number }): Promise<ChatQueueItem> => {
  // Tenant columns come from the thread, so the row proves the same
  // scope the thread does (RLS checks the pair); the sender is the caller.
  const thread = (
    await tx
      .select({
        organizationId: chatThreads.organizationId,
        workspaceId: chatThreads.workspaceId,
        chatLocalRunTarget: chatThreads.chatLocalRunTarget,
        chatCloudApprovals: chatThreads.chatCloudApprovals,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
      .limit(1)
  ).at(0);
  if (thread === undefined) {
    return panic("A locked chat thread is not readable");
  }
  const limit = await readLocalRunApprovalCeilingOnTx(
    tx,
    thread.organizationId,
  );
  // audit: skip — the queue route records the enqueue on the thread in this transaction
  const [inserted] = await tx
    .insert(chatQueuedMessages)
    .values({
      id,
      organizationId: thread.organizationId,
      userId: senderUserId,
      workspaceId: thread.workspaceId,
      threadId,
      position,
      request: send,
      acceptedApprovals: acceptedQueuedLevel({
        limit,
        send,
        shownPlace: send.shownPlace,
        thread: chatRunTargetOf(thread),
      }),
      uploadedFileIds: [...uploadedFileIds],
      // One that joins a queue waiting for the computer waits for it from now.
      computerWaitStartedAt: waitsForComputer(send)
        ? computerAwaySinceNowSql(threadId)
        : null,
    })
    .returning(QUEUE_ROW_COLUMNS);
  if (inserted === undefined) {
    return panic("A queued chat message insert returned no row");
  }
  // Behind expired messages alone, this one is next: their hold is not its.
  await releaseRefusalOfPassedMessageOnTx({ threadId, tx });
  return itemOfRow(inserted);
};

/** Queue a message at the end of the thread's queue, if the queue takes it. */
export const enqueueChatMessageOnTx = async (
  message: EnqueuedChatMessage,
): Promise<EnqueueOutcome> => {
  const checked = await checkEnqueueOnTx(message);
  return checked.type === "free"
    ? {
        type: "queued",
        item: await insertQueuedChatMessageOnTx({
          ...message,
          position: checked.position,
        }),
      }
    : checked;
};

export type QueuedMessageChange =
  | { type: "changed"; item: ChatQueueItem }
  | { type: "sent" }
  | { type: "stale" }
  | { type: "not-found" }
  /** The edit moves the message to another agent without naming the target. */
  | { type: "target-required" };

/** The stored revision of queued message `id`, or none when it is not queued. */
export const readQueuedChatMessageRevisionOnTx = async ({
  id,
  threadId,
  tx,
}: {
  id: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<number | undefined> =>
  (
    await tx
      .select({ revision: chatQueuedMessages.revision })
      .from(chatQueuedMessages)
      .where(
        and(
          eq(chatQueuedMessages.id, id),
          eq(chatQueuedMessages.threadId, threadId),
        ),
      )
      .limit(1)
  ).at(0)?.revision;

type StoredQueuedChatSend = {
  /** The level it was accepted at; null for a row stored without one. */
  accepted: DesktopRunnerApprovalMode | null;
  revision: number;
  send: QueuedChatSend;
};

/** Queued message `id` whole, with its revision and the level it was accepted
 *  at, or none when it is not queued. */
export const readQueuedChatSendOnTx = async ({
  id,
  threadId,
  tx,
}: {
  id: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<StoredQueuedChatSend | undefined> => {
  const row = (
    await tx
      .select({
        accepted: chatQueuedMessages.acceptedApprovals,
        request: chatQueuedMessages.request,
        revision: chatQueuedMessages.revision,
      })
      .from(chatQueuedMessages)
      .where(
        and(
          eq(chatQueuedMessages.id, id),
          eq(chatQueuedMessages.threadId, threadId),
        ),
      )
      .limit(1)
  ).at(0);
  return row === undefined
    ? undefined
    : {
        accepted: row.accepted,
        revision: row.revision,
        send: parseQueuedChatSend(row.request),
      };
};

type EditedQueuedSend = {
  accepted: DesktopRunnerApprovalMode;
  send: QueuedChatSend;
};

/**
 * An edit of a queued message as its row stores it, or none when the edit has
 * to name its target (`editedQueuedPlace`).
 */
const editedSendOf = (
  { accepted, send: stored }: StoredQueuedChatSend,
  edited: QueuedChatSend,
): EditedQueuedSend | undefined => {
  const outcome = editedQueuedPlace({ accepted, edited, stored });
  if (outcome.type === "target-required") {
    return undefined;
  }
  const { runTarget: _named, shownPlace: _shown, ...said } = edited;
  const { runTarget, shownPlace } = outcome.place;
  return {
    accepted: outcome.accepted,
    send: {
      ...said,
      ...(runTarget === undefined ? {} : { runTarget }),
      ...(shownPlace === undefined ? {} : { shownPlace }),
    },
  };
};

/**
 * Replace a queued message's send, only at the revision the member last saw.
 * One moved to the computer while the queue waits for it starts its wait here;
 * one moved to stella waits for none. One whose wait expired stays expired
 * wherever it is moved: only Resume and Send now let it go. The caller holds
 * the thread lock.
 */
export const replaceQueuedChatMessageOnTx = async ({
  expectedRevision,
  id,
  send: edited,
  threadId,
  tx,
}: {
  expectedRevision: number;
  id: SafeId<"chatMessage">;
  send: QueuedChatSend;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<QueuedMessageChange> => {
  const stored = await readQueuedChatSendOnTx({ id, threadId, tx });
  if (stored === undefined) {
    return await missingQueuedMessageOnTx({ id, threadId, tx });
  }
  if (stored.revision !== expectedRevision) {
    return { type: "stale" };
  }
  const change = editedSendOf(stored, edited);
  if (change === undefined) {
    return { type: "target-required" };
  }
  const { accepted, send } = change;
  // audit: skip — the queue route records the edit on the thread in this transaction
  const [updated] = await tx
    .update(chatQueuedMessages)
    .set({
      request: send,
      acceptedApprovals: accepted,
      revision: sql`${chatQueuedMessages.revision} + 1`,
      ...(waitsForComputer(send)
        ? {
            computerWaitStartedAt: sql`COALESCE(${chatQueuedMessages.computerWaitStartedAt}, ${computerAwaySinceNowSql(threadId)})`,
          }
        : {
            computerWaitStartedAt: whenExpiredSql(
              chatQueuedMessages.computerWaitStartedAt,
            ),
            computerWaitEndedAt: whenExpiredSql(
              chatQueuedMessages.computerWaitEndedAt,
            ),
          }),
    })
    .where(
      and(
        eq(chatQueuedMessages.id, id),
        eq(chatQueuedMessages.threadId, threadId),
        eq(chatQueuedMessages.revision, expectedRevision),
      ),
    )
    .returning(QUEUE_ROW_COLUMNS);
  if (updated !== undefined) {
    return { type: "changed", item: itemOfRow(updated) };
  }
  return await missingQueuedMessageOnTx({ id, threadId, tx });
};

const missingQueuedMessageOnTx = async ({
  id,
  threadId,
  tx,
}: {
  id: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<
  Extract<QueuedMessageChange, { type: "sent" | "stale" | "not-found" }>
> => {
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
  if (queued.length === 1) {
    return { type: "stale" };
  }
  return (await wasSentOnTx({ id, threadId, tx }))
    ? { type: "sent" }
    : { type: "not-found" };
};

/**
 * Move `id` before `beforeId` (to the end for `null`), rewriting positions
 * 1..n in one statement. The caller holds the thread lock.
 */
export const moveQueuedChatMessageOnTx = async ({
  beforeId,
  id,
  threadId,
  tx,
}: {
  beforeId: SafeId<"chatMessage"> | null;
  id: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<"moved" | "not-found"> => {
  const order = wholeQueue(
    await readBounded(
      tx
        .select({ id: chatQueuedMessages.id })
        .from(chatQueuedMessages)
        .where(eq(chatQueuedMessages.threadId, threadId))
        .orderBy(asc(chatQueuedMessages.position)),
      CHAT_QUEUE_LIMIT,
    ),
  ).map((row) => row.id);
  if (
    !order.includes(id) ||
    (beforeId !== null && (beforeId === id || !order.includes(beforeId)))
  ) {
    return "not-found";
  }
  const rest = order.filter((queued) => queued !== id);
  const at = beforeId === null ? rest.length : rest.indexOf(beforeId);
  const next = [...rest.slice(0, at), id, ...rest.slice(at)];
  // audit: skip — reordering the member's own queue changes no stored content
  await tx
    .update(chatQueuedMessages)
    .set({
      position: sqlCaseFragment({
        branches: next.map(
          (queued, index) =>
            sql`WHEN ${chatQueuedMessages.id} = ${queued}::uuid THEN ${index + 1}::integer`,
        ),
        fallback: sql`${chatQueuedMessages.position}`,
      }),
    })
    .where(
      and(
        eq(chatQueuedMessages.threadId, threadId),
        inArray(chatQueuedMessages.id, next),
      ),
    );
  await releaseRefusalOfPassedMessageOnTx({ threadId, tx });
  return "moved";
};

/** A thread whose queue the caller may change, and who owns it. */
export type QueueThread = {
  workspaceId: SafeId<"workspace"> | null;
  ownerUserId: SafeId<"user">;
};

/**
 * Lock a thread the member may send into (their own, or one they co-work
 * in) for a queue change: the `chatThread` aggregate, the row the thread's
 * turns lock too, so it serializes with them. Undefined when they may not
 * write it (not theirs, or shared with them to view only).
 *
 * `forSend` holds the member's access row too, before the thread, as member
 * removal takes it before ending a departing member's work thread by thread:
 * a message is either queued before the removal reads their threads, or finds
 * them gone.
 */
export const lockQueueThreadOnTx = async ({
  forSend = false,
  organizationId,
  threadId,
  tx,
  userId,
}: {
  forSend?: boolean;
  organizationId: SafeId<"organization">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
  userId: SafeId<"user">;
}): Promise<QueueThread | undefined> => {
  if (
    forSend &&
    (await lockMemberAccessRow({
      tx,
      organizationId,
      userId,
      mode: "share",
    })) === undefined
  ) {
    return undefined;
  }
  const reader = { organizationId, userId };
  const readWriter = async () => {
    const row = (
      await tx
        .select({
          workspaceId: chatThreads.workspaceId,
          ...chatThreadWriterColumns(reader),
        })
        .from(chatThreads)
        .where(
          and(
            eq(chatThreads.id, threadId),
            readableChatThreadPredicate(reader),
          ),
        )
        .limit(1)
    ).at(0);
    return row === undefined || Result.isError(chatThreadWriterOf(row, userId))
      ? undefined
      : row;
  };
  // The first read names the owner the lock is keyed by. A share change
  // holds that lock, so the caller writes only as the read after it says.
  const unlocked = await readWriter();
  if (unlocked === undefined) {
    return undefined;
  }
  await withAggregateLock({
    aggregate: "chatThread",
    mode: "update",
    tx,
    id: {
      id: threadId,
      organizationId,
      userId: brandPersistedUserId(unlocked.ownerUserId),
    },
  });
  const row = await readWriter();
  return row === undefined
    ? undefined
    : {
        workspaceId: row.workspaceId,
        ownerUserId: brandPersistedUserId(row.ownerUserId),
      };
};

/**
 * Who queued message `id` in the thread, or undefined when it is not queued.
 * The caller holds the thread lock.
 */
export const queuedMessageSenderOnTx = async ({
  id,
  threadId,
  tx,
}: {
  id: SafeId<"chatMessage">;
  threadId: SafeId<"chatThread">;
  tx: Transaction;
}): Promise<string | undefined> =>
  (
    await tx
      .select({ userId: chatQueuedMessages.userId })
      .from(chatQueuedMessages)
      .where(
        and(
          eq(chatQueuedMessages.id, id),
          eq(chatQueuedMessages.threadId, threadId),
        ),
      )
      .limit(1)
  ).at(0)?.userId;
