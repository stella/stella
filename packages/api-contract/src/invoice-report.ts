import * as v from "valibot";

import {
  INVOICE_PAYMENT_METHODS,
  NUMBER_SERIES_DOCUMENT_TYPES,
} from "./billing";
import { moneySchema } from "./billing-money";

export const INVOICE_EXPORT_FORMATS = [
  "xlsx",
  "xlsx_lines",
  "xlsx_payments",
  "pohoda",
  "money_s3",
  "flexibee",
  "isdoc",
  "ubl",
  "peppol_sk",
  "ksef_fa3",
  "eso9",
  "ledes_1998b",
] as const;
export type InvoiceDownloadFormat = (typeof INVOICE_EXPORT_FORMATS)[number];

export const INVOICE_REPORT_FORMATS = [
  "none",
  "pohoda",
  "money_s3",
  "flexibee",
] as const;
export type InvoiceReportFormat = (typeof INVOICE_REPORT_FORMATS)[number];

/** Invoice selections requesting cash or card cannot be exported to XML. */
export const INVOICE_XML_FORMAT = {
  none: false,
  xlsx: false,
  xlsx_lines: false,
  xlsx_payments: false,
  eso9: false,
  ledes_1998b: false,
  pohoda: true,
  money_s3: true,
  flexibee: true,
  isdoc: true,
  ubl: true,
  peppol_sk: true,
  ksef_fa3: true,
} as const satisfies Record<
  InvoiceDownloadFormat | InvoiceReportFormat,
  boolean
>;

export const INVOICE_REPORT_QUERY = v.strictObject({
  month: v.pipe(
    v.string(),
    v.maxLength(7),
    v.regex(/^[1-9]\d{3}-(?:0[1-9]|1[0-2])$/u),
    v.description("Calendar month, YYYY-MM"),
  ),
  basis: v.pipe(
    v.picklist(["issue", "supply"]),
    v.description(
      "Select documents by issue or taxable supply date. Missing supply dates use issue date. Recorded payments use their payment date. Legacy settlements are grouped separately by record date.",
    ),
  ),
});
export type InvoiceReportQuery = v.InferOutput<typeof INVOICE_REPORT_QUERY>;

const reportGroup = v.object({
  sellerId: v.string(),
  sellerName: v.string(),
  currency: v.string(),
  issued: moneySchema,
  advances: moneySchema,
  credits: moneySchema,
  vat: moneySchema,
  received: moneySchema,
  refunded: moneySchema,
  outstanding: moneySchema,
  currentExcess: moneySchema,
  documents: v.array(
    v.object({
      id: v.string(),
      number: v.string(),
      documentType: v.picklist(NUMBER_SERIES_DOCUMENT_TYPES),
      issueDate: v.string(),
      taxableSupplyDate: v.nullable(v.string()),
      gross: moneySchema,
      vat: moneySchema,
      outstanding: moneySchema,
      currentExcess: moneySchema,
    }),
  ),
  legacySettlements: v.array(
    v.object({
      id: v.string(),
      invoiceId: v.string(),
      number: v.string(),
      recordDate: v.string(),
      amount: moneySchema,
    }),
  ),
  payments: v.array(
    v.object({
      id: v.string(),
      invoiceId: v.string(),
      number: v.string(),
      paidOn: v.string(),
      amount: moneySchema,
      method: v.picklist(INVOICE_PAYMENT_METHODS),
      reference: v.nullable(v.string()),
    }),
  ),
  vatBreakdown: v.array(
    v.object({
      rateBps: v.number(),
      treatment: v.string(),
      net: moneySchema,
      vat: moneySchema,
    }),
  ),
});

export const INVOICE_REPORT_SCHEMA = v.object({
  ...INVOICE_REPORT_QUERY.entries,
  revision: v.string(),
  groups: v.array(reportGroup),
});
export type InvoiceReport = v.InferInput<typeof INVOICE_REPORT_SCHEMA>;
export type InvoiceReportGroup = InvoiceReport["groups"][number];
