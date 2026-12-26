import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { chatMessages, comments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

/**
 * Where each comment stands in the chat now: on its message (`messageId`), or,
 * once a retry or an edit has removed that message, after the last one kept
 * before it (`afterMessageId`; null where none is left). Whatever replaces
 * history is written later than the comments on what it replaced, so the last
 * message at least as old as the comment is the last one kept.
 */
export const withThreadCommentPlaces = async <
  TComment extends { id: SafeId<"comment"> },
>(
  tx: Pick<Transaction, "select">,
  items: readonly TComment[],
) => {
  if (items.length === 0) {
    return [];
  }
  const on = alias(chatMessages, "on_message");
  const kept = tx
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(
      and(
        isNull(on.id),
        eq(chatMessages.threadId, comments.threadId),
        // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- column-to-column comparison evaluated in Postgres; no JS Date is bound
        sql`${chatMessages.createdAt} <= ${comments.createdAt}`,
      ),
    )
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
    .limit(1)
    .as("kept");
  const places = await tx
    .select({ afterMessageId: kept.id, id: comments.id, messageId: on.id })
    .from(comments)
    .leftJoin(
      on,
      and(eq(on.id, comments.messageId), eq(on.threadId, comments.threadId)),
    )
    .leftJoinLateral(kept, sql`true`)
    .where(
      inArray(
        comments.id,
        items.map(({ id }) => id),
      ),
    )
    .limit(items.length);
  const placeById = new Map(places.map(({ id, ...place }) => [id, place]));
  // One deleted since its page was read has no place, and leaves the page.
  return items.flatMap((item) => {
    const place = placeById.get(item.id);
    return place === undefined ? [] : [{ ...item, ...place }];
  });
};
