import { and, eq } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import { reportExports } from "@/api/db/schema";
import { DD_REPORT_KEY } from "@/api/handlers/reports/builtin-templates";
import readReportExport from "@/api/handlers/reports/exports/get";
import { createSafeId } from "@/api/lib/branded-types";
import { withEntityWorkflow } from "@/api/tests/helpers/entity-workflow";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  readReportExport,
  "a report keeps its download key until storage confirms the file is gone",
  async (verify, databaseUrl) => {
    await withEntityWorkflow(
      databaseUrl,
      async ({ scopedDb, context, organizationId, workspaceId, userId }) => {
        const exportId = createSafeId<"reportExport">();
        const key = `exports/${organizationId}/${workspaceId}/${exportId}.docx`;
        await scopedDb(async (tx) => {
          await tx.insert(reportExports).values({
            id: exportId,
            workspaceId,
            requestedBy: userId,
            templateRef: { type: "builtin", key: DD_REPORT_KEY },
            layout: {
              type: "table",
              version: 1,
              filters: [],
              sorts: [],
              hiddenProperties: [],
              calculations: [],
              columnOrder: [],
              columnPinning: [],
            },
            mode: "download",
            format: "docx",
            aiNarrative: false,
            status: "completed",
            resultS3Key: key,
          });
        });
        const poll = () =>
          createTestHandlerContext<
            Parameters<typeof readReportExport.handler>[0]
          >({
            ...context(
              new Request(
                `https://example.test/v1/workspaces/${workspaceId}/reports/${exportId}`,
              ),
              "/v1/workspaces/:workspaceId/reports/:exportId",
            ),
            params: { workspaceId, exportId },
          });
        const store = startFakeS3();
        try {
          const fault = store.failNext({
            method: "HEAD",
            key,
            status: 403,
            code: "AccessDenied",
          });
          await verify({
            read: async () =>
              await scopedDb((tx) =>
                tx
                  .select({
                    id: reportExports.id,
                    status: reportExports.status,
                    resultS3Key: reportExports.resultS3Key,
                  })
                  .from(reportExports)
                  .where(
                    and(
                      eq(reportExports.id, exportId),
                      eq(reportExports.workspaceId, workspaceId),
                      eq(reportExports.requestedBy, userId),
                    ),
                  ),
              ),
            before: [{ id: exportId, status: "completed", resultS3Key: key }],
            refused: poll(),
            refusal: {
              fault,
              code: 503,
              response: {
                code: "upstream_unavailable",
                message: "Failed to verify the report export.",
              },
            },
            retry: poll,
            replay: "same-success",
            success: {
              status: "completed",
              error: null,
              errorCode: null,
              resultEntityId: null,
              resultFieldId: null,
              download: null,
              downloadUrl: null,
            },
            after: [{ id: exportId, status: "completed", resultS3Key: null }],
          });
          deepStrictEqual(
            store.requests.map(({ method, key: requestedKey }) => ({
              method,
              key: requestedKey,
            })),
            [
              { method: "HEAD", key },
              { method: "HEAD", key },
            ],
          );
        } finally {
          store.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
