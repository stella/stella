import { panic } from "better-result";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import type { InvoiceLanguage, InvoiceStatus } from "@stll/api-contract";
import {
  buildCzechQrPaymentPayload,
  buildPolishQrPaymentPayload,
  normalizeIban,
  parseNip,
  variableSymbolOf,
} from "@stll/invoicing";
import type {
  CzechQrPaymentResult,
  InvoiceDocumentType,
  InvoiceTotals,
  InvoicingResult,
  PolishQrPaymentResult,
  VatTreatment,
} from "@stll/invoicing";
import { buildPayBySquarePayload } from "@stll/invoicing/pay-by-square";
import type { PayBySquareResult } from "@stll/invoicing/pay-by-square";
import { formatMoneyCents } from "@stll/money";
import { parsePlainDate } from "@stll/time";

import type {
  AmountDue,
  InvoicePaymentState,
} from "@/api/lib/billing/invoice-payment-amounts";

export type RenderInvoicePdfOptions = {
  /**
   * What the document states about payment: the amount still due after
   * payments and issued credit notes, or that it is settled or asks nothing.
   */
  settlement: InvoicePaymentState;
  invoice: {
    status: InvoiceStatus;
    documentType: InvoiceDocumentType;
    invoiceNumber: string | null;
    invoiceDate: string;
    dueDate: string | null;
    taxableSupplyDate: string | null;
    currency: string;
    language: InvoiceLanguage;
    reference: string | null;
    notes: string | null;
    vatExchangeRate?: string | null;
    vatExchangeRateSource?: string | null;
    vatExchangeRateDate?: string | null;
    vatExchangeRateReference?: string | null;
    vatExchangeRateTaxPoint?: string | null;
    buyerName: string | null;
    buyerRegistrationId: string | null;
    buyerTaxId: string | null;
    buyerVatId: string | null;
    buyerAddressLine1: string | null;
    buyerAddressLine2: string | null;
    buyerCity: string | null;
    buyerPostalCode: string | null;
    buyerCountry: string | null;
    lines: {
      workspaceId: string;
      workspaceName: string;
      description: string;
      /** Null only on a line that was never billed by quantity. */
      quantity: string | null;
      unit: string | null;
      unitPrice: number | null;
      netAmount: number;
      vatAmount: number;
      grossAmount: number;
      vatRateBps: number;
      vatTreatment: VatTreatment;
      exemptionReason?: string | null;
    }[];
  };
  seller: {
    legalName: string;
    registrationId: string | null;
    taxId: string | null;
    vatId: string | null;
    addressLine1: string | null;
    addressLine2: string | null;
    city: string | null;
    postalCode: string | null;
    country: string | null;
    iban: string | null;
    bic: string | null;
    accountNumber: string | null;
    registerEntry: string | null;
    barRegistration: string | null;
    footerNotes: string | null;
  } | null;
  /** Paid advances a final invoice deducts, one row per VAT bucket; `totals` subtracts them. */
  advanceDeductions: readonly {
    advanceNumber: string;
    vatRateBps: number;
    vatTreatment: VatTreatment;
    netAmount: number;
    vatAmount: number;
    grossAmount: number;
  }[];
  totals: InvoiceTotals;
  originalNumber: string | null;
};

/**
 * Whether a document asks its recipient to pay: a credit note never does, and
 * nothing is asked once the balance is settled. The PDF payment block, its QR
 * code and the public link summary all decide through here.
 */
export const requestsPayment = ({
  documentType,
  amountMinor,
}: {
  documentType: InvoiceDocumentType;
  amountMinor: AmountDue;
}): boolean => documentType !== "credit_note" && amountMinor > 0;

export const buildInvoicePaymentPayload = ({
  invoice,
  seller,
  totals,
  settlement,
}: RenderInvoicePdfOptions): InvoicingResult<
  | (CzechQrPaymentResult & { errorCorrection: "M"; scheme: "spayd" })
  | (PayBySquareResult & { errorCorrection: "M"; scheme: "pay_by_square" })
  | (PolishQrPaymentResult & { errorCorrection: "L"; scheme: "zbp" })
