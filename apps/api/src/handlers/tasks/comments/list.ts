import { Result } from "better-result";
import { and, asc, eq, gt, inArray } from "drizzle-orm";
import * as v from "valibot";

import { commentMentions, comments, entities } from "@/api/db/schema";
import { readActivityActorIdentities } from "@/api/handlers/workspaces/read-overview-activity-actors.query";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

const listTaskComments = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "List a task's comments, oldest first, each with its author, whether " +
      "it is the user's own, and the people it names with the range of each " +
      "@name in the body. Pass nextCursor back as cursor for the next page.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    access: "read",
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "workspace_schema",
      consumesServices: false,
    },
    params: workspaceParams({ taskId: resourceIdSchema("entity") }),
    query: v.strictObject({ cursor: v.optional(resourceIdSchema("comment")) }),
  },
  async function* ({ params: { taskId }, query, safeDb, user, workspaceId }) {
    const loaded = yield* Result.await(
      safeDb(async (tx) => {
        const tasks = await tx
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              eq(entities.id, taskId),
              eq(entities.workspaceId, workspaceId),
              eq(entities.kind, "task"),
            ),
          )
          .limit(1);
        if (tasks.length === 0) {
          return null;
        }
        const page = await readCursorPage(
          (limit) =>
            tx
              .select({
                id: comments.id,
                authorId: comments.authorId,
                body: comments.body,
                createdAt: comments.createdAt,
                editedAt: comments.editedAt,
              })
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
                .select({
                  commentId: commentMentions.commentId,
                  end: commentMentions.end,
                  start: commentMentions.start,
                  userId: commentMentions.userId,
                })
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
        const authors = await readActivityActorIdentities(tx, [
          ...new Set(
            page.items.flatMap(({ authorId }) =>
              authorId === null ? [] : [authorId],
            ),
          ),
        ]);
        return { authors, mentions, page };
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
    const mentionsByComment = Map.groupBy(
      loaded.mentions,
      ({ commentId }) => commentId,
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
          mentions: (mentionsByComment.get(comment.id) ?? []).map(
            ({ commentId: _commentId, ...mention }) => mention,
          ),
          mine: comment.authorId === user.id,
        };
      }),
      nextCursor: loaded.page.nextCursor,
    });
  },
);

export default listTaskComments;
