import { Result } from "better-result";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import { SIGNAL_KIND } from "@stll/api-contract/signals";

import {
  entities,
  inboxItemMarks,
  signals,
  taskAssignees,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { lockInboxItem } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  INBOX_ITEM_COLUMNS,
  reopenedSince,
  waitingInboxItems,
} from "@/api/lib/signals/inbox/items";
import type { InboxReader } from "@/api/lib/signals/inbox/items";
import { signalVisibilityCondition } from "@/api/lib/signals/read";

/**
 * One row of the Inbox. Each kind has its own key: the check that a request
 * names only visible records reads the kind of an ID from its schema.
 */
export const INBOX_ITEM_REF_ENTRIES = {
  [INBOX_ITEM_TYPE.TASK]: {
    type: v.literal(INBOX_ITEM_TYPE.TASK),
    taskId: resourceIdSchema("entity"),
  },
  [INBOX_ITEM_TYPE.SIGNAL]: {
    type: v.literal(INBOX_ITEM_TYPE.SIGNAL),
    signalId: resourceIdSchema("signal"),
  },
} as const;
export const inboxItemRefSchema = v.variant("type", [
  v.strictObject(INBOX_ITEM_REF_ENTRIES[INBOX_ITEM_TYPE.TASK]),
  v.strictObject(INBOX_ITEM_REF_ENTRIES[INBOX_ITEM_TYPE.SIGNAL]),
]);
export type InboxItemRef = v.InferOutput<typeof inboxItemRefSchema>;

export const itemId = (item: InboxItemRef) =>
  item.type === INBOX_ITEM_TYPE.TASK ? item.taskId : item.signalId;

/** The row of `item` among those `INBOX_ITEM_COLUMNS` is selected from. */
export const isInboxItem = (item: InboxItemRef) =>
  sql`${INBOX_ITEM_COLUMNS.type} = ${item.type} AND ${INBOX_ITEM_COLUMNS.id} = ${itemId(item)}::uuid`;

export const inboxItemNotFound = () =>
  new HandlerError({
    status: 404,
    code: "inbox_item_not_found",
    message: "Inbox item not found",
  });

/** The item, while it waits for the reader: on their list or put off. */
export const waitingItem = async (
  tx: Pick<Transaction, "select">,
  reader: InboxReader,
  item: InboxItemRef,
) => {
  const [row] = await tx
    .select({
      workspaceId: INBOX_ITEM_COLUMNS.workspaceId,
      signalKind: INBOX_ITEM_COLUMNS.signalKind,
      finishable: INBOX_ITEM_COLUMNS.finishable,
    })
    .from(waitingInboxItems(reader))
    .where(isInboxItem(item))
    .limit(1);
  return row ?? null;
};

type MarkChange = { laterUntil: string } | { seenAt: typeof markedAt };

type WriteMarkOptions = {
  tx: Transaction;
  reader: InboxReader;
  item: InboxItemRef;
  recordAuditEvent: AuditRecorder;
};

type MarkMetadata = {
  change: string;
  laterUntil?: string | null;
  toUserId?: string;
};

type ItemMatter = (typeof inboxItemMarks.$inferSelect)["workspaceId"];

/** Names the matter: who cannot open it must not read the event either. */
export const markEvent = (
  item: InboxItemRef,
  workspaceId: ItemMatter,
  metadata: MarkMetadata,
) => ({
  workspaceId,
  action: AUDIT_ACTION.UPDATE,
  resourceType:
    item.type === INBOX_ITEM_TYPE.TASK
      ? AUDIT_RESOURCE_TYPE.ENTITY
      : AUDIT_RESOURCE_TYPE.SIGNAL,
  resourceId: itemId(item),
  metadata,
});

/** The database's clock, under `lockInboxItem`; a request's own is too early. */
export const markedAt = sql<Date>`clock_timestamp()`;

const handedOver = alias(inboxItemMarks, "handed_over");

