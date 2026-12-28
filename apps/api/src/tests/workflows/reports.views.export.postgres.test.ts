import { spyOn } from "bun:test";
import { eq } from "drizzle-orm";

import {
  entities,
  reportExports as exportsTable,
  templates,
  workspaceViews,
} from "@/api/db/schema";
import exportReport from "@/api/handlers/reports/views/export";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import * as queue from "@/api/lib/report-export-enqueue";
import { committedEnqueue } from "@/api/tests/helpers/committed-enqueue";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withMatterWrite } from "@/api/tests/helpers/matter-write-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  exportReport,
  "a table export queues the selected layout and a PDF without narrative after refusing a missing template",
  async (verify, databaseUrl) => {
    await withMatterWrite(
      databaseUrl,
      async ({
        context,
        target,
        scopedDb,
        userId,
        organizationId,
        workspaceId,
        audits,
      }) => {
        const viewId = createSafeId<"workspaceView">();
        const templateId = createSafeId<"template">();
        const missing = createSafeId<"template">();
        const layout = {
          type: "table",
          version: 1,
          filters: [
            {
              type: "compare",
              left: { type: "builtin", field: "status" },
              op: "eq",
              right: { type: "literal", value: "open" },
            },
          ],
          sorts: [{ propertyId: "_created-at", desc: true }],
          hiddenProperties: [],
          calculations: [],
          columnOrder: [],
          columnPinning: [],
        } satisfies typeof workspaceViews.$inferInsert.layout;
        await scopedDb(async (tx) => {
          await tx
            .update(entities)
            .set({ status: "open" })
            .where(eq(entities.id, target.id));
          await tx.insert(workspaceViews).values({
            id: viewId,
            workspaceId,
            name: "Lease review",
            layout,
            position: 0,
          });
          await tx.insert(templates).values({
            id: templateId,
            organizationId,
            createdBy: userId,
            name: "Lease review",
            kind: "report",
            fileName: "Review.docx",
            sizeBytes: 1221,
            s3Key: `${organizationId}/templates/${templateId}.docx`,
          });
        });
        const options = {
          mode: "download",
          format: "pdf",
          aiNarrative: false,
        } as const;
        const input = (id: typeof templateId) =>
          createTestHandlerContext<Parameters<typeof exportReport.handler>[0]>({
            ...context(),
            body: {
              viewId,
              templateRef: { type: "stored", templateId: id },
              ...options,
            },
          });
        const enqueue = spyOn(queue, "enqueueReportExport").mockImplementation(
          committedEnqueue(
            "enqueueReportExport",
            async () => await Promise.resolve(),
          ),
        );
        try {
          await verify({
            read: async () => ({
              rows: await scopedDb(
                async (tx) =>
                  await tx
                    .select({
                      id: exportsTable.id,
                      viewId: exportsTable.viewId,
                      layout: exportsTable.layout,
                      templateRef: exportsTable.templateRef,
                      requestedBy: exportsTable.requestedBy,
                      mode: exportsTable.mode,
                      format: exportsTable.format,
                      aiNarrative: exportsTable.aiNarrative,
                      status: exportsTable.status,
                    })
                    .from(exportsTable)
                    .where(eq(exportsTable.workspaceId, workspaceId)),
              ),
              events: await audits(AUDIT_RESOURCE_TYPE.REPORT_EXPORT),
              jobs: enqueue.mock.calls.map(([job]) => job),
            }),
            before: { rows: [], events: [], jobs: [] },
            refused: input(missing),
            refusal: {
              code: 400,
              response: {
                code: "template_not_found",
                message: "Report template not found.",
              },
            },
            retry: input(templateId),
            seededIds: [viewId, templateId, missing],
            createdResponse: {
              idKey: "exportId",
              expected: (exportId) => ({ exportId }),
            },
            created: (exportId) => ({
              rows: [
                {
                  id: exportId,
                  viewId,
                  layout,
                  templateRef: { type: "stored", templateId },
                  requestedBy: userId,
                  ...options,
                  status: "queued",
                },
              ],
              events: [{ id: exportId, action: AUDIT_ACTION.EXECUTE, userId }],
              jobs: [
                {
                  exportId,
                  organizationId,
                  workspaceId,
                  userId,
                  format: "pdf",
                  aiNarrative: false,
                },
              ],
            }),
          });
        } finally {
          enqueue.mockRestore();
        }
      },
      "/v1/workspaces/:workspaceId/reports/export",
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
