import {
  currencyMinorUnitDigits,
  toMajorUnits,
  tryToExactMinorUnits,
} from "@stll/money";

import {
  invoicePaymentAmounts,
  invoicePaymentEvidence,
  type InvoicePaymentSource,
  paidAmountOf,
  signedInvoicePayment,
} from "../invoice-payment-amounts";
import { issuedAmounts } from "./issued-amounts";
import {
  amountText,
  countryCodeOf,
  czechVatBandOf,
  effectiveVatRateBps,
  exportMattersOf,
  type InvoiceExportRecord,
  quantityText,
  variableSymbolOf,
} from "./record";

/** A spreadsheet cell: text, a plain number, a decimal quantity, or an amount in its currency. */
export type InvoiceTableCell =
  | { type: "text"; value: string }
  | { type: "number"; value: number }
  | { type: "quantity"; value: string | null }
  | { type: "amount"; amountMinor: number; currency: string };

// A numeric Excel cell carries at most 15 significant decimal digits.
const EXCEL_PRECISION = 15;

/** Compare with the stored decimal before either JS or Excel can round it. */
export const invoiceWorkbookQuantity = (
  cell: Extract<InvoiceTableCell, { type: "quantity" }>,
) => {
  const displayValue = quantityText(cell.value);
  const value = Number(displayValue);
  const fractionDigits = Number.isInteger(value) ? 0 : 4;
  if (
    !Number.isFinite(value) ||
    quantityText(value.toPrecision(EXCEL_PRECISION)) !== displayValue ||
    quantityText(value.toFixed(fractionDigits)) !== displayValue
  ) {
    return null;
  }
  return { value, displayValue, currency: null, fractionDigits };
};

/** Return a numeric workbook cell only if the currency amount round-trips
 * at both workbook precision and the displayed number of decimal places. */
export const invoiceWorkbookAmount = ({
  amountMinor,
  currency,
}: Extract<InvoiceTableCell, { type: "amount" }>) => {
  const value = toMajorUnits({ amountCents: amountMinor, currency });
  if (
    tryToExactMinorUnits({
      amount: value.toPrecision(EXCEL_PRECISION),
      currency,
    }) !== amountMinor
  ) {
    return null;
  }
  const displayValue = amountText(amountMinor, currency);
  const fractionDigits = currencyMinorUnitDigits(currency);
  // A decimal can fit in 15 digits but its nearest double can still round
  // differently at the displayed scale. Compare against the exact text.
  if (value.toFixed(fractionDigits) !== displayValue) {
    return null;
  }
  return { value, displayValue, currency, fractionDigits };
};

export type InvoiceTable = {
  headers: string[];
  rows: InvoiceTableCell[][];
};

export type InvoiceTableLanguage = "cs" | "en";

const textCell = (value: string | null | undefined): InvoiceTableCell => ({
  type: "text",
  value: value ?? "",
});

const numberCell = (value: number): InvoiceTableCell => ({
  type: "number",
  value,
});

const amountCell = (
  amountMinor: number,
  currency: string,
): InvoiceTableCell => ({ type: "amount", amountMinor, currency });

