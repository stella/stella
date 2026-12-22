import removeAnnotation from "@/api/handlers/library/editions/annotations/delete";
import { AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withReaderAnnotations } from "@/api/tests/helpers/annotation-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeAnnotation,
  "removing a historical highlight records its revision and section and keeps the current highlight",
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
        first,
        last,
        separate,
        editionId,
      }) => {
        const input = (annotationId: SafeId<"legalReaderAnnotation">) =>
          createTestHandlerContext<
            Parameters<typeof removeAnnotation.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/library/editions/${editionId}/annotations/${annotationId}`,
                { method: "DELETE" },
              ),
            ),
            route: "/v1/library/editions/:editionId/annotations/:annotationId",
            params: { editionId, annotationId },
          });
        await verify({
          read,
          before,
          refused: input(first.id),
          refusal: { code: 404, response: { message: "Annotation not found" } },
          retry: input(historical.id),
          success: { ok: true },
          after: {
            marks: new Set([current, first, last, separate]),
            events: [
              {
                ...event,
                resourceType: AUDIT_RESOURCE_TYPE.LIBRARY_EDITION,
                resourceId: editionId,
                metadata: {
                  ...event.metadata,
                  annotationId: historical.id,
                  libraryRevisionId: historical.libraryRevisionId,
                  librarySectionId: historical.librarySectionId,
                },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
