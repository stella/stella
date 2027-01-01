import { panic, Result } from "better-result";

import { advanceDeductionTotals } from "../advance-deduction";
import { invalidInput, type InvoicingResult } from "../errors";
import { normalizeIban } from "../iban";
import { resolvePaymentReference } from "../rf-reference";
import { invoiceTransferScheme } from "../transfer-scheme";
import type { InvoiceParty } from "../types";
import {
  amountText,
  checkXmlInvoices,
  countryCodeOf,
  effectiveVatRateBps,
  exportFileNamer,
  exportMattersOf,
  invoiceDescriptionOf,
  type InvoiceExportLine,
  type InvoiceExportRecord,
  PAYMENT_REQUEST_CODE,
  quantityText,
  variableSymbolOf,
  vatPercentText,
} from "./record";
import { outsideVat, vatCategoryOf } from "./ubl-vat";
import { el, text, XML_DECLARATION } from "./xml";

// UBL 2.1 following the European e-invoicing standard EN 16931 (CEN core
// invoice model). Invoices and advance invoices are `Invoice` documents; a
// credit note is a `CreditNote` with positive amounts that references the
// invoice it corrects. Element order follows the OASIS UBL 2.1 schemas.

const NS = {
  invoice: "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2",
  creditNote: "urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2",
  cac: "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2",
  cbc: "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
};

const CUSTOMIZATION_ID = "urn:cen.eu:en16931:2017";

export type UblSerializationOptions = {
  customizationId: string;
  profileId?: string;
  endpointScheme?: string;
  buyerReferenceFallback?: boolean;
  requireIban?: boolean;
  paymentMeansCode?: "30" | "58";
  exemptionReasonCodes?: boolean;
  /** Peppol BIS carries the due date at document level only (BT-9). */
  omitPaymentDueDate?: boolean;
};

const EXEMPTION_REASON: Partial<Record<string, string>> = {
  E: "Exempt from VAT",
  AE: "Reverse charge",
  O: "Not subject to VAT",
};

/** UN/ECE Recommendation 20 unit: hours for time, otherwise "one". */
const unitCodeOf = (unit: string | null): string =>
  unit !== null && /^(h|hod|hours?)$/iu.test(unit.trim()) ? "HUR" : "C62";

type TaxCategoryOptions = {
  name: "cac:TaxCategory" | "cac:ClassifiedTaxCategory";
  category: string;
  vatRateBps: number;
  withReason: boolean;
  exemptionReason?: string | null;
  exemptionReasonCodes?: boolean;
};

const taxCategory = ({
  name,
  category,
  vatRateBps,
  withReason,
  exemptionReason = null,
  exemptionReasonCodes = false,
}: TaxCategoryOptions): string => {
  let reasonCode = "";
  if (withReason && exemptionReasonCodes && category === "AE") {
    reasonCode = text("cbc:TaxExemptionReasonCode", "VATEX-EU-AE");
  } else if (withReason && exemptionReasonCodes && category === "O") {
    reasonCode = text("cbc:TaxExemptionReasonCode", "VATEX-EU-O");
  }
  let reason = "";
  if (withReason && category === "E") {
    reason = text(
      "cbc:TaxExemptionReason",
      exemptionReason?.trim() || EXEMPTION_REASON["E"],
    );
  } else if (withReason) {
    reason = text("cbc:TaxExemptionReason", EXEMPTION_REASON[category]);
  }
  return el(name, [
    text("cbc:ID", category),
    category === "O" ? "" : text("cbc:Percent", vatPercentText(vatRateBps)),
    reasonCode,
    reason,
    el("cac:TaxScheme", text("cbc:ID", "VAT")),
  ]);
};

const party = (
  subject: InvoiceParty,
  options: {
    endpointScheme: UblSerializationOptions["endpointScheme"];
    omitVatIds: boolean;
  },
): string => {
  const country = countryCodeOf(subject.country);
  return el("cac:Party", [
    options.endpointScheme
      ? text("cbc:EndpointID", subject.taxId, {
          schemeID: options.endpointScheme,
        })
      : "",
    el("cac:PartyName", text("cbc:Name", subject.name)),
    el("cac:PostalAddress", [
      text("cbc:StreetName", subject.addressLine1),
      text("cbc:AdditionalStreetName", subject.addressLine2),
      text("cbc:CityName", subject.city),
      text("cbc:PostalZone", subject.postalCode),
      el("cac:Country", text("cbc:IdentificationCode", country)),
    ]),
    subject.vatId && !options.omitVatIds
      ? el("cac:PartyTaxScheme", [
          text("cbc:CompanyID", subject.vatId),
          el("cac:TaxScheme", text("cbc:ID", "VAT")),
        ])
      : "",
    el("cac:PartyLegalEntity", [
      text("cbc:RegistrationName", subject.name),
      text("cbc:CompanyID", subject.registrationNumber),
    ]),
  ]);
};

