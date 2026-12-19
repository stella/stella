import removeAnnotation from "@/api/handlers/legal-reader/annotations/delete";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withReaderAnnotations } from "@/api/tests/helpers/annotation-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeAnnotation,
  "removing a decision comment from its second span removes the whole passage and keeps edition marks",
  async (verify, databaseUrl) => {
    await withReaderAnnotations(
      databaseUrl,
      async ({
        context,
        read,
        before,
        event,
        historical,
        current,
        last,
        separate,
      }) => {
        const input = (annotationId: SafeId<"legalReaderAnnotation">) =>
          createTestHandlerContext<
            Parameters<typeof removeAnnotation.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/reader/annotations/${annotationId}`,
                { method: "DELETE" },
              ),
            ),
            route: "/v1/reader/annotations/:annotationId",
            params: { annotationId },
          });
        await verify({
          read,
          before,
          refused: input(historical.id),
          refusal: { code: 404, response: { message: "Annotation not found" } },
          retry: input(last.id),
          success: { ok: true },
          after: {
            marks: new Set([historical, current, separate]),
            events: [
              {
                ...event,
                resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_DECISION_ANNOTATION,
                resourceId: last.id,
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
