import { panic } from "better-result";
import { and, eq, isNotNull } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoicePayments,
  invoices,
} from "@/api/db/schema";
import recordPayment from "@/api/handlers/invoices/payments/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  recordPayment,
  "correcting an overpayment settles the invoice once and replays the original payment receipt",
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
              invoiceNumber: "INV-001",
            })
            .where(
              and(
                eq(invoices.workspaceId, workspaceId),
                eq(invoices.id, invoiceId),
              ),
            );
        });
        const amount = target.invoice.totalAmount;
        const paidOn = "2026-01-05";
        const method = "bank_transfer";
        const request = () =>
          context("POST", "owner", {
            invoiceId,
            child: { path: "/payments", route: "/payments" },
          });
        const input = (paymentAmount: number) =>
          createTestHandlerContext<Parameters<typeof recordPayment.handler>[0]>(
            {
              ...request(),
              params: v.parse(recordPayment.config.params, {
                workspaceId,
                invoiceId,
              }),
              body: v.parse(recordPayment.config.body, {
                amount: paymentAmount,
                paidOn,
                method,
                reference: "  INV-001  ",
                note: "  ",
              }),
            },
          );
        const payment = (id: string) => ({
          id,
          invoiceId,
          amount,
          paidOn,
          method,
          reference: "INV-001",
          note: null,
          recordedBy: userId,
          voidedAt: null,
          voidedBy: null,
        });
        const { activeOrganizationId: organizationId } = request().session;
        const payments = async () =>
          await scopedRead(
            async (tx) =>
              await tx
                .select()
                .from(invoicePayments)
                .where(eq(invoicePayments.organizationId, organizationId)),
          );
        const audit = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: invoiceId,
          userId,
        };
        await verify({
          read: async () => ({
            ...(await read()),
            payments: (await payments()).map(({ createdAt, ...row }) => row),
            ...(await scopedRead(async (tx) => ({
              settlement: await tx
                .select({ paid: isNotNull(invoices.paidAt) })
                .from(invoices)
                .where(
                  and(
                    eq(invoices.workspaceId, workspaceId),
                    eq(invoices.id, invoiceId),
                  ),
                ),
              changes: new Set(
                (
                  await tx
                    .select({ changes: auditLogs.changes })
                    .from(auditLogs)
                    .where(
                      and(
                        eq(auditLogs.organizationId, organizationId),
                        eq(auditLogs.workspaceId, workspaceId),
                        eq(auditLogs.resourceId, invoiceId),
                      ),
                    )
                ).map((row) => row.changes),
              ),
            }))),
          }),
          before: {
            ...before,
            invoices: new Set([finalized, sibling.invoice]),
            payments: [],
            settlement: [{ paid: false }],
            changes: new Set(),
          },
          refused: input(amount + 1),
          refusal: {
            code: 409,
            response: {
              message:
                "The payment is more than the invoice's outstanding amount",
              hint: "135.00 USD is outstanding; record that amount or less.",
            },
          },
          retry: () => input(amount),
          replay: "stored-response",
          seededIds: [],
          createdResponse: {
            idKey: "id",
            expected: payment,
            timestampFormat: "iso",
            readStoredTimestamps: async (id) =>
              (await payments()).find((row) => row.id === id) ??
              panic("Missing recorded payment"),
          },
          created: (id) => ({
            ...before,
            invoices: new Set([
              { ...finalized, status: INVOICE_STATUS.PAID },
              sibling.invoice,
            ]),
            payments: [
              {
                ...payment(id),
                organizationId,
                origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
              },
            ],
            settlement: [{ paid: true }],
            events: new Set([audit, { ...audit }]),
            changes: new Set([
              {
                payment: { old: null, new: id },
                paidAmount: { old: 0, new: amount },
              },
              { status: { old: finalized.status, new: INVOICE_STATUS.PAID } },
            ]),
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