/** A handover or reopening supersedes the earlier mark. */
const markExpired = (
  moment: SQLWrapper,
  reader: InboxReader,
  item: InboxItemRef,
) =>
  sql`(${reopenedSince(inboxItemMarks.signalId, moment)} OR ${moment} <= (SELECT max(${handedOver.passedOnAt}) FROM ${inboxItemMarks} "handed_over" WHERE ${and(
    eq(handedOver.passedOnTo, reader.userId),
    item.type === INBOX_ITEM_TYPE.TASK
      ? eq(handedOver.entityId, item.taskId)
      : eq(handedOver.signalId, item.signalId),
  )}))`;

/**
 * A day chosen before a hand-over is over for good: the write that moves
 * `updatedAt` past the hand-over must not bring it back.
 */
const standing = (reader: InboxReader, item: InboxItemRef) => ({
  laterUntil: sql`CASE WHEN ${markExpired(inboxItemMarks.updatedAt, reader, item)}
    THEN NULL ELSE ${inboxItemMarks.laterUntil} END`,
});

/** Stores a mark; storing the same one again changes and records nothing. */
const upsertMark = async (
  options: WriteMarkOptions,
  workspaceId: ItemMatter,
  change: MarkChange,
  metadata: MarkMetadata,
) => {
  const { tx, reader, item, recordAuditEvent } = options;
  const isTask = item.type === INBOX_ITEM_TYPE.TASK;
  const written = await tx
    .insert(inboxItemMarks)
    .values({
      id: createSafeId<"inboxItemMark">(),
      organizationId: reader.organizationId,
      workspaceId,
      userId: reader.userId,
      entityId: isTask ? item.taskId : null,
      signalId: isTask ? null : item.signalId,
      ...change,
      updatedAt: markedAt,
    })
    .onConflictDoUpdate({
      target: [
        inboxItemMarks.userId,
        isTask ? inboxItemMarks.entityId : inboxItemMarks.signalId,
      ],
      set: { ...standing(reader, item), ...change, updatedAt: markedAt },
      setWhere:
        "seenAt" in change
          ? sql`(${inboxItemMarks.seenAt} IS NULL OR ${markExpired(inboxItemMarks.seenAt, reader, item)})`
          : sql`(${inboxItemMarks.laterUntil} IS DISTINCT FROM ${change.laterUntil}::date OR ${markExpired(inboxItemMarks.updatedAt, reader, item)})`,
    })
    .returning({ id: inboxItemMarks.id });
  if (written.length > 0) {
    await recordAuditEvent(tx, markEvent(item, workspaceId, metadata));
  }
};

/** The reader's own mark on the item. */
const readersMark = (reader: InboxReader, item: InboxItemRef) =>
  and(
    eq(inboxItemMarks.organizationId, reader.organizationId),
    eq(inboxItemMarks.userId, reader.userId),
    item.type === INBOX_ITEM_TYPE.TASK
      ? eq(inboxItemMarks.entityId, item.taskId)
      : eq(inboxItemMarks.signalId, item.signalId),
  );

/**
 * Takes a mark back; the item is on the list again as its rules say. With no
 * such mark there is nothing to do, so a repeated request ends the same way.
 */
const clearMark = async (
  options: WriteMarkOptions,
  mark: "laterUntil" | "seenAt",
  metadata: MarkMetadata,
) => {
  const { tx, reader, item, recordAuditEvent } = options;
  const [cleared] = await tx
    .update(inboxItemMarks)
    .set({ ...standing(reader, item), [mark]: null, updatedAt: markedAt })
    .where(and(readersMark(reader, item), isNotNull(inboxItemMarks[mark])))
    .returning({ workspaceId: inboxItemMarks.workspaceId });
  if (cleared !== undefined) {
    await recordAuditEvent(tx, markEvent(item, cleared.workspaceId, metadata));
  }
};

/**
 * Whether the reader gave the item to this person and it is still theirs, as
 * far as the reader can see it now.
 */
