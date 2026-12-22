import deleteComment from "@/api/handlers/lists/verifications/claim-comments/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withClaimComments } from "@/api/tests/helpers/claim-comment-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteComment,
  "deleting one private claim comment preserves a second note and a colleague’s shared comment",
  async (verify, databaseUrl) => {
    await withClaimComments(
      databaseUrl,
      async ({ read, context, before, event, target, neighbor, shared }) => {
        const input = (annotationId: typeof target.id) =>
          createTestHandlerContext<Parameters<typeof deleteComment.handler>[0]>(
            {
              ...context("DELETE", annotationId),
            },
          );

        await verify({
          read,
          before,
          refused: input(shared.id),
          refusal: { code: 404, response: { message: "Annotation not found" } },
          retry: input(target.id),
          success: { ok: true },
          after: {
            ...before,
            author: new Set([neighbor, shared]),
            events: [{ ...event, action: AUDIT_ACTION.DELETE }],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