> | null => {
  switch (settlement.status) {
    case "not_payable":
    case "settled":
      return null;
    case "due":
      break;
    default:
      settlement satisfies never;
      return panic("Unknown invoice settlement state");
  }
  if (
    invoice.documentType === "credit_note" ||
    totals.grossAmountMinor <= 0 ||
    invoice.status === "void" ||
    !seller?.iban
  ) {
    return null;
  }
  const variableSymbol = variableSymbolOf({
    number: invoice.invoiceNumber ?? "",
    reference: invoice.reference,
  });
  const payment = {
    documentType: invoice.documentType,
    iban: seller.iban,
    amountMinor: settlement.amountMinor,
    currency: invoice.currency,
    ...(invoice.dueDate === null ? {} : { dueDate: invoice.dueDate }),
    ...(variableSymbol === null ? {} : { variableSymbol }),
    ...(invoice.status === "draft" || invoice.invoiceNumber === null
      ? {}
      : { message: invoice.invoiceNumber }),
  };
  const country = normalizeIban(seller.iban)?.slice(0, 2);
  if (country === "SK") {
    return buildPayBySquarePayload({
      ...payment,
      ...(seller.bic === null ? {} : { bic: seller.bic }),
      beneficiaryName: seller.legalName,
    }).map((result) => ({
      ...result,
      errorCorrection: "M" as const,
      scheme: "pay_by_square" as const,
    }));
  }
  if (country === "PL") {
    const nip = seller.vatId === null ? null : parseNip(seller.vatId);
    if (nip === null) {
      return null;
    }
    return buildPolishQrPaymentPayload({
      documentType: payment.documentType,
      iban: payment.iban,
      amountMinor: payment.amountMinor,
      currency: payment.currency,
      recipientNip: nip,
      recipientName: seller.legalName,
      title: payment.message ?? invoice.reference ?? "Faktura",
    }).map((result) => ({
      ...result,
      errorCorrection: "L" as const,
      scheme: "zbp" as const,
    }));
  }
  return buildCzechQrPaymentPayload(payment).map((result) => ({
    ...result,
    errorCorrection: "M" as const,
    scheme: "spayd" as const,
  }));
};

/**
 * Locale formatting for the Typst invoice data builder.
 */
export const createInvoiceFormatters = ({
  currency,
  locale,
}: {
  currency: string;
  locale: string;
}) => {
  const money = (amountCents: number) =>
    formatMoneyCents({ amountCents, currency, locale });
  const date = (value: string) => {
    const parsed =
      parsePlainDate(value) ??
      panic("Invoice contains an invalid calendar date");
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeZone: "UTC",
    }).format(parsed.toZonedDateTime("UTC").epochMilliseconds);
  };
  const vatRate = (value: number) =>
    new Intl.NumberFormat(locale, {
      style: "percent",
      maximumFractionDigits: 2,
    }).format(value / 10_000);
  const quantityFormat = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 4,
  });
  // Stored quantities are decimal strings with up to four decimals. One that
  // a double cannot hold exactly is printed as stored, never rounded.
  const quantity = (value: string) => {
    const [whole = "", decimals = ""] = value.split(".");
    let kept = decimals.length;
    while (kept > 0 && decimals[kept - 1] === "0") {
      kept -= 1;
    }
    const canonical =
      kept === 0 ? whole : `${whole}.${decimals.slice(0, kept)}`;
    const parsed = parseDecimalToken(canonical);
    if (parsed.isErr()) {
      return panic("Invoice contains an invalid decimal quantity");
    }
    return String(parsed.value) === canonical
      ? quantityFormat.format(parsed.value)
      : canonical;
  };
  return { money, date, vatRate, quantity };
};
