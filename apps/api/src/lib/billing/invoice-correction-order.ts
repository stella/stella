import { panic } from "better-result";
import { and, asc, eq, gt, ne } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type {
  CreditNoteReplacement,
  InvoiceReplacementIssue,
} from "@stll/api-contract";

import { INVOICE_STATUS, invoiceLines, invoices } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  creditCoverage,
  type CreditSum,
} from "@/api/lib/billing/invoice-credit-coverage.logic";
import { ISSUED_CREDIT_STATUSES } from "@/api/lib/billing/invoice-credit-release";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockInvoiceCreditNotes,
  lockOriginalInvoice,
} from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

/**
 * The order in which the two documents of a correction are issued: the credit
 * note takes the original back before the replacement charges the client, so
 * two issued invoices never stand for the same work.
 */

type CorrectionReplacement = Pick<
  typeof invoices.$inferSelect,
  "id" | "documentType" | "finalizedAt" | "correctsInvoiceId"
>;

/**
 * Whether a replacement may be issued. Null for an invoice the order does not
 * concern: one that replaces nothing, and one issued before, which a return to
 * draft does not withdraw. The notes' totals decide, so one whose lines were
 * written by hand counts.
 */
export const readReplacementIssue = async (
  tx: Transaction,
  {
    documentType,
    finalizedAt,
    correctsInvoiceId,
  }: Omit<CorrectionReplacement, "id">,
): Promise<InvoiceReplacementIssue | null> => {
  if (
    correctsInvoiceId === null ||
    documentType === "credit_note" ||
    finalizedAt !== null
  ) {
    return null;
  }
  const [original] = await tx
    .select({
      status: invoices.status,
      netAmount: invoices.netAmount,
      totalAmount: invoices.totalAmount,
    })
    .from(invoices)
    .where(eq(invoices.id, correctsInvoiceId))
    .limit(1);
  if (original === undefined) {
    return panic("A replacement's original is not in its matter");
  }
  if (original.status === INVOICE_STATUS.VOID) {
    return { type: "ready" };
  }
  const read = await readBounded(
    tx
      .select({
        id: invoices.id,
        status: invoices.status,
        netAmount: invoices.netAmount,
        totalAmount: invoices.totalAmount,
        vatLines: tx.$count(
          invoiceLines,
          and(
            eq(invoiceLines.invoiceId, invoices.id),
            // Other treatments charge no VAT, whatever rate they state.
            eq(invoiceLines.vatTreatment, "domestic_vat"),
            gt(invoiceLines.vatRateBps, 0),
          ),
        ),
      })
      .from(invoices)
      .where(
        and(
          eq(invoices.originalInvoiceId, correctsInvoiceId),
          ne(invoices.status, INVOICE_STATUS.VOID),
        ),
      )
      .orderBy(asc(invoices.createdAt), asc(invoices.id)),
    LIMITS.invoicesPerWorkspace,
  );
  if (read.type === "overflow") {
    return panic(
      "An invoice has more credit notes than a matter holds invoices",
    );
  }
  const sumOf = (notes: typeof read.rows): CreditSum => {
    const sum = { net: 0, total: 0, vatLines: 0 };
    for (const note of notes) {
      sum.net += Math.abs(note.netAmount ?? note.totalAmount);
      sum.total += Math.abs(note.totalAmount);
      sum.vatLines += note.vatLines;
    }
    return sum;
  };
  const issued = creditCoverage(
    original,
    sumOf(
      read.rows.filter((note) =>
        ISSUED_CREDIT_STATUSES.some((status) => status === note.status),
      ),
    ),
  );
  if (issued === "covered") {
    return { type: "ready" };
  }
  // What the drafts would add once they are issued as well.
  const drafted = creditCoverage(original, sumOf(read.rows));
  const draft = read.rows.find((note) => note.status === INVOICE_STATUS.DRAFT);
  if (draft !== undefined && drafted === "covered") {
    return { type: "issue_credit_note", creditNoteId: draft.id };
  }
  return {
    type: drafted === "vat" ? "correct_the_vat" : "credit_the_rest",
    invoiceId: correctsInvoiceId,
  };
};

