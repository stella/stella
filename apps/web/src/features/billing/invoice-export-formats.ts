import {
  type INVOICE_XML_FORMAT,
  INVOICE_XML_REVIEW_ACCEPT,
  type InvoiceDownloadFormat,
  invoiceXmlMethodRestriction,
  isInvoiceXmlFormat,
} from "@stll/api-contract/invoice-report";

import type { TranslationKey } from "@/i18n/types";

// Product and standard names read the same in every language.
export const PRODUCT_NAMES = {
  pohoda: "POHODA (XML)",
  money_s3: "Money S3 (XML)",
  flexibee: "ABRA Flexi (XML)",
  ledes_1998b: "LEDES 1998B",
  ubl: "UBL 2.1 (EN 16931)",
} as const;

type FormatLabel = TranslationKey | { name: string };

export const FORMAT_GROUPS = [
  {
    labelKey: "billing.invoices.export.spreadsheets",
    formats: [
      ["xlsx", "billing.invoices.export.xlsx"],
      ["xlsx_lines", "billing.invoices.export.xlsxLines"],
      ["xlsx_payments", "billing.invoices.export.xlsxPayments"],
      ["eso9", "billing.invoices.export.eso9"],
    ],
  },
  {
    labelKey: "billing.invoices.export.accounting",
    formats: [
      ["pohoda", { name: PRODUCT_NAMES.pohoda }],
      ["money_s3", { name: PRODUCT_NAMES.money_s3 }],
      ["flexibee", { name: PRODUCT_NAMES.flexibee }],
      ["isdoc", "billing.invoices.export.isdoc"],
    ],
  },
  {
    labelKey: "billing.invoices.export.eBilling",
    formats: [
      ["ubl", { name: PRODUCT_NAMES.ubl }],
      ["peppol_sk", "billing.invoices.export.peppolSk"],
      ["ksef_fa3", "billing.invoices.export.ksefFa3"],
      ["ledes_1998b", { name: PRODUCT_NAMES.ledes_1998b }],
    ],
  },
] as const satisfies readonly {
  labelKey: TranslationKey;
  formats: readonly (readonly [InvoiceDownloadFormat, FormatLabel])[];
}[];

// Every format the endpoint accepts has an entry in the menu.
true satisfies Exclude<
  InvoiceDownloadFormat,
  (typeof FORMAT_GROUPS)[number]["formats"][number][0]
> extends never
  ? true
  : never;

export const invoiceExportAccept = (format: keyof typeof INVOICE_XML_FORMAT) =>
  isInvoiceXmlFormat(format) ? INVOICE_XML_REVIEW_ACCEPT : "application/json";

export const UNAVAILABLE_XML_LABELS = FORMAT_GROUPS.flatMap(({ formats }) =>
  formats
    .filter(([name]) => invoiceXmlMethodRestriction(name) !== null)
    .map(([, label]) => label),
);