const LABELS = {
  en: {
    number: "Invoice number",
    documentType: "Document type",
    status: "Status",
    matter: "Matter",
    matterReference: "Matter reference",
    buyer: "Client",
    seller: "Seller",
    sellerRegistration: "Seller company ID",
    registrationNumber: "Company ID",
    vatId: "VAT ID",
    issueDate: "Issue date",
    taxableSupplyDate: "Taxable supply date",
    dueDate: "Due date",
    paidDate: "Paid on",
    currency: "Currency",
    net: "Net amount",
    vat: "VAT",
    gross: "Total",
    variableSymbol: "Variable symbol",
    originalNumber: "Corrects invoice",
    reference: "Reference",
    deductedAdvances: "Deducted advances",
    deductedNet: "Net deducted",
    deductedVat: "VAT deducted",
    deductedGross: "Total deducted",
    settlement: "Current settlement",
    cash: "Payments (+) / refunds (−)",
    credited: "Credits applied",
    outstanding: "Receivable from client",
    excess: "Overpayment on document",
    settlements: {
      open: "Open",
      paid: "Settled",
      credited: "Credited",
      overpaid: "Overpaid",
      unknown: "Unverified",
    },
    position: "Line",
    description: "Description",
    quantity: "Quantity",
    unit: "Unit",
    unitPrice: "Unit price",
    vatRate: "VAT rate %",
    source: "Source",
    date: "Date",
    timekeeper: "Timekeeper",
    documentTypes: {
      invoice: "Invoice",
      advance: "Advance invoice",
      credit_note: "Credit note",
    },
    statuses: {
      finalized: "Issued",
      sent: "Sent",
      paid: "Paid",
      void: "Void",
    },
    sources: { manual: "Manual", time_entry: "Time", expense: "Expense" },
  },
  cs: {
    number: "Číslo faktury",
    documentType: "Typ dokladu",
    status: "Stav",
    matter: "Spis",
    matterReference: "Číslo spisu",
    buyer: "Odběratel",
    seller: "Dodavatel",
    sellerRegistration: "IČO dodavatele",
    registrationNumber: "IČO",
    vatId: "DIČ",
    issueDate: "Datum vystavení",
    taxableSupplyDate: "DUZP",
    dueDate: "Datum splatnosti",
    paidDate: "Zaplaceno",
    currency: "Měna",
    net: "Částka bez DPH",
    vat: "DPH",
    gross: "Celkem",
    variableSymbol: "Variabilní symbol",
    originalNumber: "Opravuje fakturu",
    reference: "Reference",
    deductedAdvances: "Odečtené zálohy",
    deductedNet: "Odečteno bez DPH",
    deductedVat: "Odečtená DPH",
    deductedGross: "Odečteno celkem",
    settlement: "Aktuální vypořádání",
    cash: "Úhrady (+) / vratky (−)",
    credited: "Uplatněné dobropisy",
    outstanding: "Pohledávka za klientem",
    excess: "Přeplatek na dokladu",
    settlements: {
      open: "Otevřeno",
      paid: "Vyrovnáno",
      credited: "Dobropisováno",
      overpaid: "Přeplaceno",
      unknown: "Neověřeno",
    },
    position: "Řádek",
    description: "Popis",
    quantity: "Množství",
    unit: "Jednotka",
    unitPrice: "Jednotková cena",
    vatRate: "Sazba DPH %",
    source: "Zdroj",
    date: "Datum",
    timekeeper: "Zpracoval",
    documentTypes: {
      invoice: "Faktura",
      advance: "Zálohová faktura",
      credit_note: "Dobropis",
    },
    statuses: {
      finalized: "Vystaveno",
      sent: "Odesláno",
      paid: "Zaplaceno",
      void: "Stornováno",
    },
    sources: { manual: "Ruční", time_entry: "Výkaz", expense: "Náklad" },
  },
} as const;

// A paid advance can span several VAT bands. Name it once, count each
// band and keep these amounts off the individual matters' work lines.
const advanceCells = (record: InvoiceExportRecord) => {
  const { advanceDeductions, currency } = record;
  const references = new Set(
    advanceDeductions.map(
      ({ advanceNumber, advanceIssueDate }) =>
        `${advanceNumber} (${advanceIssueDate})`,
    ),
  );
  const totals = issuedAmounts(record, "advanceDeductions");
  return [
    textCell([...references].join(", ")),
    amountCell(totals.netAmountMinor, currency),
    amountCell(totals.vatAmountMinor, currency),
    amountCell(totals.grossAmountMinor, currency),
  ];
};

type InvoiceLedgerEntry = {
  payments: Parameters<typeof paidAmountOf>[0];
  creditedAmount: number;
};

type PaymentDocument = Pick<
  InvoiceExportRecord,
  | "id"
  | "number"
  | "documentType"
  | "issueDate"
  | "reference"
  | "originalNumber"
  | "currency"
  | "status"
> & {
  seller: Pick<InvoiceExportRecord["seller"], "name">;
  buyer: Pick<InvoiceExportRecord["buyer"], "name">;
  totals: Pick<InvoiceExportRecord["totals"], "grossAmountMinor">;
};

