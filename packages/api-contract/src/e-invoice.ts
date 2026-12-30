import * as v from "valibot";

import { filePartDescriptorEntries } from "./file-parts";
import { deliveryEvidenceSchema } from "./signature";

/**
 * A structured invoice as its file states it. Amounts, quantities, rates and
 * codes are the source's own literals, never recomputed or reformatted; dates
 * are ISO calendar dates where the syntax writes them compactly. A value the
 * file does not state is null.
 */
const stated = v.nullable(v.string());

export const E_INVOICE_SYNTAXES = ["isdoc", "fatturaPA", "ubl", "cii"] as const;

export const E_INVOICE_DOCUMENT_TYPES = [
  "invoice",
  "creditNote",
  "debitNote",
  "advance",
  "other",
] as const;

/**
 * What a party identifier is; `scheme` keeps the source's own scheme code. A
 * party lists each identifier once: one the file states twice (as its VAT
 * number and as its electronic address) is listed under its kind.
 */
export const E_INVOICE_IDENTIFIER_KINDS = [
  "vat",
  "tax",
  "registration",
  "other",
] as const;

const partySchema = v.object({
  name: stated,
  identifiers: v.array(
    v.object({
      kind: v.picklist(E_INVOICE_IDENTIFIER_KINDS),
      scheme: stated,
      value: v.string(),
    }),
  ),
  /** Address lines in the source's order: street, city with postcode, country. */
  address: v.array(v.string()),
});

export const eInvoiceSchema = v.object({
  documentType: v.picklist(E_INVOICE_DOCUMENT_TYPES),
  /** The source's own type code, such as `380`, `TD01` or ISDOC `1`. */
  typeCode: stated,
  number: stated,
  /** Document-level references in source order. No link to a stored invoice is implied. */
  precedingInvoices: v.optional(
    v.array(v.object({ number: v.string(), issueDate: stated })),
  ),
  issueDate: stated,
  taxPointDate: stated,
  dueDate: stated,
  /** Term dates without a shared deadline or an association to a payment method. */
  paymentTermDates: v.optional(v.array(v.string())),
  currency: stated,
  seller: partySchema,
  buyer: partySchema,
  lines: v.array(
    v.object({
      id: stated,
      description: stated,
      quantity: stated,
      unitCode: stated,
      unitPrice: stated,
      /**
       * The quantity the unit price is for, with its unit code, when the file
       * states one (UBL BaseQuantity, CII BasisQuantity): 50 per 100 units.
       */
      priceBasis: v.nullable(
        v.object({ quantity: v.string(), unitCode: stated }),
      ),
      vatRate: stated,
      vatCategory: stated,
      netAmount: stated,
    }),
  ),
  /** Lines the file holds; more than `lines` when the preview was cut short. */
  lineCount: v.number(),
  /** Document scope only. Listed reasons describe the source adjustment, not a payment. */
  documentAdjustments: v.optional(
    v.array(
      v.object({
        kind: v.picklist(["allowance", "charge", "unspecified"]),
        amount: stated,
        reasons: v.array(v.string()),
      }),
    ),
  ),
  vatBreakdown: v.array(
    v.object({
      rate: stated,
      category: stated,
      taxableAmount: stated,
      taxAmount: stated,
      exemptionReason: stated,
    }),
  ),
  totals: v.object({
    lineNetTotal: v.optional(stated),
    allowanceTotal: v.optional(stated),
    chargeTotal: v.optional(stated),
    netAmount: stated,
    taxAmount: stated,
    grossAmount: stated,
    // ISDOC states the gross amount already claimed separately from deposits.
    alreadyClaimedGross: v.optional(stated),
    grossDifference: v.optional(stated),
    prepaidAmount: stated,
    payableAmount: stated,
  }),
  /** A shared remittance reference, independent of the listed payment methods. */
  settlementReference: v.optional(stated),
  payments: v.array(
    v.object({
      /** The source's payment means code (UNTDID 4461, FatturaPA `MP..`). */
      meansCode: stated,
      dueDate: stated,
      amount: stated,
      iban: stated,
      bic: stated,
      accountNumber: stated,
      bankCode: stated,
      reference: stated,
    }),
  ),
  notes: v.array(v.string()),
});

/** One file's invoices: an Italian batch carries several, other syntaxes one. */
export const eInvoicePreviewSchema = v.object({
  syntax: v.picklist(E_INVOICE_SYNTAXES),
  version: stated,
  invoices: v.array(eInvoiceSchema),
  /** Files the invoice embeds or packages, as parts of the stored file. */
  attachments: v.array(
    v.object({
      ...filePartDescriptorEntries,
      fileName: v.string(),
      description: stated,
    }),
  ),
});

export type EInvoice = v.InferOutput<typeof eInvoiceSchema>;
export type EInvoicePreview = v.InferOutput<typeof eInvoicePreviewSchema>;

/**
 * What an invoice reader shows for a file: the invoice it holds, or, for XML
 * that is not an invoice, the document's own markup, indented and bounded.
 */
export const xmlDocumentPreviewSchema = v.variant("type", [
  v.object({ type: v.literal("invoice"), invoice: eInvoicePreviewSchema }),
  v.object({
    type: v.literal("xml"),
    deliveryEvidence: v.optional(deliveryEvidenceSchema),
    text: v.string(),
    truncated: v.boolean(),
  }),
]);

export type XmlDocumentPreview = v.InferOutput<typeof xmlDocumentPreviewSchema>;
