import deleteSkillComment from "@/api/handlers/skills/comments/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillCommentWorkflow } from "@/api/tests/helpers/skill-comment-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteSkillComment,
  "a reader cannot remove a peer's comment and a concurrent author deletion wins once",
  async (verify, databaseUrl) => {
    await withSkillCommentWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        commentId,
        memberId,
        ownerId,
        peerId,
        grantEditing,
        raceDeletion,
      }) => {
        const remove = (input: ReturnType<typeof context>) =>
          createTestHandlerContext<
            Parameters<typeof deleteSkillComment.handler>[0]
          >(input);
        await verify({
          read,
          before,
          refused: remove(context(memberId)),
          refusal: { code: 404, response: { message: "Comment not found" } },
          retry: remove(context(ownerId)),
          success: { ok: true },
          after: {
            comments: {
              [peerId]: { author: memberId, resolved: false, resolvedBy: null },
            },
            events: [
              {
                userId: ownerId,
                action: AUDIT_ACTION.DELETE,
                resourceId: commentId,
              },
            ],
          },
        });
        await grantEditing();
        await raceDeletion(
          async (input) => await deleteSkillComment.handler(remove(input)),
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
