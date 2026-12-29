import { and, asc, gt, inArray } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { commentMentions, comments } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { readAuthorIdentities } from "@/api/lib/workspaces/author-identities";

const COMMENT_COLUMNS = {
  id: comments.id,
  messageId: comments.messageId,
  authorId: comments.authorId,
  body: comments.body,
  createdAt: comments.createdAt,
  editedAt: comments.editedAt,
};

const UNPROJECTED_COMMENT_COLUMNS = [
  // The parent the request names.
  "entityId",
  "workspaceId",
  "threadId",
  // Only the row policies read it.
  "entityFeatureGate",
] as const satisfies readonly (keyof typeof comments.$inferSelect)[];

const MENTION_COLUMNS = {
  commentId: commentMentions.commentId,
  end: commentMentions.end,
  start: commentMentions.start,
  userId: commentMentions.userId,
};

const UNPROJECTED_MENTION_COLUMNS = [
  // A mention is addressed by its comment and range, never by its own id.
  "id",
  // The request names it.
  "workspaceId",
  // Only the row policies read it.
  "entityFeatureGate",
] as const satisfies readonly (keyof typeof commentMentions.$inferSelect)[];

type MissingCommentColumn = UnprojectedColumns<
  typeof comments.$inferSelect,
  typeof COMMENT_COLUMNS,
  (typeof UNPROJECTED_COMMENT_COLUMNS)[number]
>;
type MissingMentionColumn = UnprojectedColumns<
  typeof commentMentions.$inferSelect,
  typeof MENTION_COLUMNS,
  (typeof UNPROJECTED_MENTION_COLUMNS)[number]
>;
type UnexpectedCommentColumn = UnbackedProjectionKeys<
  typeof comments.$inferSelect,
  typeof COMMENT_COLUMNS,
  (typeof UNPROJECTED_COMMENT_COLUMNS)[number]
>;
type UnexpectedMentionColumn = UnbackedProjectionKeys<
  typeof commentMentions.$inferSelect,
  typeof MENTION_COLUMNS,
  (typeof UNPROJECTED_MENTION_COLUMNS)[number]
>;

true satisfies MissingCommentColumn extends never ? true : never;
true satisfies MissingMentionColumn extends never ? true : never;
true satisfies UnexpectedCommentColumn extends never ? true : never;
true satisfies UnexpectedMentionColumn extends never ? true : never;

type ReadCommentPageOptions = {
  /** The task or chat thread whose comments these are. */
  of: SQL;
  cursor: SafeId<"comment"> | undefined;
  viewerId: SafeId<"user">;
};

/**
 * One page of comments, oldest first, each with its author, whether it is the
 * viewer's own, and the people it names with the range of each `@name`.
 */
export const readCommentPage = async (
  tx: Transaction,
  { cursor, of, viewerId }: ReadCommentPageOptions,
) => {
  const page = await readCursorPage(
    (limit) =>
      tx
        .select(COMMENT_COLUMNS)
        .from(comments)
        .where(
          and(of, cursor === undefined ? undefined : gt(comments.id, cursor)),
        )
        .orderBy(asc(comments.id))
        .limit(limit),
    { limit: LIMITS.taskCommentsPageSize, cursorForItem: ({ id }) => id },
  );
  const ids = page.items.map(({ id }) => id);
  const mentions =
    ids.length === 0
      ? []
      : await tx
          .select(MENTION_COLUMNS)
          .from(commentMentions)
          .where(inArray(commentMentions.commentId, ids))
          .orderBy(asc(commentMentions.commentId), asc(commentMentions.start))
          .limit(ids.length * LIMITS.mentionTargetsMax);
  // The row policy of `user` (`auth_user_select`) decides which authors have
  // a name here; an author it hides stays on the comment without one.
  const authors = await readAuthorIdentities(tx, [
    ...new Set(
      page.items.flatMap(({ authorId }) =>
        authorId === null ? [] : [authorId],
      ),
    ),
  ]);
  const authorById = new Map(authors.map((author) => [author.id, author]));
  return {
    items: page.items.map((comment) => {
      const author =
        comment.authorId === null
          ? undefined
          : authorById.get(comment.authorId);
      return {
        ...comment,
        authorImage: author?.image ?? null,
        authorName: author?.name ?? null,
        mentions: mentions.flatMap(({ commentId, ...mention }) =>
          commentId === comment.id ? [mention] : [],
        ),
        mine: comment.authorId === viewerId,
      };
    }),
    nextCursor: page.nextCursor,
  };
};
