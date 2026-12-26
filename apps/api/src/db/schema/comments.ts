import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { COMMENT_BODY_MAX_LENGTH } from "@stll/api-contract/comments";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
} from "../entity-feature-gate-columns";
import { chatMessages, chatThreads } from "./chat";
import {
  commentAuthorPolicies,
  commentMentionAuthorPolicies,
  pUuid,
  safeUuid,
  safeWorkspaceId,
  threadCommentMentionPolicies,
  threadCommentPolicies,
  timestamptz,
  user,
  wsPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities } from "./entities";

/**
 * A colleague's comment on a task or list item, or on one message of a chat
 * thread. Everyone who can open the matter, or the thread, reads it; only its
 * author changes or deletes it. The body is plain text, with each mention
 * written out as `@Name`, so it reads the same in an export or an API answer;
 * `comment_mentions` says whom each one names.
 *
 * A comment in a chat belongs to the thread and points at the message it is
 * on: when a retry or an edit removes that message, the comment stays.
 *
 * A comment on a chat message is for people: it is no part of the message, and
 * nothing that builds model context reads this table.
 */
export const comments = p.pgTable(
  "comments",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"comment">().primaryKey(),
    /**
     * Matter of the commented item. Null for a comment in a chat thread, in a
     * matter's thread too: who reads the thread decides who reads the comment,
     * never the matter alone.
     */
    workspaceId: safeWorkspaceId("workspace_id"),
    /** The task or list item the comment is on; deleted with it. */
    entityId: safeUuid<"entity">("entity_id"),
    /** The chat thread the comment is in; deleted with it. */
    threadId: safeUuid<"chatThread">("thread_id"),
    /**
     * The chat message the comment is on, named when it is written; null once
     * a retry or an edit has removed that message.
     */
    messageId: safeUuid<"chatMessage">("message_id"),
    /** What the author wrote, as plain text. */
    body: p.varchar({ length: COMMENT_BODY_MAX_LENGTH }).notNull(),
    /** Who wrote it; null once their account is deleted. */
    authorId: p.text("author_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    /** When the author last changed the body; null if they never did. */
    editedAt: timestamptz("edited_at"),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "comments_entity_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "comments_workspace_fk",
        columns: [table.workspaceId],
        foreignColumns: [workspaces.id],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "comments_thread_fk",
        columns: [table.threadId],
        foreignColumns: [chatThreads.id],
      })
      .onDelete("cascade"),
    // The migration clears `message_id` alone, `ON DELETE SET NULL
    // ("message_id")`: a column list drizzle cannot declare.
    p
      .foreignKey({
        name: "comments_message_fk",
        columns: [table.messageId, table.threadId],
        foreignColumns: [chatMessages.id, chatMessages.threadId],
      })
      .onDelete("set null"),
    p.check(
      "comments_parent_check",
      sql`(${table.workspaceId} IS NOT NULL AND ${table.entityId} IS NOT NULL AND ${table.threadId} IS NULL AND ${table.messageId} IS NULL) OR (${table.workspaceId} IS NULL AND ${table.entityId} IS NULL AND ${table.threadId} IS NOT NULL)`,
    ),
    p
      .index("comments_entity_id_idx")
      .on(table.workspaceId, table.entityId, table.id),
    p.index("comments_thread_id_idx").on(table.threadId, table.id),
    p.index("comments_message_idx").on(table.messageId, table.threadId),
    p.index("comments_author_idx").on(table.authorId),
    p.unique("comments_id_ws_unq").on(table.id, table.workspaceId),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
    ...threadCommentPolicies(),
    ...commentAuthorPolicies(),
  ],
);

/**
 * One person named in a comment, and where: `body` from `start` to `end`
 * (UTF-16 offsets) is the written `@Name`. The row names the person by id, so
 * a later change of name never changes whom the comment mentioned.
 */
export const commentMentions = p.pgTable(
  "comment_mentions",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"commentMention">().primaryKey(),
    /**
     * Matter of the comment, so tenant filters need no join; null for a
     * comment in a chat thread, as on the comment itself.
     */
    workspaceId: safeWorkspaceId("workspace_id"),
    /** The comment that names the person; deleted with it. */
    commentId: safeUuid<"comment">("comment_id").notNull(),
    /** The person named. */
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    start: p.integer("start").notNull(),
    end: p.integer("end").notNull(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "comment_mentions_comment_fk",
        columns: [table.commentId, table.workspaceId],
        foreignColumns: [comments.id, comments.workspaceId],
      })
      .onDelete("cascade"),
    // The pair above is not checked for a row without a matter.
    p
      .foreignKey({
        name: "comment_mentions_comment_id_fk",
        columns: [table.commentId],
        foreignColumns: [comments.id],
      })
      .onDelete("cascade"),
    p.unique("comment_mentions_start_key").on(table.commentId, table.start),
    p.index("comment_mentions_user_idx").on(table.userId),
    p.index("comment_mentions_workspace_idx").on(table.workspaceId),
    p.check(
      "comment_mentions_range_check",
      sql`${table.start} >= 0 AND ${table.end} > ${table.start}`,
    ),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.commentId, { kind: "owned-by-parent", parent: comments }],
      ]),
    }),
    ...threadCommentMentionPolicies(),
    ...commentMentionAuthorPolicies(),
  ],
);
