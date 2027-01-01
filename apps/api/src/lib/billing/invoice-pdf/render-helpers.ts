import { panic, Result } from "better-result";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import type {
  InvoiceLanguage,
  InvoiceLayout,
  InvoiceStatus,
} from "@stll/api-contract";
import type {
  InvoicePaymentInstruction,
  SettlementAccountScheme,
  UsBankAccountType,
} from "@stll/api-contract/billing";
import type { SellerLogoFormat } from "@stll/api-contract/seller-logo";
import {
  buildCzechQrPaymentPayload,
  buildEpcQrPaymentPayload,
  buildPolishQrPaymentPayload,
  parseIban,
  parseNip,
  resolvePaymentReference,
  settlementAccountTransferScheme,
  variableSymbolOf,
} from "@stll/invoicing";
import type {
  CzechQrPaymentResult,
  EpcQrPaymentResult,
  InvoiceDocumentType,
  InvoiceTotals,
  InvoicingResult,
  PolishQrPaymentResult,
  VatTreatment,
} from "@stll/invoicing";
import { buildPayBySquarePayload } from "@stll/invoicing/pay-by-square";
import type { PayBySquareResult } from "@stll/invoicing/pay-by-square";
import type {
  AmountDue,
  InvoicePaymentState,
} from "@stll/invoicing/payment-amounts";
import { formatMoneyCents } from "@stll/money";
import { parsePlainDate } from "@stll/time";

import { coordinatesFromSettlementSnapshot } from "@/api/lib/billing/settlement-accounts";

/**
 * What a line bills: the firm's fee (time or a flat fee) or an expense passed
 * on to the client. A hand-entered line, or a credit-note line, does not say
 * which, so it stays unclassified.
 */
export type InvoiceLineKind = "fee" | "expense" | "unclassified";

/**
 * An image the renderer embeds as given, validated where it is stored, with
 * the pixel size its stored header states: its proportions set its printed
 * size.
 */
export type SellerLogo = {
  format: SellerLogoFormat;
  bytes: Uint8Array;
  widthPx: number;
  heightPx: number;
};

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
    paymentInstruction?: InvoicePaymentInstruction | null;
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
      kind: InvoiceLineKind;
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
    settlementScheme?: SettlementAccountScheme | null;
    settlementSortCode?: string | null;
    settlementRoutingNumber?: string | null;
    settlementAccountType?: UsBankAccountType | null;
    settlementBankName?: string | null;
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
  /** Printed in place of the seller's name at the head of the document. */
  sellerLogo: SellerLogo | null;
  /** The template that lays the document out. */
  layout: InvoiceLayout;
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

/**
 * The variable symbol a payment matches on. A draft's number is not final
 * (it may be stale or reassigned on issue), so only its reference counts.
 */
export const invoiceVariableSymbol = (
  invoice: Pick<
    RenderInvoicePdfOptions["invoice"],
    "status" | "invoiceNumber" | "reference" | "paymentInstruction"
  >,
) =>
  invoice.paymentInstruction
    ? null
    : variableSymbolOf({
        number: invoice.status === "draft" ? "" : (invoice.invoiceNumber ?? ""),
        reference: invoice.reference,
      });

const resolveSellerTransferScheme = ({
  seller,
  normalizedIban,
  currency,
}: {
  seller: NonNullable<RenderInvoicePdfOptions["seller"]>;
  normalizedIban: string;
  currency: string;
}) => {
  const coordinates = coordinatesFromSettlementSnapshot({
    settlementScheme: seller.settlementScheme ?? "iban",
    settlementIban: normalizedIban,
    settlementBic: seller.bic,
    settlementAccountNumber: seller.accountNumber,
    settlementSortCode: seller.settlementSortCode ?? null,
    settlementRoutingNumber: seller.settlementRoutingNumber ?? null,
    settlementAccountType: seller.settlementAccountType ?? null,
    settlementBankName: seller.settlementBankName ?? null,
  }) ?? {
    scheme: "iban" as const,
    iban: normalizedIban,
    bic: seller.bic,
    accountNumber: seller.accountNumber,
  };
  return settlementAccountTransferScheme({ coordinates, currency });
};

export const buildInvoicePaymentPayload = ({
  invoice,
  seller,
  totals,
  settlement,
}: RenderInvoicePdfOptions): InvoicingResult<
  | (CzechQrPaymentResult & { errorCorrection: "M"; scheme: "spayd" })
  | (PayBySquareResult & { errorCorrection: "M"; scheme: "pay_by_square" })
  | (PolishQrPaymentResult & { errorCorrection: "L"; scheme: "zbp" })
  | (EpcQrPaymentResult & { errorCorrection: "M"; scheme: "epc" })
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
    invoice.paymentInstruction ||
    !seller?.iban
  ) {
    return null;
  }
  const variableSymbol = invoiceVariableSymbol(invoice);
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
  const account = parseIban(seller.iban);
  if (account.isErr()) {
    return Result.err(account.error);
  }
  const scheme = resolveSellerTransferScheme({
    seller,
    normalizedIban: account.value,
    currency: invoice.currency,
  });
  if (scheme === "pay_by_square") {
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
  if (scheme === "spayd") {
    return buildCzechQrPaymentPayload({
      ...payment,
      beneficiaryName: seller.legalName,
    }).map((result) => ({
      ...result,
      errorCorrection: "M" as const,
      scheme: "spayd" as const,
    }));
  }
  if (scheme === "zbp") {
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
  // Any other SEPA account paid in euro takes the pan-European code; other
  // currencies and accounts outside SEPA print bank details only.
  if (scheme === null) {
    return null;
  }
  const resolvedRef = resolvePaymentReference({
    invoiceNumber:
      invoice.status === "draft" ? "" : (invoice.invoiceNumber ?? ""),
    reference: invoice.reference,
    transferScheme: "epc",
  });
  return buildEpcQrPaymentPayload({
    documentType: payment.documentType,
    iban: payment.iban,
    bic: seller.bic,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    beneficiaryName: seller.legalName,
    ...(resolvedRef.kind === "rf_reference"
      ? { structuredReference: resolvedRef.value, remittance: null }
      : { remittance: payment.message ?? null }),
  }).map((result) => ({
    ...result,
    errorCorrection: "M" as const,
    scheme: "epc" as const,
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
    // English spells the month out, day first ("28 December 2026"), so no
    // reader takes it for month-first; other languages keep their numeric form.
    return new Intl.DateTimeFormat(locale === "en" ? "en-GB" : locale, {
      dateStyle: locale === "en" ? "long" : "medium",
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
