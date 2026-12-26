import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { COMMENT_BODY_MAX_LENGTH } from "@stll/api-contract/comments";

import {
  entityFeatureGateChecks,
  entityFeatureGateColumns,
} from "../entity-feature-gate-columns";
import {
  commentAuthorPolicies,
  commentMentionAuthorPolicies,
  pUuid,
  safeUuid,
  safeWorkspaceId,
  timestamptz,
  user,
  wsPolicies,
} from "./common";
import { workspaces } from "./contacts";
import { entities } from "./entities";
import { properties } from "./properties";

/**
 * A colleague's comment on a task or list item. Everyone who can open the
 * matter reads it; only its author changes or deletes it. The body is plain
 * text, with each mention written out as `@Name`, so it reads the same in an
 * export or an API answer; `comment_mentions` says whom each one names.
 */
export const comments = p.pgTable(
  "comments",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"comment">().primaryKey(),
    /** Matter of the commented item. */
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    /** The task or list item the comment is on; deleted with it. */
    entityId: safeUuid<"entity">("entity_id").notNull(),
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
      .index("comments_entity_id_idx")
      .on(table.workspaceId, table.entityId, table.id),
    p.index("comments_author_idx").on(table.authorId),
    p.unique("comments_id_ws_unq").on(table.id, table.workspaceId),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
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
    /** Matter of the comment, so tenant filters need no join. */
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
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
    ...commentMentionAuthorPolicies(),
  ],
);

/**
 * One person named in a comment of a document, written once a stored version
 * holds that comment. The comment itself lives in the DOCX only, where the
 * name reads as plain `@Name`; a name that arrives inside a file has no row.
 * Only the server's own work writes and reads it; requests have no access.
 */
export const documentCommentMentions = p.pgTable(
  "document_comment_mentions",
  {
    ...entityFeatureGateColumns(),
    id: pUuid<"documentCommentMention">().primaryKey(),
    /** Matter of the document. */
    workspaceId: safeWorkspaceId("workspace_id").notNull(),
    /** The document the comment is in; the row is deleted with it. */
    entityId: safeUuid<"entity">("entity_id").notNull(),
    /** The file column whose document holds the comment. */
    propertyId: safeUuid<"property">("property_id").notNull(),
    /**
     * The comment, as the file names it: the `w14:paraId` its thread is keyed
     * by, which stays the same across saves and versions.
     */
    commentParaId: p.varchar("comment_para_id", { length: 8 }).notNull(),
    /**
     * When the comment was written, as the file spells it; null where it says
     * nothing. A new comment can take the `w14:paraId` of a deleted one.
     */
    commentDate: p.text("comment_date"),
    /** The person named. */
    userId: p
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Who wrote the comment; null once their account is deleted. */
    authorId: p.text("author_id").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    ...entityFeatureGateChecks(table),
    p
      .foreignKey({
        name: "document_comment_mentions_entity_fk",
        columns: [table.entityId, table.workspaceId],
        foreignColumns: [entities.id, entities.workspaceId],
      })
      .onDelete("cascade"),
    p
      .foreignKey({
        name: "document_comment_mentions_property_fk",
        columns: [table.propertyId, table.workspaceId],
        foreignColumns: [properties.id, properties.workspaceId],
      })
      .onDelete("cascade"),
    // One comment tells one person once, whatever is saved or tried again.
    p
      .unique("document_comment_mentions_person_key")
      .on(
        table.entityId,
        table.propertyId,
        table.commentParaId,
        table.commentDate,
        table.userId,
      )
      .nullsNotDistinct(),
    p.index("document_comment_mentions_workspace_idx").on(table.workspaceId),
    p.index("document_comment_mentions_property_idx").on(table.propertyId),
    p.index("document_comment_mentions_user_idx").on(table.userId),
    p.index("document_comment_mentions_author_idx").on(table.authorId),
    ...wsPolicies({
      columns: table,
      references: new Map([
        [table.entityId, { target: "entities", kind: "owned-content" }],
      ]),
    }),
  ],
);
