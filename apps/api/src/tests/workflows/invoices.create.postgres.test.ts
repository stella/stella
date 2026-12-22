import { and, eq, isNotNull } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_STATUS, invoices } from "@/api/db/schema";
import createInvoice from "@/api/handlers/invoices/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createInvoice,
  "a stale reviewed total rolls back the numbered draft before a corrected manual invoice is created once",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({ context, workspaceId, userId, read, before, scopedRead }) => {
        const invoiceNumber = "DRAFT-17";
        const currency = "USD";
        const input = (expectedTotalAmount: number) =>
          createTestHandlerContext<Parameters<typeof createInvoice.handler>[0]>(
            {
              ...context("PUT", "owner"),
              params: { workspaceId },
              body: v.parse(createInvoice.config.body, {
                invoiceNumber,
                invoiceDate: "2026-01-05",
                currency,
                timeEntryIds: [],
                expectedTotalAmount,
              }),
            },
          );
        const totalAmount = cents(0);
        await verify({
          read: async () => ({
            ...(await read()),
            numbered: await scopedRead(
              async (tx) =>
                await tx
                  .select({
                    id: invoices.id,
                    invoiceNumber: invoices.invoiceNumber,
                    invoiceDate: invoices.invoiceDate,
                  })
                  .from(invoices)
                  .where(
                    and(
                      eq(invoices.workspaceId, workspaceId),
                      isNotNull(invoices.invoiceNumber),
                    ),
                  ),
            ),
          }),
          before: { ...before, numbered: [] },
          refused: input(1500),
          refusal: {
            code: 409,
            response: {
              code: "invoice_total_changed",
              message: "The invoice total differs from the reviewed amount",
              hint: "Read invoices.prefill again; the VAT rate for the supply date or the selected items may differ from what was reviewed.",
            },
          },
          retry: () => input(totalAmount),
          replay: "stored-response",
          seededIds: Array.from(before.invoices, ({ id }) => id),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              invoiceNumber,
              totalAmount,
              entryCount: 0,
              expenseCount: 0,
            }),
          },
          created: (id) => ({
            ...before,
            numbered: [{ id, invoiceNumber, invoiceDate: "2026-01-05" }],
            invoices: new Set([
              ...before.invoices,
              {
                id,
                currency,
                status: INVOICE_STATUS.DRAFT,
                netAmount: totalAmount,
                vatAmount: totalAmount,
                totalAmount,
              },
            ]),
            events: new Set([
              { action: AUDIT_ACTION.CREATE, resourceId: id, userId },
              { action: AUDIT_ACTION.UPDATE, resourceId: id, userId },
            ]),
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
