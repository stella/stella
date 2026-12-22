import { BILLING_STATUS } from "@/api/db/schema";
import removeEntries from "@/api/handlers/invoices/entries/remove";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  removeEntries,
  "bulk detachment skips work on another invoice and clears only the selected draft's total",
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
        const invoiceId = target.invoice.id;
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof removeEntries.handler>[0]>(
            {
              ...context("DELETE", role, {
                invoiceId,
                child: { path: "/entries", route: "/entries" },
              }),
              params: { workspaceId, invoiceId },
              body: {
                timeEntryIds: [target.time.id, sibling.time.id],
                expenseIds: [target.expense.id, sibling.expense.id],
              },
            },
          );
        const released = { status: BILLING_STATUS.APPROVED, invoiceId: null };
        await verify({
          read,
          before,
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: { success: true },
          after: {
            invoices: new Set([
              sibling.invoice,
              { ...target.invoice, netAmount: cents(0), totalAmount: cents(0) },
            ]),
            lines: new Set(sibling.lines),
            time: new Set([sibling.time, { ...target.time, ...released }]),
            expenses: new Set([
              sibling.expense,
              { ...target.expense, ...released },
            ]),
            // Recalculation and detachment each record an invoice update.
            events: new Set(
              [invoiceId, invoiceId, target.time.id, target.expense.id].map(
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
