import { panic } from "better-result";
import { and, asc, eq, ne } from "drizzle-orm";

import type {
  CreditNoteReplacement,
  InvoiceReplacementIssue,
} from "@stll/api-contract";

import { INVOICE_STATUS, invoices } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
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

/** A total stored before invoices had lines states no net amount and no VAT. */
const netOf = ({
  netAmount,
  totalAmount,
}: Pick<typeof invoices.$inferSelect, "netAmount" | "totalAmount">) =>
  Math.abs(netAmount ?? totalAmount);

/**
 * Whether a replacement may be issued. Null for an invoice the order does not
 * concern: one that replaces nothing, and one issued before, which a return to
 * draft does not withdraw. The net totals decide, so a credit note whose lines
 * were written by hand counts, and VAT rounded over several notes never blocks.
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
  let issued = 0;
  let drafted = 0;
  for (const note of read.rows) {
    const credited = netOf(note);
    if (ISSUED_CREDIT_STATUSES.some((status) => status === note.status)) {
      issued += credited;
    } else {
      drafted += credited;
    }
  }
  const due = netOf(original);
  if (issued >= due) {
    return { type: "ready" };
  }
  const draft = read.rows.find((note) => note.status === INVOICE_STATUS.DRAFT);
  return draft !== undefined && issued + drafted >= due
    ? { type: "issue_credit_note", creditNoteId: draft.id }
    : { type: "credit_the_rest", invoiceId: correctsInvoiceId };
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
    hint:
      issue.type === "issue_credit_note"
        ? `Finalize credit note ${issue.creditNoteId} with invoices.transition first. Finalize this invoice once its original is credited in full.`
        : `Create a credit note for the rest with invoices.create (originalInvoiceId ${issue.invoiceId}), finalize it, then finalize this invoice.`,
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
  return { type: issue?.type === "ready" ? "ready" : "waiting", ...named };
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
  return new HandlerError({
    status: 409,
    code: "credit_note_replacement_issued",
    message: `Invoice ${name} replaces the credited one and was issued, so this credit note cannot be ${action === "void" ? "voided" : "reverted to draft"}`,
    hint:
      replacement.status === INVOICE_STATUS.DRAFT
        ? `Finalize invoice ${replacement.id} again and void it with invoices.transition first.`
        : `Void invoice ${replacement.id} with invoices.transition first.`,
  });
};
