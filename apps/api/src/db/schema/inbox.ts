import * as p from "drizzle-orm/pg-core";

import { accountErasureRecipientPolicies } from "../account-erasure-policies";
import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
  entityFeatureWorkspaceGateColumns,
} from "../entity-feature-gate-columns";
import {
  inboxItemMarkPolicies,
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
import { entities } from "./entities";
import { signals } from "./signals";

/**
 * What one person did with one Inbox row, beyond finishing it: put it off,
 * saw it, or passed it on. The row itself stays with its task or signal.
 *
 * A mark never ends an item. `inboxItems` in `lib/signals/inbox/items.ts` decides
 * what each mark hides and until when, so a date that moves closer brings an
 * item back whatever is stored here.
 */
export const inboxItemMarks = p.pgTable(
  "inbox_item_marks",
  {
    ...entityFeatureGateColumns(),
    ...entityFeatureWorkspaceGateColumns(),
    id: pUuid<"inboxItemMark">().primaryKey(),
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Matter of the item; null for a signal that belongs to none. */
    workspaceId: safeWorkspaceId("workspace_id"),
    /** Whose Inbox the mark is about. */
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** The task, when the item is one. */
    entityId: safeUuid<"entity">("entity_id"),
    /** The signal, when the item is one. */
    signalId: safeUuid<"signal">("signal_id"),
    /** The day the person asked to see the item again. */
    laterUntil: p.date("later_until", { mode: "string" }),
    /** When the person marked an item seen that they cannot finish. */
    seenAt: timestamptz("seen_at"),
    /** When the person passed the item on; it stays under With others. */
    passedOnAt: timestamptz("passed_on_at"),
    /** Whom they passed it on to; null once that account is deleted. */
    passedOnTo: p
      .text("passed_on_to")
      .references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "inbox_item_marks_workspace_organization_fk",
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "inbox_item_marks_entity_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "inbox_item_marks_signal_fk",
        columns: [table.signalId, table.organizationId],
        foreignColumns: [signals.id, signals.organizationId],
      })
      .onDelete("cascade"),
    p
      .unique("inbox_item_marks_user_entity_unq")
      .on(table.userId, table.entityId),
    p
      .unique("inbox_item_marks_user_signal_unq")
      .on(table.userId, table.signalId),
    p.index("inbox_item_marks_workspace_idx").on(table.workspaceId),
    p.index("inbox_item_marks_entity_idx").on(table.entityId),
    p.index("inbox_item_marks_signal_idx").on(table.signalId),
    p.index("inbox_item_marks_passed_on_to_idx").on(table.passedOnTo),
    p.check(
      "inbox_item_marks_one_item_check",
      sql`num_nonnulls(${table.entityId}, ${table.signalId}) = 1`,
    ),
    p.check(
      "inbox_item_marks_entity_workspace_check",
      sql`${table.entityId} IS NULL OR ${table.workspaceId} IS NOT NULL`,
    ),
    p.check(
      "inbox_item_marks_passed_on_check",
      sql`${table.passedOnTo} IS NULL OR ${table.passedOnAt} IS NOT NULL`,
    ),
    ...accountErasureRecipientPolicies("inbox_item_marks", "passed_on_to"),
    ...inboxItemMarkPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);
