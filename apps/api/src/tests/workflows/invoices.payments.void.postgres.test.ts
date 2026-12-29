import { setSystemTime } from "bun:test";
import { and, eq } from "drizzle-orm";
import { ok } from "node:assert";
import * as v from "valibot";

import {
  auditLogs,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoicePayments,
  invoices,
} from "@/api/db/schema";
import getInvoice from "@/api/handlers/invoices/get";
import voidPayment from "@/api/handlers/invoices/payments/void";
import { isHttpStatusResponse } from "@/api/http/status";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { invoicePaymentView } from "@/api/lib/billing/invoice-payments";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  voidPayment,
  "voiding only the selected payment reopens the sent invoice and preserves the other installment on retry",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({
        context,
        organizationId,
        workspaceId,
        userId,
        memberId,
        scopedRead,
        read,
        before,
        target,
        sibling,
      }) => {
        const { id: invoiceId, totalAmount } = target.invoice;
        const paidAt = new Date("2026-01-06T09:00:00Z");
        const voidedAt = new Date("2026-01-07T09:00:00Z");
        const deposit = {
          id: createSafeId<"invoicePayment">(),
          invoiceId,
          amount: cents(3500),
          paidOn: "2026-01-05",
          method: "bank_transfer",
          reference: "Deposit",
          note: null,
          recordedBy: memberId,
          createdAt: new Date("2026-01-05T09:00:00Z"),
          voidedAt: null,
          voidedBy: null,
        } satisfies Parameters<typeof invoicePaymentView>[0];
        const mistaken = {
          ...deposit,
          id: createSafeId<"invoicePayment">(),
          amount: cents(totalAmount - deposit.amount),
          reference: "Settlement",
          paidOn: "2026-01-06",
          createdAt: paidAt,
        };
        const corrected = { ...mistaken, voidedBy: userId, voidedAt };
        const stored = {
          organizationId,
          origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
        };
        const receipt = {
          ...corrected,
          createdAt: paidAt.toISOString(),
          voidedAt: voidedAt.toISOString(),
        } satisfies ReturnType<typeof invoicePaymentView>;
        await scopedRead(async (tx) => {
          await tx
            .update(invoices)
            .set({
              status: INVOICE_STATUS.PAID,
              invoiceNumber: "INV-001",
              finalizedAt: target.seededAt,
              sentAt: target.seededAt,
              paidAt,
            })
            .where(
              and(
                eq(invoices.workspaceId, workspaceId),
                eq(invoices.id, invoiceId),
              ),
            );
          await tx.insert(invoicePayments).values([
            { ...stored, ...deposit },
            { ...stored, ...mistaken },
          ]);
        });
        const input = (id: SafeId<"invoice">) =>
          createTestHandlerContext<Parameters<typeof voidPayment.handler>[0]>({
            ...context("POST", "owner", {
              invoiceId: id,
              child: {
                path: `/payments/${mistaken.id}/void`,
                route: "/payments/:paymentId/void",
              },
            }),
            params: v.parse(voidPayment.config.params, {
              workspaceId,
              invoiceId: id,
              paymentId: mistaken.id,
            }),
          });
        const readOutcome = async () => {
          const detail = await getInvoice.handler(
            createTestHandlerContext<Parameters<typeof getInvoice.handler>[0]>({
              ...context("GET", "owner", { invoiceId }),
              params: v.parse(getInvoice.config.params, {
                workspaceId,
                invoiceId,
              }),
            }),
          );
          ok(!isHttpStatusResponse(detail));
          return {
            ...(await read()),
            ...(await scopedRead(async (tx) => ({
              payments: new Set(
                await tx
                  .select()
                  .from(invoicePayments)
                  .where(eq(invoicePayments.organizationId, organizationId)),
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
            detail: {
              id: detail.id,
              status: detail.status,
              paidAt: detail.paidAt,
              paidAmount: detail.paidAmount,
              outstandingAmount: detail.outstandingAmount,
              settlement: detail.settlement,
              payments: detail.payments,
            },
          };
        };
        const notFound = {
          code: 404,
          response: { message: "Payment not found or already voided" },
        };
        const depositReceipt = {
          ...deposit,
          evidence: "recorded" as const,
          createdAt: deposit.createdAt.toISOString(),
        };
        const audit = {
          action: AUDIT_ACTION.UPDATE,
          resourceId: invoiceId,
          userId,
        };
        setSystemTime(voidedAt);
        try {
          await verify({
            read: readOutcome,
            before: {
              ...before,
              invoices: new Set([
                { ...target.invoice, status: INVOICE_STATUS.PAID },
                sibling.invoice,
              ]),
              payments: new Set([
                { ...stored, ...deposit },
                { ...stored, ...mistaken },
              ]),
              changes: new Set(),
              detail: {
                id: invoiceId,
                status: INVOICE_STATUS.PAID,
                paidAt: paidAt.toISOString(),
                paidAmount: totalAmount,
                outstandingAmount: 0,
                settlement: { kind: "paid" },
                payments: [
                  depositReceipt,
                  {
                    ...mistaken,
                    evidence: "recorded",
                    createdAt: paidAt.toISOString(),
                  },
                ],
              },
            },
            refused: input(sibling.invoice.id),
            refusal: notFound,
            retry: () => input(invoiceId),
            success: receipt,
            replay: notFound,
            after: {
              ...before,
              invoices: new Set([
                { ...target.invoice, status: INVOICE_STATUS.SENT },
                sibling.invoice,
              ]),
              payments: new Set([
                { ...stored, ...deposit },
                { ...stored, ...corrected },
              ]),
              events: new Set([audit, { ...audit }]),
              changes: new Set([
                {
                  voidedPayment: { old: null, new: mistaken.id },
                  paidAmount: { old: totalAmount, new: deposit.amount },
                },
                {
                  status: {
                    old: INVOICE_STATUS.PAID,
                    new: INVOICE_STATUS.SENT,
                  },
                },
              ]),
              detail: {
                id: invoiceId,
                status: INVOICE_STATUS.SENT,
                paidAt: null,
                paidAmount: deposit.amount,
                outstandingAmount: mistaken.amount,
                settlement: { kind: "open" },
                payments: [
                  depositReceipt,
                  { ...receipt, evidence: "recorded" },
                ],
              },
            },
          });
        } finally {
          setSystemTime();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
