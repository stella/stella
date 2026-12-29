import { and, eq } from "drizzle-orm";

import type { InvoiceDocumentType } from "@stll/invoicing";

import { invoices } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { invoiceInMatter } from "@/api/lib/billing/invoice-scope";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

type CreditNoteReference = {
  documentType: InvoiceDocumentType;
  originalInvoiceId: SafeId<"invoice"> | null;
};

/**
 * The seller a credit note is issued by: the one its original names. Null for
 * other documents and for an original without a seller, which bind nothing.
 * Read without a lock: an issued invoice keeps its seller.
 */
export const readCreditNoteSeller = async (
  tx: Transaction,
  { documentType, originalInvoiceId }: CreditNoteReference,
  workspaceId: SafeId<"workspace">,
): Promise<SafeId<"sellerProfile"> | null> => {
  if (documentType !== "credit_note" || originalInvoiceId === null) {
    return null;
  }
  const [original] = await tx
    .select({ sellerProfileId: invoices.sellerProfileId })
    .from(invoices)
    .where(
      and(
        eq(invoices.id, originalInvoiceId),
        invoiceInMatter(invoices, workspaceId),
      ),
    )
    .limit(1);
  return original?.sellerProfileId ?? null;
};

export const creditNoteSellerRefusal = (
  sellerId: SafeId<"sellerProfile">,
): HandlerError =>
  new HandlerError({
    status: 409,
    code: "credit_note_seller_differs",
    message: "A credit note has the seller of the invoice it credits",
    hint: `Set sellerProfileId to ${sellerId}, on a stored draft with invoices.update; it is accepted even if that profile was archived.`,
  });

/** A new credit note takes its original's seller; naming another is refused. */
export const requestedSellerRefusal = (
  original:
    { sellerProfileId: SafeId<"sellerProfile"> | null } | null | undefined,
  requestedSellerId: SafeId<"sellerProfile"> | undefined,
): HandlerError | null => {
  const sellerId = original?.sellerProfileId ?? null;
  return sellerId === null ||
    requestedSellerId === undefined ||
    requestedSellerId === sellerId
    ? null
    : creditNoteSellerRefusal(sellerId);
};

/** One issued before keeps its seller, so only a first issue is refused. */
export const firstIssueSellerRefusal = async (
  tx: Transaction,
  invoice: CreditNoteReference & {
    sellerProfileId: SafeId<"sellerProfile"> | null;
    finalizedAt: Date | null;
  },
  workspaceId: SafeId<"workspace">,
): Promise<HandlerError | null> => {
  if (invoice.finalizedAt !== null) {
    return null;
  }
  const sellerId = await readCreditNoteSeller(tx, invoice, workspaceId);
  return sellerId === null || sellerId === invoice.sellerProfileId
    ? null
    : creditNoteSellerRefusal(sellerId);
};