export const isWithColleague = async (
  tx: Pick<Transaction, "select">,
  reader: InboxReader,
  item: InboxItemRef,
  toUserId: SafeId<"user">,
) => {
  const given = and(
    readersMark(reader, item),
    eq(inboxItemMarks.passedOnTo, toUserId),
  );
  const [mark] =
    item.type === INBOX_ITEM_TYPE.TASK
      ? await tx
          .select({ id: inboxItemMarks.id })
          .from(inboxItemMarks)
          .innerJoin(entities, eq(entities.id, inboxItemMarks.entityId))
          .innerJoin(
            taskAssignees,
            and(
              eq(taskAssignees.entityId, entities.id),
              eq(taskAssignees.userId, toUserId),
            ),
          )
          .where(given)
          .limit(1)
      : await tx
          .select({ id: inboxItemMarks.id })
          .from(inboxItemMarks)
          .innerJoin(signals, eq(signals.id, inboxItemMarks.signalId))
          .where(
            and(
              given,
              eq(signals.assigneeUserId, toUserId),
              signalVisibilityCondition(reader.memberRole),
            ),
          )
          .limit(1);
  return mark !== undefined;
};

/** Whether the reader has already ended the item by seeing it. */
const alreadySeen = async (
  tx: Pick<Transaction, "select">,
  reader: InboxReader,
  item: InboxItemRef,
) => {
  const [mark] = await tx
    .select({ id: inboxItemMarks.id })
    .from(inboxItemMarks)
    .where(
      and(
        readersMark(reader, item),
        isNotNull(inboxItemMarks.seenAt),
        sql`NOT ${reopenedSince(inboxItemMarks.signalId, inboxItemMarks.seenAt)}`,
      ),
    )
    .limit(1);
  return mark !== undefined;
};

/**
 * Puts an item off until a day, or takes that back with null. The item's own
 * day still wins: `inboxItems` shows it then, whatever is stored here.
 */
export const putInboxItemOff = async (
  options: WriteMarkOptions & { laterUntil: string | null },
) => {
  const { tx, reader, item, laterUntil } = options;
  await lockInboxItem(tx, itemId(item));
  const metadata = { change: "inbox-put-off", laterUntil };
  if (laterUntil === null) {
    await clearMark(options, "laterUntil", metadata);
  } else {
    if (laterUntil <= reader.asOf) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: "inbox_day_not_ahead",
          message: "Choose a day after today",
        }),
      );
    }
    const waiting = await waitingItem(tx, reader, item);
    if (waiting === null) {
      return Result.err(inboxItemNotFound());
    }
    await upsertMark(options, waiting.workspaceId, { laterUntil }, metadata);
  }
  return Result.ok({ laterUntil });
};

/**
 * Ends an item that has nothing to finish: a new hearing, or a task nobody
 * can change any more. Anything else has to be finished or dismissed.
 */
export const markInboxItemSeen = async (
  options: WriteMarkOptions & { seen: boolean },
) => {
  const { tx, reader, item, seen } = options;
  await lockInboxItem(tx, itemId(item));
  const metadata = { change: seen ? "inbox-seen" : "inbox-unseen" };
  if (seen) {
    const waiting = await waitingItem(tx, reader, item);
    if (waiting === null) {
      return (await alreadySeen(tx, reader, item))
        ? Result.ok({ seen })
        : Result.err(inboxItemNotFound());
    }
    const endsBySeeing =
      item.type === INBOX_ITEM_TYPE.TASK
        ? !waiting.finishable
        : waiting.signalKind === SIGNAL_KIND.HEARING_CHANGED;
    if (!endsBySeeing) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: "inbox_item_needs_decision",
          message: "This item has to be finished or dismissed",
        }),
      );
    }
    await upsertMark(
      options,
      waiting.workspaceId,
      { seenAt: markedAt },
      metadata,
    );
  } else {
    await clearMark(options, "seenAt", metadata);
  }
  return Result.ok({ seen });
};