const issueFirstHint = (
  issue: Exclude<InvoiceReplacementIssue, { type: "ready" }>,
) => {
  switch (issue.type) {
    case "issue_credit_note":
      return `Finalize credit note ${issue.creditNoteId} with invoices.transition first. Finalize this invoice once its original is credited in full.`;
    case "credit_the_rest":
      return `Create a credit note for the rest with invoices.create (originalInvoiceId ${issue.invoiceId}), finalize it and any other draft credit note of that invoice, then finalize this invoice.`;
    case "correct_the_vat":
      return `The credit notes of invoice ${issue.invoiceId} do not state its VAT. If the one with the wrong VAT was never issued, correct its lines with invoices.lines.update and finalize it. If it was issued, void it with invoices.transition (finalize it again first if it is back in draft), after voiding any refund recorded on it, and issue one with the original's VAT. Then finalize this invoice.`;
    default:
      issue satisfies never;
      return panic("Unknown replacement issue");
  }
};

/**
 * Refuses to issue a replacement before its original is credited in full.
 * Runs under the replacement's lock and takes the credit notes' before the
 * original's, as deleting or voiding a replacement does; a credit note voided
 * at the same time is then seen voided, or waits and sees the replacement.
 */
export const replacementIssueRefusal = async (
  tx: Transaction,
  replacement: CorrectionReplacement,
  workspaceId: SafeId<"workspace">,
): Promise<HandlerError | null> => {
  const originalInvoiceId = replacement.correctsInvoiceId;
  if (originalInvoiceId === null || replacement.finalizedAt !== null) {
    return null;
  }
  await lockInvoiceCreditNotes(tx, { originalInvoiceId, workspaceId });
  await lockOriginalInvoice(tx, { invoiceId: originalInvoiceId, workspaceId });
  const issue = await readReplacementIssue(tx, replacement);
  if (issue === null || issue.type === "ready") {
    return null;
  }
  return new HandlerError({
    status: 409,
    code: "correction_credit_note_first",
    message: "The invoice this one corrects is not credited in full yet",
    hint: issueFirstHint(issue),
  });
};

/** The one replacement of an original that is not voided. */
const readReplacementOf = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice">,
) => {
  const [replacement] = await tx
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      status: invoices.status,
      documentType: invoices.documentType,
      finalizedAt: invoices.finalizedAt,
      correctsInvoiceId: invoices.correctsInvoiceId,
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.correctsInvoiceId, originalInvoiceId),
        ne(invoices.status, INVOICE_STATUS.VOID),
      ),
    )
    .limit(1);
  return replacement ?? null;
};

/**
 * Whether the replacement was issued. One returned to draft counts, since it
 * can be issued again as it was; so does one from before issue dates were
 * recorded, which only its status shows.
 */
const wasIssued = ({
  status,
  finalizedAt,
}: Pick<typeof invoices.$inferSelect, "status" | "finalizedAt">) =>
  status !== INVOICE_STATUS.DRAFT || finalizedAt !== null;

/**
 * Refuses the first issue of a credit note that credits a whole line beside a
 * line written by hand, or one whose VAT was changed, while a replacement
 * waits for it. The whole line makes the note final at once, so other VAT on
 * it could never be put right and the replacement never issued.
 */
