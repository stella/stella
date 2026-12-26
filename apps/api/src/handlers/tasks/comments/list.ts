import { Result } from "better-result";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import * as v from "valibot";

import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";

import {
  commentMentions,
  comments,
  entities,
  notificationMutes,
} from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { ownTaskMute } from "@/api/lib/notifications/notification-mutes";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { listItem } from "@/api/lib/tasks/work-task";
import { readAuthorIdentities } from "@/api/lib/workspaces/author-identities";

const COMMENT_COLUMNS = {
  id: comments.id,
  authorId: comments.authorId,
  body: comments.body,
  createdAt: comments.createdAt,
  editedAt: comments.editedAt,
};

const UNPROJECTED_COMMENT_COLUMNS = [
  // The request names both.
  "entityId",
  "workspaceId",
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

const listTaskComments = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "List a task's comments, oldest first, each with its author, whether " +
      "it is the user's own, and the people it names with the range of each " +
      "@name in the body, and whether the user silenced the task. Pass nextCursor back as cursor for the next page.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    access: "read",
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "workspace_schema",
      consumesServices: false,
    },
    params: v.strictObject({
      workspaceId: resourceIdSchema("workspace"),
      taskId: resourceIdSchema("entity"),
    }),
    query: v.strictObject({ cursor: v.optional(resourceIdSchema("comment")) }),
  },
  async function* ({ params: { taskId }, query, safeDb, user, workspaceId }) {
    const loaded = yield* Result.await(
      safeDb(async (tx) => {
        const tasks = await tx
          .select({ id: entities.id, muteId: notificationMutes.id })
          .from(entities)
          .leftJoin(notificationMutes, ownTaskMute({ taskId, userId: user.id }))
          .where(
            and(
              eq(entities.id, taskId),
              eq(entities.workspaceId, workspaceId),
              listItem(entities),
            ),
          )
          .limit(1);
        const task = tasks.at(0);
        if (task === undefined) {
          return null;
        }
        const page = await readCursorPage(
          (limit) =>
            tx
              .select(COMMENT_COLUMNS)
              .from(comments)
              .where(
                and(
                  eq(comments.workspaceId, workspaceId),
                  eq(comments.entityId, taskId),
                  query.cursor === undefined
                    ? undefined
                    : gt(comments.id, query.cursor),
                ),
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
                .where(
                  and(
                    eq(commentMentions.workspaceId, workspaceId),
                    inArray(commentMentions.commentId, ids),
                  ),
                )
                .orderBy(
                  asc(commentMentions.commentId),
                  asc(commentMentions.start),
                )
                .limit(ids.length * LIMITS.mentionTargetsMax);
        // The ids come from this task's own comments, so an author keeps their
        // name after leaving the organization.
        const authors = await readAuthorIdentities(tx, [
          ...new Set(
            page.items.flatMap(({ authorId }) =>
              authorId === null ? [] : [authorId],
            ),
          ),
        ]);
        return {
          authors,
          mentions,
          muteState:
            task.muteId === null
              ? NOTIFICATION_MUTE_STATE.unmuted
              : NOTIFICATION_MUTE_STATE.muted,
          page,
        };
      }),
    );
    if (loaded === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "task_not_found",
          message: "Task not found",
        }),
      );
    }
    const authorById = new Map(
      loaded.authors.map((author) => [author.id, author]),
    );
    return Result.ok({
      items: loaded.page.items.map((comment) => {
        const author =
          comment.authorId === null
            ? undefined
            : authorById.get(comment.authorId);
        return {
          ...comment,
          authorImage: author?.image ?? null,
          authorName: author?.name ?? null,
          mentions: loaded.mentions.flatMap(({ commentId, ...mention }) =>
            commentId === comment.id ? [mention] : [],
          ),
          mine: comment.authorId === user.id,
        };
      }),
      // Theirs alone, for the task whatever the page.
      muteState: loaded.muteState,
      nextCursor: loaded.page.nextCursor,
    });
  },
);

export default listTaskComments;
