import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { chatMessages, comments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";

type PlacedComment = {
  id: SafeId<"comment">;
  messageId: SafeId<"chatMessage"> | null;
};

/**
 * Each comment with the message its conversation was cut after, for those
 * whose own message a retry or an edit has removed; null for every other, and
 * where nothing before the cut is left. Whatever replaces history is written
 * later than the comments on what it replaced, so the last message at least as
 * old as the comment is the last one kept.
 */
export const withThreadCommentPlaces = async <TComment extends PlacedComment>(
  tx: Pick<Transaction, "select">,
  items: readonly TComment[],
) => {
  const ids = items.flatMap(({ id, messageId }) =>
    messageId === null ? [id] : [],
  );
  const kept = tx
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.threadId, comments.threadId),
        // oxlint-disable-next-line no-truncated-timestamp-comparison/no-truncated-timestamp-comparison -- column-to-column comparison evaluated in Postgres; no JS Date is bound
        sql`${chatMessages.createdAt} <= ${comments.createdAt}`,
      ),
    )
    .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
    .limit(1)
    .as("kept");
  const places =
    ids.length === 0
      ? []
      : await tx
          .select({ afterMessageId: kept.id, id: comments.id })
          .from(comments)
          .innerJoinLateral(kept, sql`true`)
          .where(inArray(comments.id, ids))
          .limit(ids.length);
  const afterById = new Map(
    places.map(({ afterMessageId, id }) => [id, afterMessageId]),
  );
  return items.map((item) => ({
    ...item,
    afterMessageId: afterById.get(item.id) ?? null,
  }));
};
