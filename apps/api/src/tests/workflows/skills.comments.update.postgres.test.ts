import updateSkillComment from "@/api/handlers/skills/comments/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withSkillCommentWorkflow } from "@/api/tests/helpers/skill-comment-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSkillComment,
  "a reviewer can resolve an existing comment but cannot resolve one deleted concurrently",
  async (verify, databaseUrl) => {
    await withSkillCommentWorkflow(
      databaseUrl,
      async ({
        read,
        before,
        context,
        commentId,
        memberId,
        authorId,
        peerId,
        raceDeletion,
        grantEditing,
      }) => {
        const resolve = (input: ReturnType<typeof context>) =>
          createTestHandlerContext<
            Parameters<typeof updateSkillComment.handler>[0]
          >({ ...input, body: { resolved: true } });
        await grantEditing();
        await verify({
          read,
          before,
          refused: resolve(
            context(memberId, createSafeId<"agentSkillComment">()),
          ),
          refusal: { code: 404, response: { message: "Comment not found" } },
          retry: resolve(context(memberId)),
          success: { id: commentId },
          after: {
            comments: {
              [commentId]: {
                author: authorId,
                resolved: true,
                resolvedBy: memberId,
              },
              [peerId]: { author: memberId, resolved: false, resolvedBy: null },
            },
            events: [
              {
                userId: memberId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: commentId,
              },
            ],
          },
        });
        await raceDeletion(
          async (input) => await updateSkillComment.handler(resolve(input)),
        );
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
