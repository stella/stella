import { Result } from "better-result";
import { and, asc, eq, exists, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  invoiceCreditPreview,
  invoicePaymentEvidence,
} from "@stll/invoicing/payment-amounts";
import { withBillingRead } from "@stll/permissions";

import { invoiceLines, invoices } from "@/api/db/schema";
import { readInSnapshot } from "@/api/db/scoped";
import type { Transaction } from "@/api/db/types";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import {
  advanceDeductionViews,
  readAdvanceDeductionUses,
  readDeductibleAdvances,
} from "@/api/lib/billing/invoice-advance-deductions";
import {
  readCreditNoteReplacement,
  readReplacementIssue,
} from "@/api/lib/billing/invoice-correction-order";
import {
  ISSUED_CREDIT_STATUSES,
  readFinalCreditNotes,
  readInvoiceWorkOnRemoval,
} from "@/api/lib/billing/invoice-credit-release";
import {
  INVOICE_DETAIL_RELATIONS,
  PAYMENT_EVIDENCE_RELATION,
} from "@/api/lib/billing/invoice-detail";
import { liveLineCreditBalances } from "@/api/lib/billing/invoice-document-type";
import { readInvoiceTotals } from "@/api/lib/billing/invoice-lines";
import { isNumberOnOtherInvoice } from "@/api/lib/billing/invoice-number";
import {
  INVOICE_CREDITED_AMOUNT_EXTRA,
  invoiceCreditedAmountSql,
  invoiceGrossCreditForPreview,
  invoicePaidAmountSql,
  invoicePaymentAmounts,
  invoicePaymentView,
  invoiceRefundedAmount,
  paidAmountOf,
  refundableOnOriginal,
} from "@/api/lib/billing/invoice-payments";
import { readInvoiceRemoval } from "@/api/lib/billing/invoice-removal";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import { invoiceDetailMoneyResponse } from "@/api/lib/billing/response-schemas";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { outerColumnReference } from "@/api/lib/db/outer-column-reference";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { cents } from "@/api/lib/money";

const invoiceParamsSchema = workspaceParams({
  invoiceId: resourceIdSchema("invoice"),
});

/** Credit notes a detail read lists for its original; past this it reports `overflow`. */
const CREDIT_NOTES_LISTED = 50;

/**
 * Whether a draft that was never issued can be issued under the number it has;
 * null when there is nothing to ask. Issuing decides it again.
 */
const readDraftNumber = async (
  tx: Transaction,
  invoice: Pick<
    typeof invoices.$inferSelect,
    "finalizedAt" | "id" | "invoiceNumber" | "sellerProfileId" | "status"
  >,
): Promise<"available" | "taken" | null> => {
  if (
    invoice.status !== "draft" ||
    invoice.finalizedAt !== null ||
    invoice.invoiceNumber === null ||
    invoice.sellerProfileId === null
  ) {
    return null;
  }
  return (await isNumberOnOtherInvoice(tx, invoice.id)) ? "taken" : "available";
};

/** An invoice's credit notes, and which of them, or itself, can no longer be taken back. */
const readCreditNotes = async (
  tx: Transaction,
  invoice: Pick<
    typeof invoices.$inferSelect,
    "documentType" | "id" | "organizationId" | "status"
  >,
) => {
  const creditNotes = await readBounded(
    tx
      .select({
        id: invoices.id,
        invoiceNumber: invoices.invoiceNumber,
        status: invoices.status,
        invoiceDate: invoices.invoiceDate,
        refundedAmount: invoicePaidAmountSql(invoices),
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.organizationId, invoice.organizationId),
          eq(invoices.originalInvoiceId, invoice.id),
        ),
      )
      .orderBy(asc(invoices.createdAt), asc(invoices.id)),
    CREDIT_NOTES_LISTED,
  );
  const issued = [
    ...(invoice.documentType === "credit_note" ? [invoice] : []),
    ...(creditNotes.type === "complete" ? creditNotes.rows : []),
  ].filter(({ status }) =>
    ISSUED_CREDIT_STATUSES.some((credited) => credited === status),
  );
  const final = await readFinalCreditNotes(
    tx,
    issued.map(({ id }) => id),
  );
  return {
    creditNoteFinal: final.has(invoice.id),
    creditNotes:
      creditNotes.type === "complete"
        ? {
            type: creditNotes.type,
            rows: creditNotes.rows.map((note) => ({
              ...note,
              final: final.has(note.id),
            })),
          }
        : creditNotes,
  };
};

