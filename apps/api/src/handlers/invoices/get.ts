import { Result } from "better-result";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";

import { withBillingRead } from "@stll/permissions";

import { invoiceLines, invoices } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import {
  advanceDeductionViews,
  readAdvanceDeductionUses,
  readDeductibleAdvances,
} from "@/api/lib/billing/invoice-advance-deductions";
import { INVOICE_DETAIL_RELATIONS } from "@/api/lib/billing/invoice-detail";
import { readInvoiceTotals } from "@/api/lib/billing/invoice-lines";
import {
  INVOICE_CREDITED_AMOUNT_EXTRA,
  invoicePaymentAmounts,
  invoicePaymentView,
  paidAmountOf,
} from "@/api/lib/billing/invoice-payments";
import { readInvoiceRemoval } from "@/api/lib/billing/invoice-removal";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import { invoiceDetailMoneyResponse } from "@/api/lib/billing/response-schemas";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const invoiceParamsSchema = workspaceParams({
  invoiceId: resourceIdSchema("invoice"),
});

/** Credit notes a detail read lists for its original; past this it reports `overflow`. */
const CREDIT_NOTES_LISTED = 50;

const readInvoiceById = createSafeHandler(
  {
    effect: "unverified",
    moneyResponse: invoiceDetailMoneyResponse,
    contract: "patch",
    description:
      "Read one invoice with its full detail: its lines in order with " +
      "quantity, unit price, VAT, and amounts; totals with the VAT breakdown " +
      "by rate; document type, original invoice id, seller profile, buyer, dates, currency, and status; " +
      "its payments with the paid and outstanding amounts; for a credit note its " +
      "originalInvoice, and for an original its creditNotes; each line's " +
      "creditedLineId (the original line a credited_line credits in full) and " +
      "creditedById (the credit note crediting this line in full); and every " +
      "attached time entry and expense with its work item. advanceDeductions " +
      "lists the paid advances a final invoice deducts (gross amount and VAT " +
      "buckets; totals already subtract them); on a draft final invoice that " +
      "was never finalized deductibleAdvances lists the paid, not fully " +
      "deducted advances it can deduct with each deductibleAmount, what the " +
      "advance has paid and no other live invoice deducts (the draft's own " +
      "lines at the advance's VAT rates bound the deduction too); on an " +
      "advance deductedBy lists the invoices " +
      "deducting it. removal says how the invoice can be taken back: " +
      "deletable-draft, deletable-unsent or deletable-sent-non-vat (invoices.delete, " +
      "with invoiceNumber and numberRelease), correct-only (invoices.corrections.create), or " +
      "blocked with reason and nextStep. correctsInvoiceId and correctedInvoice " +
      "name the invoice a replacement draft corrects. An invoice from " +
      "before invoice lines lists no lines for its attached entries until " +
      "its first line edit; its totals still count them. Use " +
      "invoices.list for a paginated summary without lines.",
    permissions: withBillingRead({ workspace: ["read"] }),
    accountAccess: ACCOUNT_ACCESS.sandbox,
    featureAccess: { featureId: "time-billing", type: "required" },
    mcp: { type: "covered", by: "list_invoices" },
    access: "read",
    params: invoiceParamsSchema,
  },
  async function* ({ safeDb, workspaceId, params }) {
    const invoice = yield* Result.await(
      safeDb((tx) =>
        tx.query.invoices.findFirst({
          where: {
            id: { eq: params.invoiceId },
            RAW: (table) => invoiceInMatter(table, workspaceId),
          },
          extras: INVOICE_CREDITED_AMOUNT_EXTRA,
          with: INVOICE_DETAIL_RELATIONS,
        }),
      ),
    );

    if (!invoice) {
      return Result.err(
        new HandlerError({ status: 404, message: "Invoice not found" }),
      );
    }

    // A read never writes: an invoice from before invoice lines lists no lines
    // for its attached entries until its first line edit materialises them
    // (`lockDraftInvoiceForLines`), and its totals count them in memory.
    const totals = readInvoiceTotals(invoice);
    // The seller's VAT status at issue only decides how the invoice can be
    // taken back, which the detail reports as `removal`.
    const {
      creditedAmount,
      issuedSellerVatPayer: _issuedSellerVatPayer,
      ...detail
    } = invoice;
    const lineIds = invoice.lines.map((line) => line.id);
    const links = yield* Result.await(
      safeDb(async (tx) => {
        const creditLinks =
          lineIds.length === 0
            ? []
            : await tx
                .select({
                  invoiceId: invoiceLines.invoiceId,
                  creditedLineId: invoiceLines.creditedLineId,
                })
                .from(invoiceLines)
                .where(
                  and(
                    eq(invoiceLines.organizationId, invoice.organizationId),
                    inArray(invoiceLines.creditedLineId, lineIds),
                  ),
                );
        const ownCredits =
          invoice.documentType === "credit_note" && lineIds.length > 0
            ? await tx
                .select({
                  id: invoiceLines.id,
                  creditedLineId: invoiceLines.creditedLineId,
                })
                .from(invoiceLines)
                .where(
                  and(
                    eq(invoiceLines.invoiceId, params.invoiceId),
                    isNotNull(invoiceLines.creditedLineId),
                  ),
                )
            : [];
        const original =
          invoice.originalInvoiceId === null
            ? undefined
            : await tx.query.invoices.findFirst({
                where: {
                  id: { eq: invoice.originalInvoiceId },
                  organizationId: { eq: invoice.organizationId },
                },
                columns: { id: true, invoiceNumber: true, status: true },
              });
        const corrected =
          invoice.correctsInvoiceId === null
            ? undefined
            : await tx.query.invoices.findFirst({
                where: {
                  id: { eq: invoice.correctsInvoiceId },
                  organizationId: { eq: invoice.organizationId },
                },
                columns: { id: true, invoiceNumber: true },
              });
        const creditNotes = await readBounded(
          tx
            .select({
              id: invoices.id,
              invoiceNumber: invoices.invoiceNumber,
              status: invoices.status,
              invoiceDate: invoices.invoiceDate,
            })
            .from(invoices)
            .where(
              and(
                eq(invoices.organizationId, invoice.organizationId),
                eq(invoices.originalInvoiceId, params.invoiceId),
              ),
            )
            .orderBy(asc(invoices.createdAt), asc(invoices.id)),
          CREDIT_NOTES_LISTED,
        );
        const deductibleAdvances = await readDeductibleAdvances(tx, invoice);
        const deductedBy =
          invoice.documentType === "advance"
            ? await readAdvanceDeductionUses(tx, params.invoiceId)
            : { type: "complete" as const, rows: [] };
        const removal = await readInvoiceRemoval(tx, invoice);
        return {
          creditLinks,
          ownCredits,
          original,
          creditNotes,
          corrected,
          deductibleAdvances,
          deductedBy,
          removal,
        };
      }),
    );
    const creditedLine = new Map(
      links.ownCredits.map((line) => [line.id, line.creditedLineId] as const),
    );
    const creditedBy = new Map(
      links.creditLinks.flatMap((link) =>
        link.creditedLineId === null
          ? []
          : [[link.creditedLineId, link.invoiceId] as const],
      ),
    );

    return Result.ok({
      ...detail,
      netAmount: totals.netAmountMinor,
      vatAmount: totals.vatAmountMinor,
      lines: invoice.lines.map((line) => ({
        ...line,
        releasedAt: line.releasedAt?.toISOString() ?? null,
        creditedLineId: creditedLine.get(line.id) ?? null,
        creditedById: creditedBy.get(line.id) ?? null,
      })),
      originalInvoice: links.original ?? null,
      correctedInvoice: links.corrected ?? null,
      creditNotes: links.creditNotes,
      advanceDeductions: advanceDeductionViews(invoice.advanceDeductions),
      deductibleAdvances: links.deductibleAdvances,
      deductedBy: links.deductedBy,
      removal: links.removal,
      totals,
      payments: invoice.payments.map(invoicePaymentView),
      ...invoicePaymentAmounts({
        totalAmount: invoice.totalAmount,
        paidAmount: paidAmountOf(invoice.payments),
        creditedAmount,
        status: invoice.status,
      }),
      sentAt: invoice.sentAt?.toISOString() ?? null,
      paidAt: invoice.paidAt?.toISOString() ?? null,
      finalizedAt: invoice.finalizedAt?.toISOString() ?? null,
      createdAt: invoice.createdAt.toISOString(),
      updatedAt: invoice.updatedAt.toISOString(),
    });
  },
);

export default readInvoiceById;
