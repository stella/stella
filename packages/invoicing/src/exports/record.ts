import { panic, Result } from "better-result";

import { normalizeCountry } from "@stll/agent-input/country";
import type { InvoicePaymentInstruction } from "@stll/api-contract/billing";
import {
  INVOICE_XML_FORMAT,
  type InvoiceXmlFormat,
  invoiceXmlMethodRestriction,
  type InvoiceXmlRefusalReason,
} from "@stll/api-contract/invoice-report";
import { cents, type CentsAmount, toMajorUnitsText } from "@stll/money";

import { invalidInput } from "../errors";
import type {
  InvoiceAdvanceDeduction,
  InvoiceDocumentType,
  InvoiceParty,
  InvoiceTotals,
  VatTreatment,
} from "../types";
import { outsideVat } from "./ubl-vat";
import { xmlIdentifierFits } from "./xml";

/** Where an exported line came from, so e-billing formats can type it. */
export type InvoiceExportLineSource = "manual" | "time_entry" | "expense";

export type InvoiceExportMatter = {
  id: string;
  name: string;
  reference: string | null;
};

/**
 * One invoice line as an export file carries it. Amounts are signed minor
 * units: a credit note's lines are negative.
 */
export type InvoiceExportLine = {
  matter: InvoiceExportMatter;
  position: number;
  description: string;
  /** Decimal string, as stored (`numeric(18, 4)`); null on a legacy total. */
  quantity: string | null;
  unit: string | null;
  unitPriceMinor: CentsAmount | null;
  netAmountMinor: CentsAmount;
  vatAmountMinor: CentsAmount;
  grossAmountMinor: CentsAmount;
  vatRateBps: number;
  vatTreatment: VatTreatment;
  /** The statutory basis stored for an exempt supply. */
  exemptionReason: string | null;
  source: InvoiceExportLineSource;
  /** The day the work was done or the expense incurred, `YYYY-MM-DD`. */
  date: string | null;
  timekeeper: { id: string; name: string } | null;
  taskCode: string | null;
  activityCode: string | null;
  expenseCode: string | null;
};

export type InvoiceExportSeller = InvoiceParty & {
  iban?: string;
  bic?: string;
  accountNumber?: string;
  sortCode?: string;
  routingNumber?: string;
  bankName?: string;
  /** The currency the seller keeps its books in. */
  homeCurrency: string;
};

/**
 * A paid advance a final invoice takes off, one row per VAT bucket of the
 * advance. Amounts are non-negative; `totals` already subtracts them.
 */
export type InvoiceExportAdvanceDeduction = InvoiceAdvanceDeduction;

/** One issued invoice, advance invoice or credit note, ready to serialize. */
export type InvoiceExportRecord = {
  id: string;
  number: string;
  documentType: InvoiceDocumentType;
  originalNumber: string | null;
  originalIssueDate: string | null;
  status: "finalized" | "sent" | "paid" | "void";
  issueDate: string;
  taxableSupplyDate: string | null;
  dueDate: string | null;
  /** Absent or null keeps the document's usual seller payment details. */
  paymentInstruction?: InvoicePaymentInstruction | null;
  /** `YYYY-MM-DD` of the payment, when the invoice is paid. */
  paidDate: string | null;
  currency: string;
  /** Buyer reference (UBL BT-10), independent of the remittance details. */
  reference: string | null;
  notes: string | null;
  scope:
    | { type: "matter"; matter: InvoiceExportMatter }
    | {
        type: "client";
        clientId: string;
        matters: readonly InvoiceExportMatter[];
      };
  seller: InvoiceExportSeller;
  buyer: InvoiceParty;
  lines: InvoiceExportLine[];
  /** Empty on every document but a final invoice that deducts advances. */
  advanceDeductions: InvoiceExportAdvanceDeduction[];
  /** The lines minus the advance deductions, per VAT bucket. */
  totals: InvoiceTotals;
};

// ISDOC 6.0.2 and UBL EN 16931 use the same UNCL 4461 codes for these requests.
export const PAYMENT_REQUEST_CODE = {
  cash: "10",
  card: "48",
} as const satisfies Record<InvoicePaymentInstruction, string>;

const POHODA_NUMBER_LENGTH = 32;
const MONEY_NUMBER_LENGTH = 10;
const MONEY_ORIGINAL_NUMBER_LENGTH = 50;

const fitsNumber = (number: string, limit: number) =>
  xmlIdentifierFits(number) && Array.from(number).length <= limit;

