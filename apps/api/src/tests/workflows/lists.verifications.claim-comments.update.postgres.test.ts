import updateComment from "@/api/handlers/lists/verifications/claim-comments/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { withClaimComments } from "@/api/tests/helpers/claim-comment-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateComment,
  "sharing a private claim comment makes only that note visible to a colleague",
  async (verify, databaseUrl) => {
    await withClaimComments(
      databaseUrl,
      async ({ read, context, before, event, target, neighbor, shared }) => {
        const input = (annotationId: typeof target.id) =>
          createTestHandlerContext<Parameters<typeof updateComment.handler>[0]>(
            {
              ...context("PATCH", annotationId),
              body: { change: "visibility", visibility: "shared" },
            },
          );
        const published = { ...target, visibility: "shared" as const };
        await verify({
          read,
          before,
          refused: input(shared.id),
          refusal: { code: 404, response: { message: "Annotation not found" } },
          retry: input(target.id),
          success: { ok: true },
          after: {
            ...before,
            author: new Set([published, neighbor, shared]),
            colleague: new Set([published, shared]),
            events: [
              {
                ...event,
                action: AUDIT_ACTION.UPDATE,
                metadata: { ...event.metadata, change: "visibility" },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
