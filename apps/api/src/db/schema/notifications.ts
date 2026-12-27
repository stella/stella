import * as p from "drizzle-orm/pg-core";

import {
  STORED_NOTIFICATION_ENTITY_TYPES,
  STORED_NOTIFICATION_KINDS,
} from "@stll/api-contract/notifications";
import type {
  DocumentCommentRef,
  NotificationMetadataValue,
} from "@stll/api-contract/notifications";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import { entityFeaturePolicies } from "../entity-feature-policies";
import { comments } from "./comments";
import {
  jsonb,
  notificationPolicies,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  sql,
  timestamptz,
  user,
} from "./common";
import { workspaces } from "./contacts";

const NOTIFICATION_KIND_SQL_VALUES = STORED_NOTIFICATION_KINDS.map((kind) =>
  sql.raw(`'${kind}'`),
);
const NOTIFICATION_ENTITY_TYPE_SQL_VALUES =
  STORED_NOTIFICATION_ENTITY_TYPES.map((entityType) =>
    sql.raw(`'${entityType}'`),
  );

/**
 * A per-user awareness pointer: "you were mentioned", "your export finished",
 * "announcement". Read/unread is its only
 * state — `readAt IS NULL` means unread, so there is no boolean to disagree
 * with the timestamp.
 *
 * `organizationId` records the organization the event happened in. The list
 * endpoint filters to the caller's ACTIVE organization so a user who belongs
 * to several firms does not see one firm's activity while working in another,
 * and RLS pins both recipient and organization so that separation survives a
 * handler that forgets the filter. RLS also requires access to the matter a
 * row points into, and hides a row about a comment while the comment's own
 * item is hidden; the gate columns keep that answer on the row, so no read
 * looks the comment up.
 *
 * `idempotencyKey` makes producers replay-safe: a retried worker job, a BullMQ
 * redelivery, or two workers racing the same run insert the same key and the
 * unique index turns the duplicate into a no-op.
 */
export const notifications = p.pgTable(
  "notifications",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"notification">().primaryKey(),
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /**
     * The matter the entity pointer lives in, so the client can build the
     * `/workspaces/:workspaceId/...` link a bare entity id cannot address.
     * Null for a kind that points at nothing, and null again once the matter
     * is deleted: `ON DELETE SET NULL` keeps matter deletion unblocked and
     * leaves the row as a linkless message rather than removing the history.
     * While set, the recipient must still be able to access the matter for
     * the row to be read or marked read, and a pointer to a chat asks for the
     * chat itself (`notificationPolicies`).
     */
    workspaceId: safeWorkspaceId("workspace_id").references(
      () => workspaces.id,
      {
        onDelete: "set null",
      },
    ),
    kind: p.text({ enum: STORED_NOTIFICATION_KINDS }).notNull(),
    /** Exactly the ICU parameters this kind's message renders. */
    metadata: jsonb().$type<NotificationMetadataValue>().notNull(),
    entityType: p.text("entity_type", {
      enum: STORED_NOTIFICATION_ENTITY_TYPES,
    }),
    entityId: p.text("entity_id"),
    /**
     * The comment it tells of, wherever that comment sits; deleted with it.
     * NULL when it is about no comment, or was filed before this was recorded.
     */
    commentId: safeUuid<"comment">("comment_id").references(() => comments.id, {
      onDelete: "cascade",
    }),
    /**
     * The comment of the document pointed at; null where the notification is
     * not about one.
     */
    documentComment: jsonb("document_comment").$type<DocumentCommentRef>(),
    idempotencyKey: p.text("idempotency_key").notNull(),
    /**
     * Whether the row shows in its recipient's inbox. False when they turned
     * this kind off in the app but still take it by push or email: the row is
     * what those deliveries read.
     */
    inInbox: p.boolean("in_inbox").notNull().default(true),
    /** NULL means unread. There is no `is_read` mirror to drift from this. */
    readAt: timestamptz("read_at"),
    /**
     * When a worker took the email about it to send; no other worker sends
     * one after that. NULL while none was sent, and again once the mail
     * service turned the message away.
     */
    emailClaimedAt: timestamptz("email_claimed_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .uniqueIndex("notifications_user_idempotency_uidx")
      .on(table.userId, table.idempotencyKey),
    p
      .index("notifications_user_org_created_idx")
      .on(table.userId, table.organizationId, table.createdAt.desc(), table.id),
    // Partial: the unread badge counts a tiny slice of a long history, and the
    // index stays proportional to what is actually unread rather than to the
    // whole table.
    p
      .index("notifications_user_org_unread_idx")
      .on(table.userId, table.organizationId)
      .where(sql`${table.readAt} IS NULL`),
    // Finds an item's newer events, for an inbox of one row per item.
    p
      .index("notifications_item_idx")
      .on(
        table.userId,
        table.organizationId,
        table.entityType,
        table.entityId,
        table.createdAt,
        table.id,
      )
      .where(sql`${table.inInbox}`),
    // Finds what goes when a comment is deleted.
    p
      .index("notifications_comment_idx")
      .on(table.commentId)
      .where(sql`${table.commentId} IS NOT NULL`),
    p.check(
      "notifications_kind_check",
      sql`${table.kind} in (${sql.join(NOTIFICATION_KIND_SQL_VALUES, sql`, `)})`,
    ),
    p.check(
      "notifications_entity_type_check",
      sql`${table.entityType} is null or ${table.entityType} in (${sql.join(NOTIFICATION_ENTITY_TYPE_SQL_VALUES, sql`, `)})`,
    ),
    // A pointer is either whole or absent; a half-set pointer is a producer
    // bug that would reach the client as an unresolvable link.
    p.check(
      "notifications_entity_pointer_check",
      sql`(${table.entityType} IS NULL) = (${table.entityId} IS NULL)`,
    ),
    ...entityFeaturePolicies(
      table,
      new Map([
        [table.commentId, { kind: "owned-by-parent", parent: comments }],
      ]),
    ),
    ...notificationPolicies(),
  ],
);