export const mixedCreditNoteRefusal = async (
  tx: Transaction,
  creditNote: Pick<
    typeof invoices.$inferSelect,
    "id" | "documentType" | "originalInvoiceId" | "finalizedAt"
  >,
): Promise<HandlerError | null> => {
  if (
    creditNote.documentType !== "credit_note" ||
    creditNote.originalInvoiceId === null ||
    creditNote.finalizedAt !== null
  ) {
    return null;
  }
  const replacement = await readReplacementOf(tx, creditNote.originalInvoiceId);
  if (replacement === null || wasIssued(replacement)) {
    return null;
  }
  const creditedLine = alias(invoiceLines, "amount_credited_original_line");
  const read = await readBounded(
    tx
      .select({
        creditedLineId: invoiceLines.creditedLineId,
        vatRateBps: invoiceLines.vatRateBps,
        vatTreatment: invoiceLines.vatTreatment,
        // Null for a line written by hand, which credits no line.
        originalVatRateBps: creditedLine.vatRateBps,
        originalVatTreatment: creditedLine.vatTreatment,
      })
      .from(invoiceLines)
      .leftJoin(
        creditedLine,
        eq(creditedLine.id, invoiceLines.amountCreditedLineId),
      )
      .where(eq(invoiceLines.invoiceId, creditNote.id)),
    LIMITS.invoiceLinesPerInvoice,
  );
  if (read.type === "overflow") {
    return panic("A credit note holds more lines than an invoice may");
  }
  const whole = read.rows.some((line) => line.creditedLineId !== null);
  const byHand = read.rows.some(
    (line) =>
      line.creditedLineId === null &&
      (line.originalVatRateBps !== line.vatRateBps ||
        line.originalVatTreatment !== line.vatTreatment),
  );
  return whole && byHand
    ? new HandlerError({
        status: 409,
        code: "credit_note_lines_mixed",
        message:
          "A credit note for whole lines can no longer be voided, so it cannot also carry lines written by hand",
        hint: "Put the lines written by hand, and those whose VAT differs from the line they credit, on a credit note of their own: delete them here with invoices.lines.delete and create one with invoices.create.",
      })
    : null;
};

/** The replacement a credit note's page leads to; null for other invoices. */
export const readCreditNoteReplacement = async (
  tx: Transaction,
  originalInvoiceId: SafeId<"invoice"> | null,
): Promise<CreditNoteReplacement | null> => {
  if (originalInvoiceId === null) {
    return null;
  }
  const replacement = await readReplacementOf(tx, originalInvoiceId);
  if (replacement === null) {
    return null;
  }
  const named = {
    invoiceId: replacement.id,
    invoiceNumber: replacement.invoiceNumber,
  };
  if (wasIssued(replacement)) {
    return { type: "issued", ...named };
  }
  const issue = await readReplacementIssue(tx, replacement);
  switch (issue?.type) {
    case "ready":
      return { type: "ready", ...named };
    case "correct_the_vat":
      return { type: "waiting_for_vat", ...named };
    case "issue_credit_note":
    case "credit_the_rest":
    case undefined:
      return { type: "waiting", ...named };
    default:
      issue satisfies never;
      return panic("Unknown replacement issue");
  }
};

/** Refuses to take back a credit note that an issued replacement relies on. */
export const creditNoteReplacedRefusal = async (
  tx: Transaction,
  {
    action,
    originalInvoiceId,
  }: {
    action: "void" | "revert_to_draft";
    originalInvoiceId: SafeId<"invoice"> | null;
  },
): Promise<HandlerError | null> => {
  if (originalInvoiceId === null) {
    return null;
  }
  const replacement = await readReplacementOf(tx, originalInvoiceId);
  if (replacement === null || !wasIssued(replacement)) {
    return null;
  }
  const name = replacement.invoiceNumber ?? replacement.id;
  const reopened = replacement.status === INVOICE_STATUS.DRAFT;
  return new HandlerError({
    status: 409,
    code: reopened
      ? "credit_note_replacement_reopened"
      : "credit_note_replacement_issued",
    message: `Invoice ${name} replaces the credited one and was issued, so this credit note cannot be ${action === "void" ? "voided" : "reverted to draft"}`,
    hint: reopened
      ? `Finalize invoice ${replacement.id} again and void it with invoices.transition first.`
      : `Void invoice ${replacement.id} with invoices.transition first.`,
  });
};
