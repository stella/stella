import { eq } from "drizzle-orm";
import * as v from "valibot";

import { auditLogs, invoiceAdvanceDeductions, invoices } from "@/api/db/schema";
import update from "@/api/handlers/invoices/update";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  update,
  "a refused advance rolls back a draft reference edit and retrying without the deduction preserves both invoices' billed work",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        scopedRead,
        read,
        before,
        target,
        sibling,
      }) => {
        const invoiceId = target.invoice.id;
        const reference = "Lease renewal";
        const input = (
          advanceDeductions: v.InferInput<
            typeof update.config.body
          >["advanceDeductions"],
        ) =>
          createTestHandlerContext<Parameters<typeof update.handler>[0]>({
            ...context("PATCH", "owner", { invoiceId }),
            params: { workspaceId, invoiceId },
            body: v.parse(update.config.body, { reference, advanceDeductions }),
          });
        const neighbor = { id: sibling.invoice.id, reference: null };
        await verify({
          read: async () => ({
            billing: await read(),
            ...(await scopedRead(async (tx) => ({
              drafts: new Set(
                await tx
                  .select({ id: invoices.id, reference: invoices.reference })
                  .from(invoices)
                  .where(eq(invoices.workspaceId, workspaceId)),
              ),
              deductions: await tx
                .select({ id: invoiceAdvanceDeductions.id })
                .from(invoiceAdvanceDeductions)
                .where(eq(invoiceAdvanceDeductions.invoiceId, invoiceId)),
              changes: await tx
                .select({ changes: auditLogs.changes })
                .from(auditLogs)
                .where(eq(auditLogs.workspaceId, workspaceId)),
            }))),
          }),
          before: {
            billing: before,
            drafts: new Set([{ id: invoiceId, reference: null }, neighbor]),
            deductions: [],
            changes: [],
          },
          refused: input([
            { advanceInvoiceId: sibling.invoice.id, amount: 500 },
          ]),
          refusal: {
            code: 422,
            response: {
              code: "advance_deduction_refused",
              message:
                "Choose the invoice's seller profile before deducting advances",
              hint: "Set sellerProfileId on the invoice, then deduct the advances it issued.",
            },
          },
          retry: input([]),
          success: { id: invoiceId },
          after: {
            billing: {
              ...before,
              events: new Set([
                { action: AUDIT_ACTION.UPDATE, resourceId: invoiceId, userId },
              ]),
            },
            drafts: new Set([{ id: invoiceId, reference }, neighbor]),
            deductions: [],
            changes: [
              { changes: { reference: { old: null, new: reference } } },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