// A paid mark on its own proves neither a receipt nor an outstanding balance.
const unverifiedPayment = (
  record: PaymentDocument,
  entry: InvoiceLedgerEntry,
) =>
  record.status === "paid" &&
  record.totals.grossAmountMinor !== 0 &&
  entry.creditedAmount === 0 &&
  paidAmountOf(entry.payments) === 0;

type SettlementCellsOptions = {
  record: InvoiceExportRecord;
  entry: InvoiceLedgerEntry | undefined;
  lang: InvoiceTableLanguage;
};

const settlementCells = ({ record, entry, lang }: SettlementCellsOptions) => {
  const { currency, status, documentType, totals } = record;
  const labels = LABELS[lang].settlements;
  const totalAmount = totals.grossAmountMinor;
  if (!entry || status === "void" || unverifiedPayment(record, entry)) {
    return [
      textCell(labels.unknown),
      textCell(""),
      textCell(""),
      textCell(""),
      textCell(""),
    ];
  }
  const paidAmount = paidAmountOf(entry.payments);
  const { settlement, outstandingAmount } = invoicePaymentAmounts({
    totalAmount,
    status,
    paidAmount,
    creditedAmount: entry.creditedAmount,
  });
  // As in the monthly report, refunds reduce receipts and credit notes
  // never create a receivable from the client.
  const creditNote = documentType === "credit_note";
  return [
    textCell(labels[settlement.kind]),
    amountCell(signedInvoicePayment(documentType, paidAmount), currency),
    amountCell(entry.creditedAmount, currency),
    amountCell(creditNote ? 0 : outstandingAmount, currency),
    amountCell(
      settlement.kind === "overpaid" ? settlement.refundAmount : 0,
      currency,
    ),
  ];
};

const PAYMENT_LABELS = {
  en: {
    paymentDay: "Payment date",
    paymentSource: "Payment evidence",
    recorded: "Recorded",
    legacy: "Legacy settlement",
    method: "Payment method",
    methods: {
      bank_transfer: "Bank transfer",
      card: "Card",
      cash: "Cash",
      other: "Other",
    },
  },
  cs: {
    paymentDay: "Datum úhrady",
    paymentSource: "Doklad o úhradě",
    recorded: "Evidovaná platba",
    legacy: "Převzaté vypořádání",
    method: "Způsob úhrady",
    methods: {
      bank_transfer: "Bankovní převod",
      card: "Karta",
      cash: "Hotovost",
      other: "Jiné",
    },
  },
} as const;

type ExportPayment = InvoicePaymentSource & {
  amount: number;
  voidedAt: Date | null;
};

type InvoicePaymentsInput = {
  records: readonly PaymentDocument[];
  ledger: ReadonlyMap<
    string,
    { payments: readonly ExportPayment[]; creditedAmount: number }
  >;
};

/** One row per active movement, including equal payments on the same day.
 * A repaired settlement carries an amount but no witnessed day or method. */
export const buildInvoicePaymentsTable = (
  { records, ledger }: InvoicePaymentsInput,
  lang: InvoiceTableLanguage,
): InvoiceTable => {
  const t = LABELS[lang];
  const labels = PAYMENT_LABELS[lang];
  const rows: InvoiceTableCell[][] = [];
  for (const record of records) {
    if (record.status === "void") {
      continue;
    }
    const prefix = [
      textCell(record.number),
      textCell(t.documentTypes[record.documentType]),
      textCell(record.issueDate),
      textCell(record.seller.name),
      textCell(record.buyer.name),
      textCell(variableSymbolOf(record)),
      textCell(record.originalNumber),
      textCell(record.currency),
    ];
    const entry = ledger.get(record.id);
    if (!entry || unverifiedPayment(record, entry)) {
      rows.push([
        ...prefix,
        textCell(t.settlements.unknown),
        textCell(""),
        textCell(""),
        textCell(""),
      ]);
      continue;
    }
    for (const payment of entry.payments) {
      if (payment.voidedAt !== null) {
        continue;
      }
      const evidence = invoicePaymentEvidence(payment);
      rows.push([
        ...prefix,
        textCell(
          evidence.kind === "recorded" ? labels.recorded : labels.legacy,
        ),
        textCell(evidence.kind === "recorded" ? evidence.paidOn : ""),
        textCell(
          evidence.kind === "recorded" ? labels.methods[evidence.method] : "",
        ),
        amountCell(
          signedInvoicePayment(record.documentType, payment.amount),
          record.currency,
        ),
      ]);
    }
  }
  return {
    headers: [
      t.number,
      t.documentType,
      t.issueDate,
      t.seller,
      t.buyer,
      t.variableSymbol,
      t.originalNumber,
      t.currency,
      labels.paymentSource,
      labels.paymentDay,
      labels.method,
      t.cash,
    ],
    rows,
  };
};