type Mode = "invoice" | "creditNote";

type LineOptions = {
  item: InvoiceExportLine;
  index: number;
  currency: string;
  mode: Mode;
  serialization: UblSerializationOptions;
};

const line = ({
  item,
  index,
  currency,
  mode,
  serialization,
}: LineOptions): string => {
  const amount = (value: number) =>
    text(
      "cbc:LineExtensionAmount",
      amountText(mode === "creditNote" ? Math.abs(value) : value, currency),
      { currencyID: currency },
    );
  // EN 16931 forbids a negative price; a negative invoice line (a discount)
  // carries a negative quantity at the positive price instead.
  const net =
    mode === "creditNote" ? Math.abs(item.netAmountMinor) : item.netAmountMinor;
  const unitPrice = Math.abs(item.unitPriceMinor ?? item.netAmountMinor);
  const quantity = quantityText(item.quantity).replace(/^-/u, "");
  const signedQuantity = net < 0 ? `-${quantity}` : quantity;
  const category = vatCategoryOf(item.vatTreatment, effectiveVatRateBps(item));
  const lineName =
    mode === "creditNote" ? "cac:CreditNoteLine" : "cac:InvoiceLine";
  const quantityName =
    mode === "creditNote" ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity";
  return el(lineName, [
    text("cbc:ID", String(index + 1)),
    text(quantityName, signedQuantity, { unitCode: unitCodeOf(item.unit) }),
    amount(item.netAmountMinor),
    item.date
      ? el("cac:InvoicePeriod", [
          text("cbc:StartDate", item.date),
          text("cbc:EndDate", item.date),
        ])
      : "",
    el("cac:Item", [
      text("cbc:Name", Array.from(item.description).slice(0, 100).join("")),
      taxCategory({
        name: "cac:ClassifiedTaxCategory",
        category,
        vatRateBps: effectiveVatRateBps(item),
        withReason: false,
        exemptionReason: item.exemptionReason,
        exemptionReasonCodes: serialization.exemptionReasonCodes ?? false,
      }),
    ]),
    el(
      "cac:Price",
      text("cbc:PriceAmount", amountText(unitPrice, currency), {
        currencyID: currency,
      }),
    ),
  ]);
};

/**
 * Resolves the payment reference (`cbc:PaymentID`) for UBL: ZBP uses the
 * invoice number, EPC uses ISO 11649 `RF` creditor references when derivable
 * (via `resolvePaymentReference`), and domestic CZ/SK keep variable symbols.
 */
const paymentIdOf = (
  record: InvoiceExportRecord,
  options: UblSerializationOptions,
) => {
  const iban = record.seller.iban && normalizeIban(record.seller.iban);
  if (iban && options.customizationId === CUSTOMIZATION_ID) {
    const scheme = invoiceTransferScheme({ iban, currency: record.currency });
    if (scheme === "zbp" || scheme === "epc") {
      const resolved = resolvePaymentReference({
        invoiceNumber: record.number,
        reference: record.reference,
        transferScheme: scheme,
      });
      return resolved.kind === "rf_reference" ? resolved.value : record.number;
    }
  }
  return variableSymbolOf(record);
};

const financialInstitutionBranchId = (seller: InvoiceExportRecord["seller"]) =>
  seller.iban
    ? seller.bic
    : (seller.sortCode ?? seller.routingNumber ?? seller.bic);

