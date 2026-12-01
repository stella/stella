import type { NUMBER_SERIES_DOCUMENT_TYPES } from "@stll/api-contract";

import type { TranslationKey } from "@/i18n/types";

export type InvoiceDocumentType = (typeof NUMBER_SERIES_DOCUMENT_TYPES)[number];

/** The name of each kind of billing document, wherever one is labelled. */
export const INVOICE_DOCUMENT_TYPE_LABELS = {
  invoice: "billing.numberSeries.invoice",
  advance: "billing.numberSeries.advance",
  credit_note: "billing.numberSeries.creditNote",
} as const satisfies Record<InvoiceDocumentType, TranslationKey>;
