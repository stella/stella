import { Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { comments, entities } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { readCommentPage } from "@/api/lib/entities/comments/read";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { listItem } from "@/api/lib/tasks/work-task";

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
          .select({ id: entities.id })
          .from(entities)
          .where(
            and(
              eq(entities.id, taskId),
              eq(entities.workspaceId, workspaceId),
              listItem(entities),
            ),
          )
          .limit(1);
        if (tasks.length === 0) {
          return null;
        }
        const { items, nextCursor } = await readCommentPage(tx, {
          of: sql`${comments.workspaceId} = ${workspaceId} AND ${comments.entityId} = ${taskId}`,
          cursor: query.cursor,
          viewerId: user.id,
        });
        // A task's comments sit on no message.
        return {
          items: items.map(({ messageId: _none, ...comment }) => comment),
          nextCursor,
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
    return Result.ok(loaded);
  },
);

export default listTaskComments;