const transferPayment = (
  record: InvoiceExportRecord,
  options: UblSerializationOptions,
) => {
  if (
    record.documentType === "credit_note" ||
    (!record.seller.iban &&
      (options.requireIban || !record.seller.accountNumber))
  ) {
    return "";
  }
  const branchId = financialInstitutionBranchId(record.seller);
  const bankName = !options.requireIban ? record.seller.bankName : undefined;
  const branch =
    branchId || bankName
      ? el("cac:FinancialInstitutionBranch", [
          branchId ? text("cbc:ID", branchId) : "",
          bankName
            ? el("cac:FinancialInstitution", text("cbc:Name", bankName))
            : "",
        ])
      : "";
  return el("cac:PaymentMeans", [
    text("cbc:PaymentMeansCode", options.paymentMeansCode ?? "30"),
    options.omitPaymentDueDate
      ? ""
      : text("cbc:PaymentDueDate", record.dueDate),
    text("cbc:PaymentID", paymentIdOf(record, options)),
    el("cac:PayeeFinancialAccount", [
      text("cbc:ID", record.seller.iban ?? record.seller.accountNumber),
      branch,
    ]),
  ]);
};

const document = (
  record: InvoiceExportRecord,
  options: UblSerializationOptions,
): string => {
  const mode: Mode =
    record.documentType === "credit_note" ? "creditNote" : "invoice";
  const { currency } = record;
  // BR-O-02 excludes both parties' VAT IDs in every UBL profile.
  const partyOptions = {
    endpointScheme: options.endpointScheme,
    omitVatIds: record.lines.some(outsideVat),
  };
  const sign = mode === "creditNote" ? -1 : 1;
  const money = (name: string, value: number) =>
    text(name, amountText(sign * value, currency), { currencyID: currency });
  const totals = record.totals;
  const subtotals = new Map<
    string,
    {
      category: string;
      vatRateBps: number;
      base: number;
      vat: number;
      exemptionReason: string | null;
    }
  >();
  for (const item of record.lines) {
    const rateBps = effectiveVatRateBps(item);
    const category = vatCategoryOf(item.vatTreatment, rateBps);
    const key = `${category}:${rateBps}`;
    const current = subtotals.get(key) ?? {
      category,
      vatRateBps: rateBps,
      base: 0,
      vat: 0,
      exemptionReason: item.exemptionReason ?? null,
    };
    current.base += item.netAmountMinor;
    current.vat += item.vatAmountMinor;
    subtotals.set(key, current);
  }
  // A paid advance a final invoice deducts is a document-level allowance in
  // the advance's own VAT category, so the breakdown taxes the lines less
  // what the advance already taxed (EN 16931 BR-CO-13, BR-S-08) and the
  // amount due is the remainder (BR-CO-15). The calculation refuses a
  // deduction outside the lines' own buckets, so every category exists here.
  const allowances = record.advanceDeductions.map((deduction) => {
    const vatRateBps = effectiveVatRateBps(deduction);
    const category = vatCategoryOf(deduction.vatTreatment, vatRateBps);
    const subtotal = subtotals.get(`${category}:${vatRateBps}`);
    if (subtotal === undefined) {
      return panic("An advance deduction has no VAT breakdown of its own");
    }
    subtotal.base -= deduction.netAmountMinor;
    subtotal.vat -= deduction.vatAmountMinor;
    return el("cac:AllowanceCharge", [
      text("cbc:ChargeIndicator", "false"),
      text(
        "cbc:AllowanceChargeReason",
        `Paid advance invoice ${deduction.advanceNumber}`,
      ),
      money("cbc:Amount", deduction.netAmountMinor),
      taxCategory({
        name: "cac:TaxCategory",
        category,
        vatRateBps,
        withReason: false,
      }),
    ]);
  });
  const advances = new Map(
    record.advanceDeductions.map((deduction) => [
      deduction.advanceNumber,
      deduction.advanceIssueDate,
    ]),
  );
  const { netAmountMinor: allowanceTotal } = advanceDeductionTotals(
    record.advanceDeductions,
  );
  const lineExtension = record.lines.reduce(
    (sum, item) => sum + item.netAmountMinor,
    0,
  );
  const request = record.paymentInstruction;
  const payment = request
    ? el(
        "cac:PaymentMeans",
        text("cbc:PaymentMeansCode", PAYMENT_REQUEST_CODE[request]),
      )
    : transferPayment(record, options);
  const body = [
    text("cbc:CustomizationID", options.customizationId),
    text("cbc:ProfileID", options.profileId),
    text("cbc:ID", record.number),
    text("cbc:IssueDate", record.issueDate),
    // The two schemas place the tax point date differently.
    ...(mode === "invoice"
      ? [
          text("cbc:DueDate", record.dueDate),
          text(
            "cbc:InvoiceTypeCode",
            record.documentType === "advance" ? "386" : "380",
          ),
          text(
            "cbc:Note",
            request ? record.notes : invoiceDescriptionOf(record),
          ),
          record.documentType === "advance"
            ? ""
            : text("cbc:TaxPointDate", record.taxableSupplyDate),
        ]
      : [
          text("cbc:TaxPointDate", record.taxableSupplyDate),
          text("cbc:CreditNoteTypeCode", "381"),
          text("cbc:Note", invoiceDescriptionOf(record)),
        ]),
    text("cbc:DocumentCurrencyCode", currency),
    text(
      "cbc:BuyerReference",
      request
        ? record.reference
        : (record.reference ??
            (exportMattersOf(record)
              .flatMap((matter) => matter.reference ?? [])
              .join(", ") ||
              (options.buyerReferenceFallback ? record.number : null))),
    ),
    record.originalNumber
      ? el(
          "cac:BillingReference",
          el("cac:InvoiceDocumentReference", [
            text("cbc:ID", record.originalNumber),
            text("cbc:IssueDate", record.originalIssueDate),
          ]),
        )
      : "",
    // BG-3: each deducted advance is a preceding invoice the final one names.
    ...[...advances].map(([number, issueDate]) =>
      el(
        "cac:BillingReference",
        el("cac:InvoiceDocumentReference", [
          text("cbc:ID", number),
          text("cbc:IssueDate", issueDate),
        ]),
      ),
    ),
    el("cac:AccountingSupplierParty", party(record.seller, partyOptions)),
    el("cac:AccountingCustomerParty", party(record.buyer, partyOptions)),
    payment,
    ...allowances,
    el("cac:TaxTotal", [
      money("cbc:TaxAmount", totals.vatAmountMinor),
      ...[...subtotals.values()].map((subtotal) =>
        el("cac:TaxSubtotal", [
          money("cbc:TaxableAmount", subtotal.base),
          money("cbc:TaxAmount", subtotal.vat),
          taxCategory({
            name: "cac:TaxCategory",
            category: subtotal.category,
            vatRateBps: subtotal.vatRateBps,
            withReason: true,
            exemptionReason: subtotal.exemptionReason,
            exemptionReasonCodes: options.exemptionReasonCodes ?? false,
          }),
        ]),
      ),
    ]),
    el("cac:LegalMonetaryTotal", [
      money("cbc:LineExtensionAmount", lineExtension),
      money("cbc:TaxExclusiveAmount", totals.netAmountMinor),
      money("cbc:TaxInclusiveAmount", totals.grossAmountMinor),
      allowances.length === 0
        ? ""
        : money("cbc:AllowanceTotalAmount", allowanceTotal),
      money("cbc:PayableAmount", totals.grossAmountMinor),
    ]),
    ...record.lines.map((item, index) =>
      line({ item, index, currency, mode, serialization: options }),
    ),
  ];
  const root = mode === "creditNote" ? "CreditNote" : "Invoice";
  return `${XML_DECLARATION}${el(root, body, {
    xmlns: mode === "creditNote" ? NS.creditNote : NS.invoice,
    "xmlns:cac": NS.cac,
    "xmlns:cbc": NS.cbc,
  })}\n`;
};

/** One UBL (EN 16931) document per invoice, keyed by file name. */
export const buildUblFiles = (
  records: readonly InvoiceExportRecord[],
): InvoicingResult<{ fileName: string; content: string }[]> => {
  const batch = checkXmlInvoices("ubl", records);
  if (batch.isErr()) {
    return Result.err(batch.error);
  }
  // EN 16931 requires both parties' country codes (BR-09, BR-11).
  for (const record of records) {
    for (const [role, subject] of [
      ["seller", record.seller],
      ["buyer", record.buyer],
    ] as const) {
      if (countryCodeOf(subject.country) === null) {
        return invalidInput(
          `Invoice ${record.number} has no two-letter country code for the ${role}; EN 16931 requires one`,
        );
      }
    }
  }
  return Result.ok(
    serializeUblFiles(records, { customizationId: CUSTOMIZATION_ID }),
  );
};

/** Serialize validated records for the selected UBL profile. */
export const serializeUblFiles = (
  records: readonly InvoiceExportRecord[],
  options: UblSerializationOptions,
): { fileName: string; content: string }[] => {
  const fileName = exportFileNamer("xml");
  return records.map((record) => ({
    fileName: fileName(record.number),
    content: document(record, options),
  }));
};
