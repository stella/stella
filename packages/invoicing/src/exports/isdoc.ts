import { Result } from "better-result";

import { invalidInput, type InvoicingResult } from "../errors";
import { centsFromBigInt, lineVatMinor } from "../invoice-document";
import type { InvoiceDocumentType, InvoiceParty } from "../types";
import {
  amountText,
  checkXmlInvoices,
  countryCodeOf,
  effectiveVatRateBps,
  exportFileNamer,
  invoiceDescriptionOf,
  type InvoiceExportRecord,
  PAYMENT_REQUEST_CODE,
  quantityText,
  splitCzechAccountNumber,
  streetOf,
  variableSymbolOf,
  vatPercentText,
} from "./record";
import { el, mandatoryText, text, XML_DECLARATION } from "./xml";

// ISDOC 6.0.2, the Czech e-invoice standard (http://isdoc.cz/namespace/2013).
// One document per file; accounting programs such as ABRA Gen, POHODA and
// Money import it directly. Element order follows the schema's sequences.

const NAMESPACE = "http://isdoc.cz/namespace/2013";

const DOCUMENT_TYPE: Record<InvoiceDocumentType, string> = {
  invoice: "1",
  credit_note: "2",
  // A non-tax advance request ("nedaňový zálohový list").
  advance: "4",
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const party = (subject: InvoiceParty): string =>
  el("Party", [
    el("PartyIdentification", mandatoryText("ID", subject.registrationNumber)),
    el("PartyName", mandatoryText("Name", subject.name)),
    el("PostalAddress", [
      mandatoryText("StreetName", streetOf(subject)),
      mandatoryText("BuildingNumber", ""),
      mandatoryText("CityName", subject.city),
      mandatoryText("PostalZone", subject.postalCode),
      el("Country", [
        mandatoryText("IdentificationCode", countryCodeOf(subject.country)),
        mandatoryText("Name", subject.country),
      ]),
    ]),
    subject.vatId
      ? el("PartyTaxScheme", [
          mandatoryText("CompanyID", subject.vatId),
          mandatoryText("TaxScheme", "VAT"),
        ])
      : "",
  ]);

type IsdocAmounts = {
  netAmountMinor: number;
  vatAmountMinor: number;
  grossAmountMinor: number;
};

type IsdocBand = {
  vatRateBps: number;
  /** What the lines charge in the band. */
  full: IsdocAmounts;
  /** What deducted tax advances already taxed in the band. */
  claimed: IsdocAmounts;
};

const emptyAmounts = (): IsdocAmounts => ({
  netAmountMinor: 0,
  vatAmountMinor: 0,
  grossAmountMinor: 0,
});

const addAmounts = (target: IsdocAmounts, amounts: IsdocAmounts) => {
  target.netAmountMinor += amounts.netAmountMinor;
  target.vatAmountMinor += amounts.vatAmountMinor;
  target.grossAmountMinor += amounts.grossAmountMinor;
};

const paymentMeans = (record: InvoiceExportRecord) => {
  const request = record.paymentInstruction;
  if (!request && (record.documentType === "credit_note" || !record.dueDate)) {
    return "";
  }
  const account = splitCzechAccountNumber(record.seller.accountNumber);
  return el(
    "PaymentMeans",
    el("Payment", [
      // PaidAmount is the requested sum at issue, independent of later receipts.
      mandatoryText(
        "PaidAmount",
        amountText(record.totals.grossAmountMinor, record.currency),
      ),
      mandatoryText(
        "PaymentMeansCode",
        request ? PAYMENT_REQUEST_CODE[request] : "42",
      ),
      request
        ? ""
        : el("Details", [
            mandatoryText("PaymentDueDate", record.dueDate),
            mandatoryText("ID", account?.account),
            mandatoryText("BankCode", account?.bankCode),
            mandatoryText("Name", ""),
            mandatoryText("IBAN", record.seller.iban),
            mandatoryText("BIC", record.seller.bic),
            text("VariableSymbol", variableSymbolOf(record)),
          ]),
    ]),
  );
};

const document = (record: InvoiceExportRecord): InvoicingResult<string> => {
  const { currency } = record;
  const amount = (value: number) => amountText(value, currency);
  const vatPayer = Boolean(record.seller.vatId);
  const original =
    record.documentType === "credit_note" && record.originalNumber !== null
      ? record.originalNumber
      : null;
  const lines: string[] = [];
  for (const [index, line] of record.lines.entries()) {
    const unitNet = line.unitPriceMinor ?? line.netAmountMinor;
    const rate = effectiveVatRateBps(line);
    if (
      !Number.isSafeInteger(unitNet) ||
      !Number.isSafeInteger(rate) ||
      rate < 0
    ) {
      return invalidInput(
        "ISDOC requires an integer unit price and a non-negative rate in basis points",
      );
    }
    const net = BigInt(unitNet);
    const unitGross = net + lineVatMinor(net, rate);
    // A fractional quantity can keep the line in range even if one unit is not.
    if (
      unitGross > Number.MAX_SAFE_INTEGER ||
      unitGross < Number.MIN_SAFE_INTEGER
    ) {
      return invalidInput("ISDOC gross unit price exceeds the supported range");
    }
    const invoiceLine = el("InvoiceLine", [
      mandatoryText("ID", String(index + 1)),
      original
        ? el("OriginalDocumentReference", mandatoryText("LineID", ""), {
            ref: "original",
          })
        : "",
      mandatoryText("InvoicedQuantity", quantityText(line.quantity), {
        unitCode: line.unit ?? "",
      }),
      mandatoryText("LineExtensionAmount", amount(line.netAmountMinor)),
      mandatoryText(
        "LineExtensionAmountTaxInclusive",
        amount(line.grossAmountMinor),
      ),
      mandatoryText("LineExtensionTaxAmount", amount(line.vatAmountMinor)),
      mandatoryText("UnitPrice", amount(unitNet)),
      mandatoryText(
        "UnitPriceTaxInclusive",
        amount(centsFromBigInt(unitGross)),
      ),
      el("ClassifiedTaxCategory", [
        mandatoryText("Percent", vatPercentText(rate)),
        mandatoryText("VATCalculationMethod", "0"),
        mandatoryText(
          "VATApplicable",
          String(vatPayer && line.vatTreatment !== "not_vat_payer"),
        ),
      ]),
      el("Item", mandatoryText("Description", line.description)),
    ]);
    lines.push(invoiceLine);
  }
  // One subtotal per rate the lines are charged at, so a reverse-charge or
  // exempt line sits in the 0 % band its line states, not its stored rate.
  const bands = new Map<number, IsdocBand>();
  const bandOf = (rate: number): IsdocBand => {
    const band = bands.get(rate) ?? {
      vatRateBps: rate,
      full: emptyAmounts(),
      claimed: emptyAmounts(),
    };
    bands.set(rate, band);
    return band;
  };
  for (const line of record.lines) {
    addAmounts(bandOf(effectiveVatRateBps(line)).full, line);
  }
  // A deducted advance that stated domestic VAT was taxed when its payment
  // was received, so its base and tax are already claimed in its band and
  // this document taxes the difference (CZ § 37a odst. 1 zákona
  // č. 235/2004 Sb.). An advance without domestic VAT was a plain deposit:
  // its gross is a paid deposit taken off the payable amount.
  let paidDepositsMinor = 0;
  for (const deduction of record.advanceDeductions) {
    if (deduction.vatTreatment === "domestic_vat") {
      addAmounts(bandOf(deduction.vatRateBps).claimed, deduction);
    } else {
      paidDepositsMinor += deduction.grossAmountMinor;
    }
  }
  const subtotals = [...bands.values()].map(({ vatRateBps, full, claimed }) =>
    el("TaxSubTotal", [
      mandatoryText("TaxableAmount", amount(full.netAmountMinor)),
      mandatoryText("TaxAmount", amount(full.vatAmountMinor)),
      mandatoryText("TaxInclusiveAmount", amount(full.grossAmountMinor)),
      mandatoryText(
        "AlreadyClaimedTaxableAmount",
        amount(claimed.netAmountMinor),
      ),
      mandatoryText("AlreadyClaimedTaxAmount", amount(claimed.vatAmountMinor)),
      mandatoryText(
        "AlreadyClaimedTaxInclusiveAmount",
        amount(claimed.grossAmountMinor),
      ),
      mandatoryText(
        "DifferenceTaxableAmount",
        amount(full.netAmountMinor - claimed.netAmountMinor),
      ),
      mandatoryText(
        "DifferenceTaxAmount",
        amount(full.vatAmountMinor - claimed.vatAmountMinor),
      ),
      mandatoryText(
        "DifferenceTaxInclusiveAmount",
        amount(full.grossAmountMinor - claimed.grossAmountMinor),
      ),
      el("TaxCategory", mandatoryText("Percent", vatPercentText(vatRateBps))),
    ]),
  );
  const full = emptyAmounts();
  const claimed = emptyAmounts();
  for (const band of bands.values()) {
    addAmounts(full, band.full);
    addAmounts(claimed, band.claimed);
  }
  const totals = record.totals;
  const body = [
    mandatoryText("DocumentType", DOCUMENT_TYPE[record.documentType]),
    mandatoryText("ID", record.number),
    mandatoryText("UUID", record.id),
    mandatoryText("IssuingSystem", "Stella"),
    mandatoryText("IssueDate", record.issueDate),
    record.documentType === "advance"
      ? ""
      : text("TaxPointDate", record.taxableSupplyDate),
    mandatoryText("VATApplicable", String(vatPayer)),
    mandatoryText("ElectronicPossibilityAgreementReference", ""),
    text("Note", invoiceDescriptionOf(record)),
    mandatoryText("LocalCurrencyCode", currency),
    mandatoryText("CurrRate", "1"),
    mandatoryText("RefCurrRate", "1"),
    el("AccountingSupplierParty", party(record.seller)),
    el("AccountingCustomerParty", party(record.buyer)),
    original
      ? el(
          "OriginalDocumentReferences",
          el("OriginalDocumentReference", mandatoryText("ID", original), {
            id: "original",
          }),
        )
      : "",
    el("InvoiceLines", lines),
    el("TaxTotal", [
      ...subtotals,
      // The sum of the bands' tax; the deducted share sits in their
      // AlreadyClaimed and Difference amounts.
      mandatoryText("TaxAmount", amount(full.vatAmountMinor)),
    ]),
    el("LegalMonetaryTotal", [
      mandatoryText("TaxExclusiveAmount", amount(full.netAmountMinor)),
      mandatoryText("TaxInclusiveAmount", amount(full.grossAmountMinor)),
      mandatoryText(
        "AlreadyClaimedTaxExclusiveAmount",
        amount(claimed.netAmountMinor),
      ),
      mandatoryText(
        "AlreadyClaimedTaxInclusiveAmount",
        amount(claimed.grossAmountMinor),
      ),
      mandatoryText(
        "DifferenceTaxExclusiveAmount",
        amount(full.netAmountMinor - claimed.netAmountMinor),
      ),
      mandatoryText(
        "DifferenceTaxInclusiveAmount",
        amount(full.grossAmountMinor - claimed.grossAmountMinor),
      ),
      mandatoryText("PaidDepositsAmount", amount(paidDepositsMinor)),
      mandatoryText("PayableAmount", amount(totals.grossAmountMinor)),
    ]),
    paymentMeans(record),
  ];
  return Result.ok(
    `${XML_DECLARATION}${el("Invoice", body, {
      xmlns: NAMESPACE,
      version: "6.0.2",
    })}\n`,
  );
};

/**
 * One ISDOC file per invoice, keyed by file name. ISDOC states amounts in
 * the issuer's local currency; an invoice in another currency would need an
 * exchange rate stella does not store, so it is refused.
 */
export const buildIsdocFiles = (
  records: readonly InvoiceExportRecord[],
): InvoicingResult<{ fileName: string; content: string }[]> => {
  const batch = checkXmlInvoices("isdoc", records);
  if (batch.isErr()) {
    return Result.err(batch.error);
  }
  const fileName = exportFileNamer("isdoc");
  const files: { fileName: string; content: string }[] = [];
  for (const record of records) {
    if (record.currency !== record.seller.homeCurrency) {
      return invalidInput(
        `Invoice ${record.number} is in ${record.currency}; ISDOC needs local-currency (${record.seller.homeCurrency}) amounts and an exchange rate`,
      );
    }
    if (!UUID_PATTERN.test(record.id)) {
      return invalidInput(`Invoice ${record.number} has no UUID identifier`);
    }
    const file = document(record);
    if (file.isErr()) {
      return Result.err(file.error);
    }
    files.push({
      fileName: fileName(record.number),
      content: file.value,
    });
  }
  return Result.ok(files);
};
