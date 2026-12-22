import { and, eq, notInArray } from "drizzle-orm";
import * as v from "valibot";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";

import { INVOICE_STATUS, invoiceLines, invoices } from "@/api/db/schema";
import correctInvoice from "@/api/handlers/invoices/corrections/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  correctInvoice,
  "correcting a delivered invoice creates one linked pair while the original work stays billed",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({
        workspaceId,
        userId,
        context,
        scopedRead,
        read,
        before,
        target,
        sibling,
      }) => {
        const original = { ...target.invoice, status: INVOICE_STATUS.SENT };
        const seededIds = [original.id, sibling.invoice.id];
        await scopedRead(async (tx) => {
          await tx
            .update(invoices)
            .set({
              status: original.status,
              invoiceNumber: "INV-17",
              issuedSellerVatPayer: true,
              finalizedAt: target.seededAt,
              sentAt: target.seededAt,
            })
            .where(
              and(
                eq(invoices.workspaceId, workspaceId),
                eq(invoices.id, original.id),
              ),
            );
        });
        const creditNoteDate = "2026-01-08";
        const input = (invoiceId: SafeId<"invoice">) =>
          createTestHandlerContext<
            Parameters<typeof correctInvoice.handler>[0]
          >({
            ...context("POST", "owner", {
              invoiceId,
              child: { path: "/corrections", route: "/corrections" },
            }),
            params: v.parse(correctInvoice.config.params, {
              workspaceId,
              invoiceId,
            }),
            body: v.parse(correctInvoice.config.body, { creditNoteDate }),
          });
        const initial = {
          ...before,
          invoices: new Set([original, sibling.invoice]),
          links: new Set(),
          copies: new Set(),
        };
        const draftEvents = (resourceId: string) => [
          { resourceId, userId, action: AUDIT_ACTION.CREATE },
          { resourceId, userId, action: AUDIT_ACTION.UPDATE },
          { resourceId, userId, action: AUDIT_ACTION.UPDATE },
        ];
        await verify({
          read: async () => {
            const state = await read();
            return {
              ...state,
              lines: new Set(
                [...state.lines].filter((line) =>
                  seededIds.includes(line.invoiceId),
                ),
              ),
              ...(await scopedRead(async (tx) => ({
                links: new Set(
                  await tx
                    .select({
                      id: invoices.id,
                      documentType: invoices.documentType,
                      originalInvoiceId: invoices.originalInvoiceId,
                      correctsInvoiceId: invoices.correctsInvoiceId,
                      invoiceDate: invoices.invoiceDate,
                    })
                    .from(invoices)
                    .where(
                      and(
                        eq(invoices.workspaceId, workspaceId),
                        notInArray(invoices.id, seededIds),
                      ),
                    ),
                ),
                copies: new Set(
                  await tx
                    .select({
                      invoiceId: invoiceLines.invoiceId,
                      source: invoiceLines.source,
                      amountCreditedLineId: invoiceLines.amountCreditedLineId,
                      creditedLineId: invoiceLines.creditedLineId,
                      timeEntryId: invoiceLines.timeEntryId,
                      expenseId: invoiceLines.expenseId,
                      grossAmount: invoiceLines.grossAmount,
                    })
                    .from(invoiceLines)
                    .where(
                      and(
                        eq(invoiceLines.workspaceId, workspaceId),
                        notInArray(invoiceLines.invoiceId, seededIds),
                      ),
                    ),
                ),
              }))),
            };
          },
          before: initial,
          refused: input(sibling.invoice.id),
          refusal: {
            code: 409,
            response: {
              code: "invoice_removal_changed",
              message:
                "Only a VAT payer's invoice that reached the client is corrected this way",
              hint: "Delete it instead with invoices.delete; read invoices.get for what it allows.",
            },
          },
          retry: () => input(original.id),
          replay: "stored-response",
          seededIds,
          createdPair: {
            keys: ["creditNoteId", "replacementInvoiceId"],
            state: (creditNoteId, replacementInvoiceId) => ({
              ...initial,
              invoices: new Set([
                ...initial.invoices,
                {
                  ...target.invoice,
                  id: creditNoteId,
                  netAmount: cents(-13_500),
                  totalAmount: cents(-13_500),
                },
                { ...target.invoice, id: replacementInvoiceId },
              ]),
              links: new Set([
                {
                  id: creditNoteId,
                  documentType: "credit_note",
                  originalInvoiceId: original.id,
                  correctsInvoiceId: null,
                  invoiceDate: creditNoteDate,
                },
                {
                  id: replacementInvoiceId,
                  documentType: "invoice",
                  originalInvoiceId: null,
                  correctsInvoiceId: original.id,
                  invoiceDate: "2026-01-03",
                },
              ]),
              copies: new Set(
                target.lines.flatMap((line) => {
                  const manual = {
                    source: INVOICE_LINE_SOURCE.MANUAL,
                    creditedLineId: null,
                    timeEntryId: null,
                    expenseId: null,
                  };
                  return [
                    {
                      ...manual,
                      invoiceId: creditNoteId,
                      amountCreditedLineId: line.id,
                      grossAmount: cents(0 - line.grossAmount),
                    },
                    {
                      ...manual,
                      invoiceId: replacementInvoiceId,
                      amountCreditedLineId: null,
                      grossAmount: line.grossAmount,
                    },
                  ];
                }),
              ),
              events: new Set([
                {
                  resourceId: original.id,
                  userId,
                  action: AUDIT_ACTION.UPDATE,
                },
                ...draftEvents(creditNoteId),
                ...draftEvents(replacementInvoiceId),
              ]),
            }),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
