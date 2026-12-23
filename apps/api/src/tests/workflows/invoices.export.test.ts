import exportInvoices from "@/api/handlers/invoices/export";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { invoiceExportFixture } from "@/api/tests/helpers/invoice-export-fixture";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testWriteWorkflow(
  exportInvoices,
  "a corrected selection exports only the requested matter invoice",
  async (verify) => {
    const {
      seed,
      cleanup,
      store,
      organizationId,
      workspaceId,
      userId,
      target,
      hidden,
    } = await invoiceExportFixture();
    try {
      const { context, events } = await seed();

      const request = (invoiceIds: (typeof target)[]) =>
        createTestHandlerContext<Parameters<typeof exportInvoices.handler>[0]>({
          ...context,
          workspaceId,
          params: { workspaceId },
          query: {},
          getAccessibleWorkspaces: async () => [
            { id: workspaceId, status: "active" },
          ],
          getWorkspaceAccess: async (id) =>
            id === workspaceId ? { id, status: "active" } : null,
          pinServerValidatedWorkspaceId: (id) => id === workspaceId,
          route: "/v1/invoices/:workspaceId/export",
          request: new Request("https://example.test/invoices/export", {
            method: "POST",
          }),
          body: { format: "pohoda", invoiceIds },
        });
      await verify({
        read: async () => ({
          actions: events.map((event) => event.action),
          files: store.objects.size,
        }),
        before: { actions: [], files: 0 },
        refused: request([target, hidden]),
        refusal: {
          code: 409,
          response: {
            code: "invoice_export_not_issued",
            message: "Only issued invoices in this matter can be exported",
            hint: "Drafts and void invoices have no export; finalize the draft first.",
          },
        },
        retry: request([target]),
        delivery: {
          metadata: {
            userId,
            rights: {
              permissions: { billing: ["read"], workspace: ["read"] },
              featureId: "time-billing",
              scopes: ["stella:billing_write"],
            },
            organizationId,
            fileName: "invoice-RE-2026-01-pohoda.xml",
            contentType: "application/xml",
            source: {
              type: "stored",
              workspaceId,
              requiredWorkspaceIds: [],
              keyspace: "exports",
              keyPrefix: `exports/${organizationId}/${workspaceId}/invoices/`,
            },
          },
          readContents: async (bytes) => [
            ...new Set(new TextDecoder().decode(bytes).match(/RE-2026-\d+/gu)),
          ],
          expectedContents: ["RE-2026-01"],
        },
        after: { actions: [AUDIT_ACTION.DOWNLOAD], files: 1 },
      });
    } finally {
      await cleanup();
    }
  },
);
