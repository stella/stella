import { Result } from "better-result";

import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { loadLinkedInvoiceData } from "@/api/handlers/invoice-links/document";
import type { buildLinkedEInvoice } from "@/api/handlers/invoice-links/e-invoice";
import type { InvoiceLinkCaller } from "@/api/handlers/invoice-links/link-access";
import {
  invoiceDocumentError,
  invoicePdfFileName,
  renderInvoiceDocumentPdf,
  UNREADABLE_LOGO,
} from "@/api/lib/billing/invoice-pdf/document";
import type { InvoicePdfRenderer } from "@/api/lib/billing/invoice-pdf/document";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const INVOICE_LINK_FILES = ["pdf", "e_invoice"] as const;
export type InvoiceLinkFile = (typeof INVOICE_LINK_FILES)[number];

type PreparedInvoiceFile = {
  body: Uint8Array;
  contentType: string;
  fileName: string;
  workspaceId: InvoiceLinkCaller["workspaceIds"][number] | null;
};
type PrepareLinkedInvoiceFileOptions = {
  caller: InvoiceLinkCaller;
  file: InvoiceLinkFile;
  buildEInvoice: typeof buildLinkedEInvoice;
  renderInvoice: InvoicePdfRenderer;
};

/** Read the authorized document, release the transaction, then render before the final delivery gate. */
export const prepareLinkedInvoiceFile = async ({
  caller,
  file,
  buildEInvoice,
  renderInvoice,
}: PrepareLinkedInvoiceFileOptions): Promise<Result<
  PreparedInvoiceFile,
  HandlerError
> | null> => {
  const linked = await caller.scopedDb(
    async (tx) => await loadLinkedInvoiceData(tx, caller),
  );
  if (linked === null) {
    return null;
  }
  const { document } = linked;
  const unavailable = invoiceDocumentError(document);
  if (unavailable !== null) {
    return Result.err(unavailable);
  }
  const workspaceId = document.invoice.workspaceId;
  if (file === "pdf") {
    const pdf = await renderInvoiceDocumentPdf({
      loaded: document,
      ledger: linked.ledger,
      unreadableLogo: UNREADABLE_LOGO.omit,
      renderInvoice,
    });
    return pdf.map((body) => ({
      body,
      contentType: PDF_MIME_TYPE,
      fileName: invoicePdfFileName(document.invoice),
      workspaceId,
    }));
  }
  const eInvoice = await buildEInvoice(linked);
  if (eInvoice.isErr()) {
    return Result.err(eInvoice.error);
  }
  if (eInvoice.value === null) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "invoice_e_invoice_unavailable",
        message: "This invoice has no e-invoice file.",
      }),
    );
  }
  return Result.ok({
    body: eInvoice.value.body,
    contentType: eInvoice.value.contentType,
    fileName: eInvoice.value.fileName,
    workspaceId,
  });
};
