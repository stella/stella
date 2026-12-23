import { eq } from "drizzle-orm";
import * as v from "valibot";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { INVOICE_STATUS, invoices } from "@/api/db/schema";
import exportPdf from "@/api/handlers/invoices/pdf/export";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { inspectPdfPages } from "@/api/tests/helpers/pdf-pages";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  exportPdf,
  "exporting an issued invoice stores one audited PDF and leaves both invoices intact",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({
        context,
        organizationId,
        workspaceId,
        userId,
        scopedRead,
        read,
        before,
        target,
        sibling,
      }) => {
        const invoiceId = target.invoice.id;
        const finalized = {
          ...target.invoice,
          status: INVOICE_STATUS.FINALIZED,
        };
        await scopedRead(async (tx) => {
          await tx
            .update(invoices)
            .set({
              status: finalized.status,
              finalizedAt: target.seededAt,
              invoiceNumber: "INV-421",
            })
            .where(eq(invoices.id, invoiceId));
        });
        const request = (id: typeof invoiceId) =>
          createTestHandlerContext<Parameters<typeof exportPdf.handler>[0]>({
            ...context("POST", "owner", {
              invoiceId: id,
              child: { path: "/pdf", route: "/pdf" },
            }),
            params: v.parse(exportPdf.config.params, {
              workspaceId,
              invoiceId: id,
            }),
            query: v.parse(exportPdf.config.query, {}),
          });
        const state = {
          ...before,
          invoices: new Set([finalized, sibling.invoice]),
        };
        const store = startFakeS3();
        try {
          await verify({
            read: async () => ({
              ...(await read()),
              files: store.objects.size,
            }),
            before: { ...state, files: 0 },
            refused: request(createSafeId<"invoice">()),
            refusal: {
              code: 404,
              response: { code: "not_found", message: "Invoice not found" },
            },
            retry: request(invoiceId),
            delivery: {
              readContents: async (bytes) => {
                const text = (await inspectPdfPages(bytes))
                  .map((page) => page.text)
                  .join(" ");
                return {
                  number: /INV-\d+/u.exec(text)?.at(0),
                  labor: text.includes("Review lease"),
                  expense: text.includes("Filing"),
                };
              },
              expectedContents: {
                number: "INV-421",
                labor: true,
                expense: true,
              },
              metadata: {
                userId,
                rights: {
                  permissions: { billing: ["read"], workspace: ["read"] },
                  featureId: "time-billing",
                  scopes: ["stella:billing_write"],
                },
                organizationId,
                fileName: "invoice-INV-421.pdf",
                contentType: PDF_MIME_TYPE,
                source: {
                  type: "stored",
                  workspaceId,
                  requiredWorkspaceIds: [],
                  keyspace: "exports",
                  keyPrefix: `exports/${organizationId}/${workspaceId}/invoices/${invoiceId}/`,
                },
              },
            },
            after: {
              ...state,
              files: 1,
              events: new Set([
                {
                  action: AUDIT_ACTION.DOWNLOAD,
                  resourceId: invoiceId,
                  userId,
                },
              ]),
            },
          });
        } finally {
          store.stop();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
