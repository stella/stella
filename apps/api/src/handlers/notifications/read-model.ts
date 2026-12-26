import type { SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";
import type {
  DocumentCommentRef,
  NotificationEntityType,
  NotificationKind,
  NotificationMetadataValue,
} from "@stll/api-contract/notifications";

import { notifications } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
import type { NotificationItem } from "@/api/lib/notifications/notification-items";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { brandPersistedNotificationId } from "@/api/lib/safe-id-boundaries";

type NotificationRow = typeof notifications.$inferSelect;

// Columns intentionally not sent to the client.
const UNPROJECTED_NOTIFICATION_COLUMNS = [
  // RLS already pins every row to the caller; re-stating it client-side
  // would be redundant with the identity the client already has.
  "userId",
  // The list endpoint scopes to the caller's active organization, which the
  // client already knows from its own session.
  "organizationId",
  // Producer-only dedup key for replay-safe inserts; never read back.
  "idempotencyKey",
  // Row security's record of whether the comment's own item may be seen.
  "entityFeatureGate",
  "entityFeatureWorkspaceIds",
  // Bookkeeping of the email about the row.
  "emailClaimedAt",
  // The list returns only rows in the inbox, so every row it returns is one.
  "inInbox",
] as const satisfies readonly (keyof NotificationRow)[];

export const notificationParamsSchema = v.object({
  notificationId: resourceIdSchema("notification"),
});

/** The inbox's position, over `createdAt` of the table or of an alias of it. */
export const notificationCursorOn = (createdAt: SQLWrapper) =>
  createTimestampIdCursorCodec({
    column: createdAt,
    brandId: brandPersistedNotificationId,
  });

export const notificationCursor = notificationCursorOn(notifications.createdAt);

/** The parts of a listed row that are columns of an event. */
type NotificationEvent = {
  /** The item's newest event. Marking it read reads the earlier ones with it. */
  id: SafeId<"notification">;
  /**
   * What the row says happened, with `metadata`: the item's newest event, or
   * its newest unread mention of the reader, which outranks the rest. An
   * unavailable item has no metadata.
   */
  kind: NotificationKind;
  metadata: NotificationMetadataValue;
  entityType: NotificationEntityType | null;
  entityId: string | null;
  /**
   * The matter the pointer lives in, or null for a kind that points at nothing
   * and for a pointer whose matter has since been deleted.
   */
  workspaceId: SafeId<"workspace"> | null;
  /**
   * The comment the item opens at, a task's or a chat's: the newest unread one,
   * else the newest event's.
   */
  commentId: SafeId<"comment"> | null;
  /** The same for a document, whose comments are in its file. */
  documentComment: DocumentCommentRef | null;
  /** Null while any event of the item is unread. */
  readAt: string | null;
  /** When the newest event happened. */
  createdAt: string;
};

export type NotificationListItem = NotificationEvent & {
  /** What the row is about, as its reader may see it now. */
  item: NotificationItem;
  /** How many of the item's events are unread; at most one for an unavailable item. */
  unreadEventCount: number;
};

/** What the unread events of an item add to its newest one. */
export type UnreadNotificationEvents = {
  count: number;
  /** The newest unread comment, in whichever of the two its item has. */
  commentId: SafeId<"comment"> | null;
  documentComment: DocumentCommentRef | null;
  /** The metadata of the newest unread mention, null when there is none. */
  mentionMetadata: NotificationMetadataValue | null;
};

type NewestNotificationEvent = Omit<
  NotificationEvent,
  "createdAt" | "readAt"
> & { createdAt: Date; readAt: Date | null };

export const toNotificationListItem = (
  newest: NewestNotificationEvent,
  unread: UnreadNotificationEvents | undefined,
  item: NotificationItem,
): NotificationListItem => {
  if (item.status === "unavailable") {
    // Its reader may no longer see what the news says, or who it names: the
    // row stays, unread as one thing, so that it can be cleared.
    return {
      id: newest.id,
      kind: newest.kind,
      metadata: {},
      entityType: newest.entityType,
      entityId: newest.entityId,
      workspaceId: newest.workspaceId,
      commentId: null,
      documentComment: null,
      readAt:
        unread === undefined ? (newest.readAt?.toISOString() ?? null) : null,
      createdAt: newest.createdAt.toISOString(),
      item,
      unreadEventCount: unread === undefined ? 0 : 1,
    };
  }
  const mention = unread?.mentionMetadata ?? null;
  return {
    id: newest.id,
    kind: mention === null ? newest.kind : NOTIFICATION_KIND.MENTION,
    metadata: mention ?? newest.metadata,
    entityType: newest.entityType,
    entityId: newest.entityId,
    workspaceId: newest.workspaceId,
    commentId: unread?.commentId ?? newest.commentId,
    documentComment: unread?.documentComment ?? newest.documentComment,
    readAt:
      unread === undefined ? (newest.readAt?.toISOString() ?? null) : null,
    createdAt: newest.createdAt.toISOString(),
    item,
    unreadEventCount: unread?.count ?? 0,
  };
};

// Totality guard, bidirectional: every schema column must be projected onto
// the response or explicitly excused above, and the projection cannot carry
// a field that traces back to no real column.
type MissingProjectedNotificationColumn = UnprojectedColumns<
  NotificationRow,
  NotificationEvent,
  (typeof UNPROJECTED_NOTIFICATION_COLUMNS)[number]
>;
type UnexpectedProjectedNotificationColumn = UnbackedProjectionKeys<
  NotificationRow,
  NotificationEvent,
  (typeof UNPROJECTED_NOTIFICATION_COLUMNS)[number]
>;

true satisfies MissingProjectedNotificationColumn extends never ? true : never;
true satisfies UnexpectedProjectedNotificationColumn extends never
  ? true
  : never;