// A number can recur across sellers and document types. Keep the seller
// beside each document and its lines, even when two names match.
const sellerCells = ({ seller }: InvoiceExportRecord) => [
  textCell(seller.name),
  textCell(seller.registrationNumber),
];

type InvoiceSummaryInput =
  | readonly InvoiceExportRecord[]
  | {
      records: readonly InvoiceExportRecord[];
      ledger: ReadonlyMap<string, InvoiceLedgerEntry>;
    };

/** Include current settlement only when exporting with the payment ledger. */
export const buildInvoiceSummaryTable = (
  input: InvoiceSummaryInput,
  lang: InvoiceTableLanguage,
): InvoiceTable => {
  const t = LABELS[lang];
  const records = "ledger" in input ? input.records : input;
  return {
    headers: [
      t.number,
      t.documentType,
      t.status,
      t.matter,
      t.matterReference,
      t.buyer,
      t.registrationNumber,
      t.vatId,
      t.issueDate,
      t.taxableSupplyDate,
      t.dueDate,
      t.paidDate,
      t.currency,
      t.net,
      t.vat,
      t.gross,
      t.variableSymbol,
      t.originalNumber,
      t.reference,
      t.deductedAdvances,
      t.deductedNet,
      t.deductedVat,
      t.deductedGross,
      ...("ledger" in input
        ? [t.settlement, t.cash, t.credited, t.outstanding, t.excess]
        : []),
      t.seller,
      t.sellerRegistration,
    ],
    rows: records.map((record) => [
      textCell(record.number),
      textCell(t.documentTypes[record.documentType]),
      textCell(t.statuses[record.status]),
      textCell(
        exportMattersOf(record)
          .map((matter) => matter.name)
          .join(", "),
      ),
      textCell(
        exportMattersOf(record)
          .flatMap((matter) => matter.reference ?? [])
          .join(", "),
      ),
      textCell(record.buyer.name),
      textCell(record.buyer.registrationNumber),
      textCell(record.buyer.vatId),
      textCell(record.issueDate),
      textCell(record.taxableSupplyDate),
      textCell(record.dueDate),
      textCell(record.paidDate),
      textCell(record.currency),
      amountCell(record.totals.netAmountMinor, record.currency),
      amountCell(record.totals.vatAmountMinor, record.currency),
      amountCell(record.totals.grossAmountMinor, record.currency),
      textCell(variableSymbolOf(record)),
      textCell(record.originalNumber),
      textCell(record.reference),
      ...advanceCells(record),
      ...("ledger" in input
        ? settlementCells({ record, entry: input.ledger.get(record.id), lang })
        : []),
      ...sellerCells(record),
    ]),
  };
};

/** One row per invoice line, with the work date and timekeeper behind it. */
export const buildInvoiceLinesTable = (
  records: readonly InvoiceExportRecord[],
  lang: InvoiceTableLanguage,
): InvoiceTable => {
  const t = LABELS[lang];
  return {
    headers: [
      t.number,
      t.position,
      t.date,
      t.description,
      t.quantity,
      t.unit,
      t.unitPrice,
      t.vatRate,
      t.net,
      t.vat,
      t.gross,
      t.currency,
      t.source,
      t.timekeeper,
      t.matter,
      t.matterReference,
      t.documentType,
      t.issueDate,
      t.seller,
      t.sellerRegistration,
    ],
    rows: records.flatMap((record) =>
      record.lines.map((line, index) => [
        textCell(record.number),
        numberCell(index + 1),
        textCell(line.date),
        textCell(line.description),
        { type: "quantity", value: line.quantity },
        textCell(line.unit),
        amountCell(line.unitPriceMinor ?? line.netAmountMinor, record.currency),
        numberCell(effectiveVatRateBps(line) / 100),
        amountCell(line.netAmountMinor, record.currency),
        amountCell(line.vatAmountMinor, record.currency),
        amountCell(line.grossAmountMinor, record.currency),
        textCell(record.currency),
        textCell(t.sources[line.source]),
        textCell(line.timekeeper?.name),
        textCell(line.matter.name),
        textCell(line.matter.reference),
        textCell(t.documentTypes[record.documentType]),
        textCell(record.issueDate),
        ...sellerCells(record),
      ]),
    ),
  };
};

