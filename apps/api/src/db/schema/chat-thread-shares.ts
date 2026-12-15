import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  CHAT_THREAD_PARTICIPANT_ROLES,
  CHAT_THREAD_SHARE_TARGETS,
  type ChatThreadParticipantRole,
  type ChatThreadShareTarget,
} from "@stll/api-contract/chat-thread-shares";

import { chatThreads } from "./chat";
import {
  chatThreadReaderStatePolicies,
  chatThreadSharePolicies,
  organization,
  pUuid,
  safeOrganizationId,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  user,
} from "./common";
import { workspaces } from "./contacts";

const sqlValues = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql.raw(`'${value}'`)),
    sql`, `,
  );

/**
 * One share of a chat thread by its owner: with one named member of the
 * organization (`member`), or with everyone who can open the thread's matter
 * (`matter`, at most one per thread). The owner is never a target, and
 * `invited_by_user_id` is always the thread's owner: the
 * `chat_thread_shares_inviter_owns_thread` trigger refuses any other, and a
 * matter share whose matter is not the thread's. Ending a share is deleting
 * its row; every read of the thread re-checks the reader's organization and
 * matter access.
 */
export const chatThreadShares = p.pgTable(
  "chat_thread_shares",
  {
    id: pUuid<"chatThreadShare">().primaryKey(),
    /** The shared thread; deleting it ends every share. */
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** Organization of the thread, so tenant filters need no join. */
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** Whom the share covers: one named member, or the thread's matter. */
    targetKind: p
      .text("target_kind", { enum: CHAT_THREAD_SHARE_TARGETS })
      .notNull()
      .$type<ChatThreadShareTarget>(),
    /** The named colleague of a `member` share; null for a `matter` share. */
    userId: p.text("user_id").references(() => user.id, {
      onDelete: "cascade",
    }),
    /** The thread's matter for a `matter` share; null for a `member` share. */
    workspaceId: safeWorkspaceId("workspace_id"),
    /** What the covered people may do in the thread. */
    role: p
      .text("role", { enum: CHAT_THREAD_PARTICIPANT_ROLES })
      .notNull()
      .$type<ChatThreadParticipantRole>(),
    /** The thread's owner, who shared it. */
    invitedByUserId: p
      .text("invited_by_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    // A matter share's matter is in the share's own organization.
    p
      .foreignKey({
        columns: [table.workspaceId, table.organizationId],
        foreignColumns: [workspaces.id, workspaces.organizationId],
        name: "chat_thread_shares_workspace_organization_fk",
      })
      .onDelete("cascade"),
    // One share per named member, and at most one matter share, per thread.
    p
      .unique("chat_thread_shares_target_key")
      .on(table.threadId, table.targetKind, table.userId)
      .nullsNotDistinct(),
    // A reader's named shares, and an organization's matter shares.
    p
      .index("chat_thread_shares_org_target_user_idx")
      .on(table.organizationId, table.targetKind, table.userId, table.threadId),
    p.index("chat_thread_shares_user_idx").on(table.userId),
    p.index("chat_thread_shares_workspace_idx").on(table.workspaceId),
    p.index("chat_thread_shares_invited_by_idx").on(table.invitedByUserId),
    p.check(
      "chat_thread_shares_target_kind_check",
      sql`${table.targetKind} IN (${sqlValues(CHAT_THREAD_SHARE_TARGETS)})`,
    ),
    p.check(
      "chat_thread_shares_role_check",
      sql`${table.role} IN (${sqlValues(CHAT_THREAD_PARTICIPANT_ROLES)})`,
    ),
    p.check(
      "chat_thread_shares_target_shape_check",
      sql`(${table.targetKind} = 'member' AND ${table.userId} IS NOT NULL AND ${table.workspaceId} IS NULL) OR (${table.targetKind} = 'matter' AND ${table.userId} IS NULL AND ${table.workspaceId} IS NOT NULL)`,
    ),
    p.check(
      "chat_thread_shares_not_owner_check",
      sql`${table.userId} IS DISTINCT FROM ${table.invitedByUserId}`,
    ),
    ...chatThreadSharePolicies(),
  ],
);

/**
 * A reader's own state of a thread shared with them: when they last read it
 * and whether they pinned it. The owner's states stay on `chat_threads`; a
 * reader without a row has never marked the thread and has not pinned it.
 * Only the reader reads or writes their row.
 */
export const chatThreadReaderStates = p.pgTable(
  "chat_thread_reader_states",
  {
    /** The shared thread; deleting it deletes every reader's state of it. */
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** Organization of the thread, so tenant filters need no join. */
    organizationId: safeOrganizationId("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** The reader whose state this is. */
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** When the reader last marked the thread read; null reads as unread. */
    lastReadAt: timestamptz("last_read_at"),
    /** When the reader pinned the thread; null is unpinned. */
    pinnedAt: timestamptz("pinned_at"),
  },
  (table) => [
    p.primaryKey({
      name: "chat_thread_reader_states_pkey",
      columns: [table.threadId, table.userId],
    }),
    // A reader's own rows in an organization.
    p
      .index("chat_thread_reader_states_org_user_idx")
      .on(table.organizationId, table.userId),
    p.index("chat_thread_reader_states_user_idx").on(table.userId),
    ...chatThreadReaderStatePolicies(),
  ],
);
