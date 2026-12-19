import { BILLING_STATUS } from "@/api/db/schema";
import deleteInvoice from "@/api/handlers/invoices/delete";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteInvoice,
  "deleting a draft releases its time and costs without detaching another invoice's work",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({ context, workspaceId, userId, read, target, sibling }) => {
        const invoiceId = target.invoice.id;
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<Parameters<typeof deleteInvoice.handler>[0]>(
            {
              ...context("DELETE", role, { invoiceId }),
              params: { workspaceId, invoiceId },
              body: {},
            },
          );
        const released = { status: BILLING_STATUS.APPROVED, invoiceId: null };
        await verify({
          read,
          before: {
            invoices: new Set([target.invoice, sibling.invoice]),
            lines: new Set([...target.lines, ...sibling.lines]),
            time: new Set([target.time, sibling.time]),
            expenses: new Set([target.expense, sibling.expense]),
            events: new Set(),
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: {
            deleted: true,
            removal: "deletable-draft",
            numberRelease: null,
          },
          after: {
            invoices: new Set([sibling.invoice]),
            lines: new Set(sibling.lines),
            time: new Set([sibling.time, { ...target.time, ...released }]),
            expenses: new Set([
              sibling.expense,
              { ...target.expense, ...released },
            ]),
            events: new Set([
              { action: AUDIT_ACTION.DELETE, resourceId: invoiceId, userId },
              {
                action: AUDIT_ACTION.UPDATE,
                resourceId: target.time.id,
                userId,
              },
              {
                action: AUDIT_ACTION.UPDATE,
                resourceId: target.expense.id,
                userId,
              },
            ]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
