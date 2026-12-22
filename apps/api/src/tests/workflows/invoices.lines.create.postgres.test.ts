import { and, eq } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";

import { invoiceLines } from "@/api/db/schema";
import createLine from "@/api/handlers/invoices/lines/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createLine,
  "a billed expense cannot be billed twice and a manual charge updates the draft once",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        target,
        sibling,
        before,
        read,
        scopedRead,
      }) => {
        const invoiceId = target.invoice.id;
        const vat = { vatRateBps: 0, vatTreatment: "domestic_vat" };
        const manual = {
          type: INVOICE_LINE_SOURCE.MANUAL,
          description: "Review amendments",
          quantity: "1.50",
          unitPriceMinor: 3000,
        };
        const input = (
          source: v.InferInput<typeof createLine.config.body>["source"],
        ) =>
          createTestHandlerContext<Parameters<typeof createLine.handler>[0]>({
            ...context("POST", "owner", {
              invoiceId,
              child: { path: "/lines", route: "/lines" },
            }),
            params: v.parse(createLine.config.params, {
              workspaceId,
              invoiceId,
            }),
            body: v.parse(createLine.config.body, { source, ...vat }),
          });
        const amounts = {
          netAmountMinor: cents(18_000),
          vatAmountMinor: cents(0),
          grossAmountMinor: cents(18_000),
        };
        const event = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: invoiceId,
          userId,
        };
        await verify({
          read: async () => ({
            ...(await read()),
            manual: await scopedRead(
              async (tx) =>
                await tx
                  .select({
                    id: invoiceLines.id,
                    description: invoiceLines.description,
                    quantity: invoiceLines.quantity,
                    unitPrice: invoiceLines.unitPrice,
                  })
                  .from(invoiceLines)
                  .where(
                    and(
                      eq(invoiceLines.workspaceId, workspaceId),
                      eq(invoiceLines.invoiceId, invoiceId),
                      eq(invoiceLines.source, INVOICE_LINE_SOURCE.MANUAL),
                    ),
                  ),
            ),
          }),
          before: { ...before, manual: [] },
          refused: input({
            type: INVOICE_LINE_SOURCE.EXPENSE,
            expenseId: target.expense.id,
          }),
          refusal: {
            code: 400,
            response: {
              message:
                "The entry must be approved, billable, priced in the invoice currency, and not already on an invoice",
            },
          },
          retry: () => input(manual),
          replay: "stored-response",
          seededIds: [...before.lines].map((line) => line.id),
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              totals: { ...amounts, vatBreakdown: [{ ...amounts, ...vat }] },
            }),
          },
          created: (id) => ({
            ...before,
            invoices: new Set([
              sibling.invoice,
              {
                ...target.invoice,
                netAmount: amounts.netAmountMinor,
                totalAmount: amounts.grossAmountMinor,
              },
            ]),
            lines: new Set([
              ...before.lines,
              {
                id,
                invoiceId,
                source: manual.type,
                timeEntryId: null,
                expenseId: null,
                grossAmount: cents(4500),
              },
            ]),
            manual: [
              {
                id,
                description: manual.description,
                quantity: "1.5000",
                unitPrice: cents(manual.unitPriceMinor),
              },
            ],
            events: new Set([event, { ...event }]),
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
