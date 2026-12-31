import { panic } from "better-result";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import type { Column, SQL } from "drizzle-orm";

import {
  NOTIFICATION_ENTITY_TYPE,
  NOTIFICATION_ENTITY_TYPES,
} from "@stll/api-contract/notifications";
import type { NotificationEntityType } from "@stll/api-contract/notifications";

import { member } from "@/api/db/auth-schema";
import { SETTING_USER_ID } from "@/api/db/rls";
import {
  chatThreads,
  correspondenceDropLogs,
  desktopEditSessions,
  entities,
  notifications,
  reportExports,
  signals,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { retainedRecoveryDraft } from "@/api/lib/entities/retained-drafts";
import { isLiveNotification } from "@/api/lib/notifications/live-notifications";
import { rolesGranting } from "@/api/lib/permission-authorization";
import {
  brandPersistedChatThreadId,
  brandPersistedCorrespondenceDropId,
  brandPersistedDesktopEditSessionId,
  brandPersistedEntityId,
  brandPersistedReportExportId,
  brandPersistedSignalId,
} from "@/api/lib/safe-id-boundaries";

/**
 * What a notification is about is the pointer it stores: every row pointing at
 * the same thing, whatever its kind, tells of the same item. A row that points
 * at nothing is an item of its own.
 */
type NotificationColumns = Record<
  | "createdAt"
  | "entityId"
  | "entityType"
  | "id"
  | "inInbox"
  | "kind"
  | "organizationId"
  | "userId",
  Column
>;

/** One value per item, equal for all of an item's rows. */
const notificationItemKeySql = ({
  entityId,
  entityType,
  id,
}: NotificationColumns): SQL<string> =>
  sql<string>`coalesce(${entityType} || ':' || ${entityId}, ${id}::text)`;

/**
 * Whether `other` tells of the same item as `row`. Unknown, so never true,
 * for a row that points at nothing.
 */
export const sameNotificationItem = (
  other: NotificationColumns,
  row: NotificationColumns,
): SQL =>
  sql`(${other.entityType} = ${row.entityType} and ${other.entityId} = ${row.entityId})`;

/** Whether `other` happened after `row`, in the order the inbox lists them. */
export const isLaterNotification = (
  other: NotificationColumns,
  row: NotificationColumns,
): SQL =>
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- two columns compared in Postgres at full precision, no Date involved
  sql`(${other.createdAt}, ${other.id}) > (${row.createdAt}, ${row.id})`;

/** Whose inbox: somebody who belongs to several firms has one in each. */
export type NotificationInbox = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * The rows an inbox shows; one kept for push or email alone, or of a retired
 * kind, is not among them.
 */
export const inNotificationInbox = (
  table: NotificationColumns,
  { organizationId, userId }: NotificationInbox,
): SQL | undefined =>
  and(
    eq(table.userId, userId),
    eq(table.organizationId, organizationId),
    eq(table.inInbox, true),
    isLiveNotification(table),
  );

/**
 * How many items hold something unread: the number on the bell, on the phone's
 * icon and beside "Unread".
 *
 * Counted in the database rather than from the page a client holds, which
 * shows a bounded part of the history. Served by the partial unread index, so
 * the scan is proportional to what is unread.
 */
export const readUnreadCountInTx = async (
  tx: Transaction,
  inbox: NotificationInbox,
): Promise<number> => {
  const [row] = await tx
    .select({
      count: sql<number>`count(distinct ${notificationItemKeySql(notifications)})::int`,
    })
    .from(notifications)
    .where(
      and(
        inNotificationInbox(notifications, inbox),
        isNull(notifications.readAt),
      ),
    );
  return row?.count ?? panic("An aggregate returns a row");
};

/** What a notification points at, as its row stores it. */
export type NotificationPointer = {
  entityId: string | null;
  entityType: NotificationEntityType | null;
  workspaceId: SafeId<"workspace"> | null;
};

export type NotificationItem =
  /** The notification points at nothing. */
  | { status: "none" }
  /** What it points at can be opened; `name` is null for one without a name of its own. */
  | { status: "available"; name: string | null }
  /** Deleted, or closed to the reader since. */
  | { status: "unavailable" };

const NONE: NotificationItem = { status: "none" };
const UNAVAILABLE: NotificationItem = { status: "unavailable" };

type FoundItem = {
  id: string;
  name: string | null;
  workspaceId: SafeId<"workspace"> | null;
};

/** The items of one type with these ids, as far as `tx` may see them. */
const findItems = async (
  tx: Transaction,
  entityType: NotificationEntityType,
  ids: readonly string[],
): Promise<readonly FoundItem[]> => {
  switch (entityType) {
    case NOTIFICATION_ENTITY_TYPE.CHAT_THREAD:
      return await tx
        .select({
          id: chatThreads.id,
          name: chatThreads.title,
          workspaceId: sql<null>`null`,
        })
        .from(chatThreads)
        .where(inArray(chatThreads.id, ids.map(brandPersistedChatThreadId)))
        .limit(ids.length);
    case NOTIFICATION_ENTITY_TYPE.DOCUMENT:
    case NOTIFICATION_ENTITY_TYPE.ENTITY:
    case NOTIFICATION_ENTITY_TYPE.TASK:
      return await tx
        .select({
          id: entities.id,
          name: entities.name,
          workspaceId: entities.workspaceId,
        })
        .from(entities)
        .where(inArray(entities.id, ids.map(brandPersistedEntityId)))
        .limit(ids.length);
    // Gone once its text is: after its last day, or with its matter.
    case NOTIFICATION_ENTITY_TYPE.RECOVERY_DRAFT:
      return await tx
        .select({
          id: desktopEditSessions.id,
          name: desktopEditSessions.fileName,
          workspaceId: desktopEditSessions.workspaceId,
        })
        .from(desktopEditSessions)
        .where(
          and(
            inArray(
              desktopEditSessions.id,
              ids.map(brandPersistedDesktopEditSessionId),
            ),
            retainedRecoveryDraft(),
          ),
        )
        .limit(ids.length);
    // An export is named by what its notification says.
    case NOTIFICATION_ENTITY_TYPE.REPORT_EXPORT:
      return await tx
        .select({
          id: reportExports.id,
          name: sql<null>`null`,
          workspaceId: reportExports.workspaceId,
        })
        .from(reportExports)
        .where(inArray(reportExports.id, ids.map(brandPersistedReportExportId)))
        .limit(ids.length);
    // Unnamed: the matter's list says what was refused.
    case NOTIFICATION_ENTITY_TYPE.CORRESPONDENCE_DROP:
      return await tx
        .select({
          id: correspondenceDropLogs.id,
          name: sql<null>`null`,
          workspaceId: correspondenceDropLogs.workspaceId,
        })
        .from(correspondenceDropLogs)
        .where(
          inArray(
            correspondenceDropLogs.id,
            ids.map(brandPersistedCorrespondenceDropId),
          ),
        )
        .limit(ids.length);
    // Unnamed: what it says stays in the Inbox. Outside a matter it opens for
    // those who may triage, and whoever asked for it may read its answer.
    case NOTIFICATION_ENTITY_TYPE.SIGNAL:
      return await tx
        .select({
          id: signals.id,
          name: sql<null>`null`,
          workspaceId: signals.workspaceId,
        })
        .from(signals)
        .where(
          and(
            inArray(signals.id, ids.map(brandPersistedSignalId)),
            // sql-perf-allow: bounded by the ids of one page of notifications
            or(
              isNotNull(signals.workspaceId),
              sql`${signals.createdByUserId} = (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))`,
              exists(
                tx
                  .select({ id: member.id })
                  .from(member)
                  .where(
                    and(
                      eq(member.organizationId, signals.organizationId),
                      sql`${member.userId} = (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))`,
                      inArray(
                        member.role,
                        rolesGranting({ signal: ["triage"] }),
                      ),
                    ),
                  ),
              ),
            ),
          ),
        )
        .limit(ids.length);
    default:
      entityType satisfies never;
      return panic("Unknown notification entity type", { entityType });
  }
};

/** One value per item a pointer can name. */
const pointerKey = (entityType: NotificationEntityType, entityId: string) =>
  `${entityType}:${entityId}`;

/**
 * What each of `pointers` leads to, in the same order, read under the row
 * security of `tx`: what its reader could not open is unavailable, and never
 * named.
 */
export const readNotificationItems = async (
  tx: Transaction,
  pointers: readonly NotificationPointer[],
): Promise<NotificationItem[]> => {
  const idsByType = new Map<NotificationEntityType, Set<string>>();
  for (const { entityId, entityType } of pointers) {
    if (entityType !== null && entityId !== null) {
      const ids = idsByType.get(entityType) ?? new Set();
      idsByType.set(entityType, ids.add(entityId));
    }
  }
  const found = new Map<string, FoundItem>();
  for (const entityType of NOTIFICATION_ENTITY_TYPES) {
    const ids = idsByType.get(entityType);
    if (ids === undefined) {
      continue;
    }
    for (const item of await findItems(tx, entityType, [...ids])) {
      found.set(pointerKey(entityType, item.id), item);
    }
  }
  return pointers.map((pointer) => {
    const { entityId, entityType } = pointer;
    if (entityType === null || entityId === null) {
      return NONE;
    }
    const item = found.get(pointerKey(entityType, entityId));
    // All but a chat live in a matter, which a deleted matter's row has lost.
    const inItsMatter =
      entityType === NOTIFICATION_ENTITY_TYPE.CHAT_THREAD ||
      item?.workspaceId === pointer.workspaceId;
    return item === undefined || !inItsMatter
      ? UNAVAILABLE
      : { status: "available", name: item.name === "" ? null : item.name };
  });
};
