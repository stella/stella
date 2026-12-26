import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import type {
  DocumentCommentRef,
  NotificationEntityType,
  NotificationKind,
  NotificationMetadataValue,
} from "@stll/api-contract/notifications";

import { notifications } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { createTimestampIdCursorCodec } from "@/api/lib/db-pagination";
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

export const notificationCursor = createTimestampIdCursorCodec({
  column: notifications.createdAt,
  brandId: brandPersistedNotificationId,
});

export type NotificationListItem = {
  id: SafeId<"notification">;
  kind: NotificationKind;
  metadata: NotificationMetadataValue;
  entityType: NotificationEntityType | null;
  entityId: string | null;
  /** The comment it tells of, where the chat it points at opens. */
  commentId: SafeId<"comment"> | null;
  /** The comment in the document pointed at. */
  documentComment: DocumentCommentRef | null;
  /**
   * The matter the pointer lives in, or null for a kind that points at nothing
   * and for a pointer whose matter has since been deleted. The client renders a
   * link only when it has all three, so a stale pointer degrades to plain text
   * rather than to a route that cannot resolve.
   */
  workspaceId: SafeId<"workspace"> | null;
  readAt: string | null;
  createdAt: string;
};

export const toNotificationListItem = (row: {
  id: SafeId<"notification">;
  kind: NotificationKind;
  metadata: NotificationMetadataValue;
  entityType: NotificationEntityType | null;
  entityId: string | null;
  commentId: SafeId<"comment"> | null;
  documentComment: DocumentCommentRef | null;
  workspaceId: SafeId<"workspace"> | null;
  readAt: Date | null;
  createdAt: Date;
}): NotificationListItem => ({
  id: row.id,
  kind: row.kind,
  metadata: row.metadata,
  entityType: row.entityType,
  entityId: row.entityId,
  commentId: row.commentId,
  documentComment: row.documentComment,
  workspaceId: row.workspaceId,
  readAt: row.readAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

// Totality guard, bidirectional: every schema column must be projected onto
// the response or explicitly excused above, and the projection cannot carry
// a field that traces back to no real column.
type MissingProjectedNotificationColumn = UnprojectedColumns<
  NotificationRow,
  NotificationListItem,
  (typeof UNPROJECTED_NOTIFICATION_COLUMNS)[number]
>;
type UnexpectedProjectedNotificationColumn = UnbackedProjectionKeys<
  NotificationRow,
  NotificationListItem,
  (typeof UNPROJECTED_NOTIFICATION_COLUMNS)[number]
>;

true satisfies MissingProjectedNotificationColumn extends never ? true : never;
true satisfies UnexpectedProjectedNotificationColumn extends never
  ? true
  : never;

/**
 * Unread notifications for one user in one organization.
 *
 * Counted in the database rather than derived from the page the client holds:
 * the panel shows a bounded page, so a client-side count would report "20"
 * forever once history exceeds a page. Served by the partial unread index, so
 * the scan is proportional to what is unread, not to the whole history.
 */
export const readUnreadCountInTx = async (
  tx: Transaction,
  {
    organizationId,
    userId,
  }: { organizationId: SafeId<"organization">; userId: SafeId<"user"> },
) =>
  await tx.$count(
    notifications,
    and(
      eq(notifications.userId, userId),
      eq(notifications.organizationId, organizationId),
      eq(notifications.inInbox, true),
      isNull(notifications.readAt),
    ),
  );