const refusalMessage = {
  company_method:
    "A cash or card request needs a verified payment method in the company’s ABRA Flexi list.",
  slovak_invoice:
    "This Slovak Peppol export supports only euro invoices between Slovak sellers and buyers.",
  vat_mix:
    "UBL cannot combine a line outside the scope of VAT with other VAT categories. Choose ISDOC if available, download the PDF, or bill the item separately.",
  seller_registration:
    "An invoice outside the scope of VAT needs a seller registration number in UBL.",
  reference:
    "This format cannot preserve the invoice reference separately from the payment details.",
  number: "This format cannot preserve the invoice number.",
} as const satisfies Record<InvoiceXmlRefusalReason, string>;

type XmlDocument = Pick<
  InvoiceExportRecord,
  "paymentInstruction" | "number" | "originalNumber" | "reference"
> & {
  lines: readonly Pick<InvoiceExportLine, "vatTreatment" | "vatRateBps">[];
  seller: { registrationNumber?: string | null };
};

// FA(3) P_2 and DodatkowyOpis/Wartosc use TZnakowy, an XML token.
const fitsKsefToken = (value: string) =>
  Array.from(value).length <= 256 && !/(?:^ | $| {2}|[\t\n])/u.test(value);

const conflictOf = (
  format: InvoiceXmlFormat,
  {
    paymentInstruction: request,
    reference,
    number,
    originalNumber,
    lines,
    seller,
  }: XmlDocument,
): InvoiceXmlRefusalReason | null => {
  // EN 16931 BR-O-11/12 prohibit mixed breakdowns. BR-O-02 excludes VAT
  // identifiers, so the seller needs its legal identifier for BR-CO-26.
  if (format === "ubl" && lines.some(outsideVat)) {
    if (!lines.every(outsideVat)) {
      return "vat_mix";
    }
    if (!xmlIdentifierFits(seller.registrationNumber ?? "")) {
      return "seller_registration";
    }
  }
  // A truncated number can identify a different invoice in the same file.
  // Check ordinary documents and the original named by a credit note too.
  if (format === "pohoda" || format === "money_s3") {
    const pohoda = format === "pohoda";
    if (
      !fitsNumber(
        number,
        pohoda ? POHODA_NUMBER_LENGTH : MONEY_NUMBER_LENGTH,
      ) ||
      (originalNumber !== null &&
        !fitsNumber(
          originalNumber,
          pohoda ? POHODA_NUMBER_LENGTH : MONEY_ORIGINAL_NUMBER_LENGTH,
        ))
    ) {
      return "number";
    }
  }
  if (!request) {
    return null;
  }
  const restriction = invoiceXmlMethodRestriction(format);
  if (restriction !== null) {
    return restriction;
  }
  if (
    !xmlIdentifierFits(number) ||
    (format === "ksef_fa3" && !fitsKsefToken(number))
  ) {
    return "number";
  }
  // An ISDOC ReferenceNumber is an official registry identifier. Neither
  // that nor a transfer's variable symbol stands for an invoice reference.
  if (
    reference !== null &&
    reference !== "" &&
    (INVOICE_XML_FORMAT[format] !== "method_and_reference" ||
      !xmlIdentifierFits(reference) ||
      (format === "ksef_fa3" && !fitsKsefToken(reference)))
  ) {
    return "reference";
  }
  return null;
};

/** Keep selection order and distinct documents that share a printed number. */
export const invoiceXmlExportConflicts = <T extends XmlDocument>(
  format: InvoiceXmlFormat,
  documents: readonly T[],
) =>
  documents.flatMap((document) => {
    const reason = conflictOf(format, document);
    return reason === null ? [] : [{ document, reason }];
  });

/** Refuse the entire selection before any writer starts a file. */
export const checkXmlInvoices = (
  format: InvoiceXmlFormat,
  records: readonly InvoiceExportRecord[],
) => {
  const first = records.at(0);
  if (!first) {
    return invalidInput("There are no issued invoices to export");
  }
  const conflict = invoiceXmlExportConflicts(format, records).at(0);
  if (conflict) {
    return invalidInput(refusalMessage[conflict.reason]);
  }
  return Result.ok(first);
};

/** Participating matters; the invoice's client scope never substitutes an anchor. */
export const exportMattersOf = ({
  scope,
}: Pick<InvoiceExportRecord, "scope">): readonly InvoiceExportMatter[] => {
  switch (scope.type) {
    case "matter":
      return [scope.matter];
    case "client":
      return scope.matters;
    default: {
      scope satisfies never;
      return panic("Unknown invoice export scope");
    }
  }
};

/**
 * A stored amount as the plain decimal an accounting file carries: a point,
 * no grouping, the currency's own number of decimals.
 */