const readOriginal = async (
  tx: Transaction,
  invoice: Pick<
    typeof invoices.$inferSelect,
    | "id"
    | "originalInvoiceId"
    | "organizationId"
    | "currency"
    | "totalAmount"
    | "status"
    | "documentType"
  >,
) => {
  const { originalInvoiceId, organizationId } = invoice;
  if (originalInvoiceId === null) {
    return undefined;
  }
  const draft = alias(invoices, "credit_draft");
  const preview =
    invoice.documentType === "credit_note" && invoice.status === "draft";
  const [original] = await tx
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      documentType: invoices.documentType,
      currency: invoices.currency,
      totalAmount: invoices.totalAmount,
      refundedAmount: invoiceRefundedAmount({
        id: outerColumnReference(invoices.id),
        organizationId: outerColumnReference(invoices.organizationId),
      }),
      paidAmount: invoicePaidAmountSql(invoices),
      creditedAmount: invoiceCreditedAmountSql(invoices),
      grossCreditedAmount: preview
        ? invoiceGrossCreditForPreview(invoices)
        : sql<null>`NULL`,
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.id, originalInvoiceId),
        eq(invoices.organizationId, organizationId),
        // Read the original's balances only for the draft we inspected.
        preview
          ? exists(
              tx
                .select({ id: draft.id })
                .from(draft)
                .where(
                  and(
                    eq(draft.id, invoice.id),
                    eq(draft.organizationId, organizationId),
                    eq(draft.originalInvoiceId, originalInvoiceId),
                    eq(draft.status, "draft"),
                    eq(draft.documentType, "credit_note"),
                    eq(draft.currency, invoice.currency),
                    eq(draft.totalAmount, invoice.totalAmount),
                  ),
                ),
            )
          : undefined,
      ),
    )
    .limit(1);
  return original;
};

