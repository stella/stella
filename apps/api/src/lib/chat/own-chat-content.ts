import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { CHAT_MESSAGE_REWRITE_KIND } from "@stll/api-contract/chat-thread-shares";

import {
  CHAT_MESSAGE_REWRITE_FATE,
  chatMessageRewrites,
  chatMessages,
  chatThreads,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * Whether a message or file of a chat came with it when the chat was made as
 * a copy of another one. A copied message keeps its time and a copied file
 * takes the new chat's, so neither is younger than the chat; whatever is
 * written there afterwards is. The query joins `chatThreads`.
 */
export const cameWithChatCopy = (createdAt: AnyPgColumn) =>
  // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- column-to-column comparison evaluated in Postgres; no JS Date is bound
  sql<boolean>`(${chatThreads.forkedFromMessageId} IS NOT NULL AND ${createdAt} <= ${chatThreads.createdAt})`;

/**
 * Who wrote a message once `editorId` has edited its text, for the update that
 * stores the edit. A message recorded as copied names the editor, for the
 * author it names wrote other words. Any other keeps its columns: a message
 * written in its chat keeps its writer, and one that came with a copy without
 * a record is told by time.
 */
export const authorAfterEdit = (editorId: SafeId<"user">) => {
  const recordedAsCopied = sql`${chatMessages.origin} <> 'written'`;
  return {
    origin: sql<
      (typeof chatMessages.$inferSelect)["origin"]
    >`CASE WHEN ${recordedAsCopied} THEN 'copied' ELSE ${chatMessages.origin} END`,
    authorUserId: sql<
      string | null
    >`CASE WHEN ${recordedAsCopied} THEN ${editorId}::text ELSE ${chatMessages.authorUserId} END`,
  };
};

/**
 * Whether the text a message shows was last edited by anyone but `userId`. An
 * editor whose account is gone is someone else. The outer columns name their
 * table: a select from one table alone would print them bare, and `id` would
 * be the edit's own.
 */
export const lastEditedByAnother = (userId: SafeId<"user">) =>
  sql<boolean>`COALESCE((
    SELECT r.editor_user_id IS DISTINCT FROM ${userId}
    FROM ${chatMessageRewrites} r
    WHERE r.thread_id = ${chatMessages}.${sql.identifier(chatMessages.threadId.name)}
      AND r.message_id = ${chatMessages}.${sql.identifier(chatMessages.id.name)}
      AND r.fate = ${CHAT_MESSAGE_REWRITE_FATE.replaced}
      AND r.kind = ${CHAT_MESSAGE_REWRITE_KIND.edit}
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT 1
  ), false)`;