export const amountText = (amountMinor: number, currency: string): string =>
  toMajorUnitsText({ amountCents: cents(amountMinor), currency });

/** `numeric(18, 4)` text without trailing zeros: "1.5000" reads "1.5". */
export const quantityText = (quantity: string | null): string => {
  if (quantity === null) {
    return "1";
  }
  let trimmed = quantity;
  if (trimmed.includes(".")) {
    while (trimmed.endsWith("0")) {
      trimmed = trimmed.slice(0, -1);
    }
    if (trimmed.endsWith(".")) {
      trimmed = trimmed.slice(0, -1);
    }
  }
  return trimmed === "" || trimmed === "-0" ? "0" : trimmed;
};

/**
 * The rate VAT is charged at on a line: only domestic VAT charges any, so an
 * exempt, reverse-charge, out-of-scope or non-payer line reads 0 whatever
 * rate it stores.
 */
export const effectiveVatRateBps = (
  line: Pick<InvoiceExportLine, "vatRateBps" | "vatTreatment">,
): number => (line.vatTreatment === "domestic_vat" ? line.vatRateBps : 0);

/** The VAT rate as a whole or decimal percent: 2100 bps reads "21". */
export const vatPercentText = (vatRateBps: number): string =>
  String(vatRateBps / 100);

/**
 * The variable symbol Czech bank payments match on: the reference when it is
 * already one (1–10 digits), else the invoice number's digits when they fit.
 */
export const variableSymbolOf = (
  record: Pick<InvoiceExportRecord, "number" | "reference">,
): string | null => {
  if (record.reference !== null && /^\d{1,10}$/u.test(record.reference)) {
    return record.reference;
  }
  const digits = record.number.replace(/\D/gu, "").replace(/^0+(?=\d)/u, "");
  return digits.length >= 1 && digits.length <= 10 ? digits : null;
};

/** The text that describes the invoice as a whole, if any. */
export const invoiceDescriptionOf = (
  record: Pick<InvoiceExportRecord, "reference" | "notes">,
): string | null => {
  const text = record.notes?.trim() || record.reference?.trim() || "";
  return text === "" ? null : text;
};

/**
 * A Czech domestic account number split into account and bank code:
 * "19-2000145399/0800" reads `{ account: "19-2000145399", bankCode: "0800" }`.
 */
export const splitCzechAccountNumber = (
  accountNumber: string | undefined,
): { account: string; bankCode: string } | null => {
  const match = accountNumber
    ?.replace(/\s/gu, "")
    .match(/^((?:\d{1,6}-)?\d{2,10})\/(\d{4})$/u);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  return { account: match[1], bankCode: match[2] };
};

/** Resolve the same address spellings accepted at issue. */
export const countryCodeOf = (country: string | undefined): string | null => {
  const code = normalizeCountry(country ?? "", { spelling: "alpha-2" });
  return code.ok ? code.value.alpha2 : null;
};

/** Text clipped to a field's maximum length, by code point. */
export const clip = (value: string, maxLength: number): string => {
  const chars = Array.from(value);
  return chars.length <= maxLength ? value : chars.slice(0, maxLength).join("");
};

/** The address as one street line, as Czech accounting forms ask for it. */
export const streetOf = (party: InvoiceParty): string =>
  [party.addressLine1, party.addressLine2]
    .map((part) => part?.trim() ?? "")
    .filter((part) => part !== "")
    .join(", ");

/** VAT rate classes the Czech accounting programs bucket amounts into. */
export type CzechVatBand = "zero" | "reduced" | "secondReduced" | "basic";

/**
 * The band a rate belongs to under Czech VAT: 21 % basic; 12 % (2024 on) and
 * 15 % (before) reduced; 10 % the second reduced rate before 2024.
 */
export const czechVatBandOf = (vatRateBps: number): CzechVatBand => {
  if (vatRateBps <= 0) {
    return "zero";
  }
  if (vatRateBps >= 2000) {
    return "basic";
  }
  if (vatRateBps <= 1000) {
    return "secondReduced";
  }
  return "reduced";
};

/**
 * A file name per invoice number, unique within one export. Numbers that
 * sanitise to the same name (FV/1 and FV_1), or differ only in case, get a
 * numeric suffix instead of overwriting each other in the archive.
 */
export const exportFileNamer = (extension: string) => {
  const taken = new Set<string>();
  return (number: string): string => {
    const base = number.replace(/[^\w.-]/gu, "_");
    let name = `${base}.${extension}`;
    for (let suffix = 2; taken.has(name.toLowerCase()); suffix += 1) {
      name = `${base}-${String(suffix)}.${extension}`;
    }
    taken.add(name.toLowerCase());
    return name;
  };
};
