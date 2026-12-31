import { panic } from "better-result";
import { eq } from "drizzle-orm";

import { legalReaderAnnotations } from "@/api/db/schema";
import changeAnnotation from "@/api/handlers/legal-reader/annotations/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { withReaderAnnotations } from "@/api/tests/helpers/annotation-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  changeAnnotation,
  "sharing a decision comment from its second span shares the whole passage, keeps the comment beside it private and leaves edition marks",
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
      }) => {
        const { scopedDb } = context(new Request("https://example.test/"));
        const opened = await scopedDb(
          async (tx) =>
            await tx
              .select({ updatedAt: legalReaderAnnotations.updatedAt })
              .from(legalReaderAnnotations)
              .where(eq(legalReaderAnnotations.id, last.id)),
        );
        const expectedUpdatedAt =
          opened.at(0)?.updatedAt.toISOString() ?? panic("Missing comment");
        const input = (annotationId: SafeId<"legalReaderAnnotation">) =>
          createTestHandlerContext<
            Parameters<typeof changeAnnotation.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/reader/annotations/${annotationId}`,
                { method: "PATCH" },
              ),
            ),
            route: "/v1/reader/annotations/:annotationId",
            params: { annotationId },
            body: {
              change: "visibility",
              visibility: "shared",
              expectedUpdatedAt,
            },
          });
        await verify({
          read,
          before,
          refused: input(historical.id),
          refusal: { code: 404, response: { message: "Annotation not found" } },
          retry: input(last.id),
          success: { ok: true },
          after: {
            marks: new Set([
              historical,
              current,
              { ...first, visibility: "shared" },
              { ...last, visibility: "shared" },
              separate,
            ]),
            events: [
              {
                ...event,
                action: AUDIT_ACTION.UPDATE,
                resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_DECISION_ANNOTATION,
                resourceId: last.id,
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
