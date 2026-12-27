import deleteComment from "@/api/handlers/tasks/comments/delete";
import type { SafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { storedTaskComments } from "@/api/tests/helpers/task-comment-postgres";
import { withTaskWorkflow } from "@/api/tests/helpers/task-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteComment,
  "deleting a comment removes it with whom it names, and leaves the one beside it",
  async (verify, databaseUrl) => {
    await withTaskWorkflow(databaseUrl, async (task) => {
      const { changed, other, own, place, read } =
        await storedTaskComments(task);
      const input = (commentId: SafeId<"comment">) =>
        createTestHandlerContext<Parameters<typeof deleteComment.handler>[0]>({
          ...place("DELETE", commentId),
        });
      const before = {
        ...task.before,
        comments: new Set([own.comment, other.comment]),
        mentions: new Set([own.mention, other.mention]),
      };
      await verify({
        read: async () => ({ ...(await task.read()), ...(await read()) }),
        before,
        refused: input(other.comment.id),
        refusal: {
          code: 404,
          response: { code: "comment_not_found", message: "Comment not found" },
        },
        retry: input(own.comment.id),
        success: { id: own.comment.id },
        after: {
          ...before,
          comments: new Set([other.comment]),
          mentions: new Set([other.mention]),
          events: [changed],
        },
      });
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
