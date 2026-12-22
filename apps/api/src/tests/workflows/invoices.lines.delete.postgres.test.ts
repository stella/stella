import { panic } from "better-result";

import { BILLING_STATUS } from "@/api/db/schema";
import deleteInvoiceLine from "@/api/handlers/invoices/lines/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteInvoiceLine,
  "only the owning draft can release an expense line and its remaining time still bills in full",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        read,
        before,
        target,
        sibling,
      }) => {
        const lineId =
          target.lines.find((line) => line.expenseId === target.expense.id)
            ?.id ?? panic("Missing seeded expense line");
        const input = (invoiceId: SafeId<"invoice">) =>
          createTestHandlerContext<
            Parameters<typeof deleteInvoiceLine.handler>[0]
          >({
            ...context("DELETE", "owner", {
              invoiceId,
              child: { path: `/lines/${lineId}`, route: "/lines/:lineId" },
            }),
            params: { workspaceId, invoiceId, lineId },
          });
        const remaining = target.time.rateAtEntry;
        const amounts = {
          netAmountMinor: remaining,
          vatAmountMinor: cents(0),
          grossAmountMinor: remaining,
        };
        await verify({
          read,
          before,
          refused: input(sibling.invoice.id),
          refusal: {
            code: 404,
            response: { message: "Invoice line not found" },
          },
          retry: input(target.invoice.id),
          success: {
            id: lineId,
            totals: {
              ...amounts,
              vatBreakdown: [
                { ...amounts, vatRateBps: 0, vatTreatment: "domestic_vat" },
              ],
            },
          },
          after: {
            invoices: new Set([
              sibling.invoice,
              {
                ...target.invoice,
                netAmount: remaining,
                totalAmount: remaining,
              },
            ]),
            lines: new Set(
              [...before.lines].filter((line) => line.id !== lineId),
            ),
            time: before.time,
            expenses: new Set([
              sibling.expense,
              {
                ...target.expense,
                status: BILLING_STATUS.APPROVED,
                invoiceId: null,
              },
            ]),
            // Recalculation and line removal each record an invoice update.
            events: new Set(
              [target.invoice.id, target.invoice.id, target.expense.id].map(
                (resourceId) => ({
                  action: AUDIT_ACTION.UPDATE,
                  resourceId,
                  userId,
                }),
              ),
            ),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