const EU_COUNTRIES = new Set([
  "AT",
  "BE",
  "BG",
  "CY",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "HU",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SE",
  "SI",
  "SK",
]);

/** `YYYY-MM-DD` as the `D.M.YYYY` text the ESO9 import template expects. */
const eso9Date = (date: string | null): string => {
  if (date === null) {
    return "";
  }
  const [year = "", month = "", day = ""] = date.split("-");
  return `${day}.${month}.${year}`;
};

/**
 * The issued-invoice import sheet of the ESO9 ERP: home-currency amounts by
 * VAT band and supply type, plus the foreign-currency total for an invoice in
 * another currency (whose home amounts ESO9 fills from its rate list).
 */
export const buildEso9Table = (
  records: readonly InvoiceExportRecord[],
): InvoiceTable => ({
  headers: [
    "Číslo",
    "Varsym",
    "Date (UTC)",
    "Odp/UplatDPH",
    "Datum splatnosti",
    "Kč snížená",
    "DPH snížená",
    "Kč základní",
    "DPH základní",
    "Kč 2 snížená",
    "DPH 2 snížená",
    "Kč Vývoz EU",
    "Kč Vývoz mimo EU",
    "Firma (Jméno)",
    "Celkem",
    "Celkem valuta",
    "Měna",
    "Kurz",
    "DIČ",
    "IČ",
  ],
  rows: records.map((record) => {
    const home = record.currency === record.seller.homeCurrency;
    const bands = {
      reduced: { base: 0, vat: 0 },
      secondReduced: { base: 0, vat: 0 },
      basic: { base: 0, vat: 0 },
    };
    let exportEu = 0;
    let exportOther = 0;
    const buyerCountry = countryCodeOf(record.buyer.country);
    // ESO9 is a Czech ERP: a seller stored without a country code is Czech.
    const sellerCountry = countryCodeOf(record.seller.country) ?? "CZ";
    const foreignBuyer =
      buyerCountry !== null && buyerCountry !== sellerCountry;
    for (const line of record.lines) {
      // A supply abroad at no Czech VAT is an export. The sheet has no column
      // for a domestic one (reverse charge, exempt); it counts in Celkem only.
      if (foreignBuyer && effectiveVatRateBps(line) === 0) {
        if (EU_COUNTRIES.has(buyerCountry)) {
          exportEu += line.netAmountMinor;
        } else {
          exportOther += line.netAmountMinor;
        }
        continue;
      }
      const band = czechVatBandOf(effectiveVatRateBps(line));
      if (band !== "zero") {
        bands[band].base += line.netAmountMinor;
        bands[band].vat += line.vatAmountMinor;
      }
    }
    const homeAmount = (value: number): InvoiceTableCell =>
      home ? amountCell(value, record.currency) : textCell("");
    return [
      textCell(record.number),
      textCell(variableSymbolOf(record)),
      textCell(eso9Date(record.issueDate)),
      textCell(eso9Date(record.taxableSupplyDate ?? record.issueDate)),
      textCell(eso9Date(record.dueDate)),
      homeAmount(bands.reduced.base),
      homeAmount(bands.reduced.vat),
      homeAmount(bands.basic.base),
      homeAmount(bands.basic.vat),
      homeAmount(bands.secondReduced.base),
      homeAmount(bands.secondReduced.vat),
      homeAmount(exportEu),
      homeAmount(exportOther),
      textCell(record.buyer.name),
      homeAmount(record.totals.grossAmountMinor),
      home
        ? textCell("")
        : amountCell(record.totals.grossAmountMinor, record.currency),
      textCell(record.currency),
      textCell(""),
      textCell(record.buyer.vatId),
      textCell(record.buyer.registrationNumber),
    ];
  }),
});