// Only disclose the two positions, not the original's receipts or credits.
const previewBalance = ({
  settlement,
  outstandingAmount,
}: NonNullable<ReturnType<typeof invoiceCreditPreview>>["current"]) => ({
  outstandingAmount,
  excessAmount:
    settlement.kind === "overpaid" ? settlement.refundAmount : cents(0),
});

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
      "originalInvoice and creditNoteFinal (issued, and it can no longer be " +
      "voided or reverted to draft), and for an original its creditNotes, " +
      "each with final; each line's " +
      "creditedLineId (the original line a credited_line credits in full) and " +
      "creditedById (the credit note crediting this line in full). " +
      "unreservedLineNet is the net left on a line with live credit links, " +
      "including drafts, or null without links. The invoice total including VAT " +
      "applies separately. Includes every " +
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
      "blocked with reason and nextStep. workOnRemoval says what deleting or " +
      "voiding it does to its time entries and expenses: freed (unbilled " +
      "again), or for a replacement freed_when_credited (once the draft " +
      "creditNoteId is issued), freed_when_reissued (if the reverted credit " +
      "note is issued again first), partly_freed (what is credited in full) " +
      "or stays_billed (on invoiceId). correctsInvoiceId and correctedInvoice " +
      "name the invoice a replacement draft corrects. replacementIssue says " +
      "whether that draft can be finalized yet: ready, issue_credit_note " +
      "(finalize creditNoteId first), credit_the_rest (invoiceId is not " +
      "credited in full), correct_the_vat (its credit notes state other " +
      "VAT: void one, issue it right) or vat_is_final (the ones that cannot be " +
      "voided do: delete this draft, bill the work anew); null for any other invoice. draftNumber " +
      "says whether a draft that was never finalized can take its " +
      "invoiceNumber: available, or taken (its seller already used it: set " +
      "another with invoices.update). On a " +
      "credit note creditNoteReplacement names the invoice that replaces " +
      "the credited one: waiting (that one is not credited in full yet), " +
      "waiting_for_vat (as correct_the_vat), vat_is_final, ready (issue " +
      "it next) or issued. An invoice from " +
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
    const loaded = yield* Result.await(
      // The answers about the invoice are of the invoice as it is returned.
      readInSnapshot(safeDb, async (tx) => {
        const invoice = await tx.query.invoices.findFirst({
          // Document readers carry the instruction before draft editing supports it.
          columns: { paymentInstruction: false },
          where: {
            id: { eq: params.invoiceId },
            RAW: (table) => invoiceInMatter(table, workspaceId),
          },
          extras: {
            ...INVOICE_CREDITED_AMOUNT_EXTRA,
            refundedAmount: invoiceRefundedAmount,
          },
          with: {
            ...INVOICE_DETAIL_RELATIONS,
            payments: PAYMENT_EVIDENCE_RELATION,
            lines: {
              ...INVOICE_DETAIL_RELATIONS.lines,
              columns: {
                ...INVOICE_DETAIL_RELATIONS.lines.columns,
                creditedLineId: true,
              },
            },
          },
        });

        if (!invoice) {
          return null;
        }

        const lineIds = invoice.lines.map((line) => line.id);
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
        const balances =
          lineIds.length === 0 || invoice.documentType === "credit_note"
            ? []
            : await liveLineCreditBalances(tx, invoice.id);
        const original = await readOriginal(tx, invoice);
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
        const { creditNotes, creditNoteFinal } = await readCreditNotes(
          tx,
          invoice,
        );
        const deductibleAdvances = await readDeductibleAdvances(tx, invoice);
        const deductedBy =
          invoice.documentType === "advance"
            ? await readAdvanceDeductionUses(tx, params.invoiceId)
            : { type: "complete" as const, rows: [] };
        const removal = await readInvoiceRemoval(tx, invoice);
        const workOnRemoval = await readInvoiceWorkOnRemoval(tx, invoice);
        const replacementIssue = await readReplacementIssue(tx, invoice);
        const draftNumber = await readDraftNumber(tx, invoice);
        const creditNoteReplacement = await readCreditNoteReplacement(
          tx,
          invoice.originalInvoiceId,
        );

        return {
          invoice,
          links: {
            creditLinks,
            balances,
            original,
            creditNotes,
            creditNoteFinal,
            corrected,
            deductibleAdvances,
            deductedBy,
            removal,
            workOnRemoval,
            replacementIssue,
            draftNumber,
            creditNoteReplacement,
          },
        };
      }),
    );

    if (!loaded) {
      return Result.err(
        new HandlerError({ status: 404, message: "Invoice not found" }),
      );
    }

    const { invoice, links } = loaded;
    // A read never writes: an invoice from before invoice lines lists no lines
    // for its attached entries until its first line edit materialises them
    // (`lockDraftInvoiceForLines`), and its totals count them in memory.
    const totals = readInvoiceTotals(invoice);
    // The seller's VAT status at issue only decides how the invoice can be
    // taken back, which the detail reports as `removal`.
    const {
      creditedAmount,
      issuedSellerVatPayer: _issuedSellerVatPayer,
      numberDuplicate: _numberDuplicate,
      ...detail
    } = invoice;
    const lineBalances = new Map(
      links.balances.map(({ id, left }) => [id, Math.max(0, left)] as const),
    );
    const creditedBy = new Map(
      links.creditLinks.flatMap((link) =>
        link.creditedLineId === null
          ? []
          : [[link.creditedLineId, link.invoiceId] as const],
      ),
    );

    const amounts = invoicePaymentAmounts({
      totalAmount: invoice.totalAmount,
      paidAmount: paidAmountOf(invoice.payments),
      creditedAmount,
      status: invoice.status,
    });
    const preview =
      invoice.documentType === "credit_note" &&
      invoice.status === "draft" &&
      links.original?.documentType === "invoice" &&
      links.original.currency === invoice.currency &&
      invoice.totalAmount === totals.grossAmountMinor
        ? invoiceCreditPreview({
            original: links.original,
            creditAmount: invoice.totalAmount,
          })
        : null;
    const refundLimit =
      links.original &&
      (invoice.status === "finalized" || invoice.status === "sent")
        ? Math.min(
            amounts.outstandingAmount,
            refundableOnOriginal(links.original),
          )
        : 0;
    return Result.ok({
      ...detail,
      netAmount: totals.netAmountMinor,
      vatAmount: totals.vatAmountMinor,
      lines: invoice.lines.map((line) => ({
        ...line,
        releasedAt: line.releasedAt?.toISOString() ?? null,
        creditedLineId:
          invoice.documentType === "credit_note" ? line.creditedLineId : null,
        creditedById: creditedBy.get(line.id) ?? null,
        unreservedLineNet: lineBalances.get(line.id) ?? null,
      })),
      originalInvoice: links.original
        ? {
            id: links.original.id,
            invoiceNumber: links.original.invoiceNumber,
            status: links.original.status,
            creditPreview: preview
              ? {
                  current: previewBalance(preview.current),
                  projected: previewBalance(preview.projected),
                }
              : null,
          }
        : null,
      refundLimit: invoice.documentType === "credit_note" ? refundLimit : null,
      correctedInvoice: links.corrected ?? null,
      creditNotes: links.creditNotes,
      creditNoteFinal: links.creditNoteFinal,
      advanceDeductions: advanceDeductionViews(invoice.advanceDeductions),
      deductibleAdvances: links.deductibleAdvances,
      deductedBy: links.deductedBy,
      removal: links.removal,
      workOnRemoval: links.workOnRemoval,
      replacementIssue: links.replacementIssue,
      draftNumber: links.draftNumber,
      creditNoteReplacement: links.creditNoteReplacement,
      totals,
      payments: invoice.payments.map((payment) => ({
        ...invoicePaymentView(payment),
        evidence: invoicePaymentEvidence(payment).kind,
      })),
      ...amounts,
      sentAt: invoice.sentAt?.toISOString() ?? null,
      paidAt: invoice.paidAt?.toISOString() ?? null,
      finalizedAt: invoice.finalizedAt?.toISOString() ?? null,
      createdAt: invoice.createdAt.toISOString(),
      updatedAt: invoice.updatedAt.toISOString(),
    });
  },
);

export default readInvoiceById;
