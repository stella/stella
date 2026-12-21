import { panic } from "better-result";
import { expect } from "bun:test";

import { buildCzechQrPaymentPayload, variableSymbolOf } from "@stll/invoicing";
import { cents } from "@stll/money";

import {
  buildInvoicePaymentPayload,
  createInvoiceFormatters,
} from "./render-helpers";
import type { RenderInvoicePdfOptions } from "./render-helpers";
import { buildInvoiceTemplateData, qrSvg } from "./typst/data";

type AssertInvoicePaymentRequestOptions = {
  invoice: RenderInvoicePdfOptions;
  grossAmountMinor: number;
  outstandingAmount: number;
};

/** Check the final template fields and encoded QR against the payment snapshot. */
export const assertInvoicePaymentRequest = ({
  invoice,
  grossAmountMinor,
  outstandingAmount,
}: AssertInvoicePaymentRequestOptions) => {
  expect<number>(
    invoice.settlement.status === "due" ? invoice.settlement.amountMinor : 0,
  ).toBe(outstandingAmount);
  expect(invoice.totals.grossAmountMinor).toBe(cents(grossAmountMinor));
  const data = buildInvoiceTemplateData(invoice).unwrap(
    "Payment fixture must build invoice template data",
  );
  expect(data.sellerName).toBe(invoice.seller?.legalName ?? null);
  const { money } = createInvoiceFormatters({
    currency: invoice.invoice.currency,
    locale: invoice.invoice.language,
  });
  expect(data.totals.grossMinor).toBe(cents(grossAmountMinor));
  expect(data.totals.gross).toBe(money(grossAmountMinor));
  if (outstandingAmount === 0) {
    expect(data.payment?.status).not.toBe("due");
    expect(buildInvoicePaymentPayload(invoice)).toBeNull();
    return;
  }
  // A draft's number is not final, so only its reference makes a symbol.
  const variableSymbol = variableSymbolOf({
    number:
      invoice.invoice.status === "draft"
        ? ""
        : (invoice.invoice.invoiceNumber ?? ""),
    reference: invoice.invoice.reference,
  });
  const seller = invoice.seller ?? panic("Payment fixture needs a seller");
  const payload = buildCzechQrPaymentPayload({
    documentType: invoice.invoice.documentType,
    beneficiaryName: seller.legalName,
    iban: seller.iban ?? panic("Payment fixture needs an IBAN"),
    amountMinor: cents(outstandingAmount),
    currency: invoice.invoice.currency,
    ...(invoice.invoice.dueDate === null
      ? {}
      : { dueDate: invoice.invoice.dueDate }),
    ...(variableSymbol === null ? {} : { variableSymbol }),
    ...(invoice.invoice.status === "draft" ||
    invoice.invoice.invoiceNumber === null
      ? {}
      : { message: invoice.invoice.invoiceNumber }),
  }).unwrap("Payment fixture must build a Czech QR payment payload");
  if (payload.status !== "payable") {
    panic("Payment fixture must support Czech QR payments");
  }
  const payment = data.payment;
  if (payment?.status !== "due") {
    panic("Payable invoice must carry payment");
  }
  expect(payment.amountDue.value).toBe(money(outstandingAmount));
  expect(payment.qr?.svg).toBe(qrSvg(payload.payload, "M"));
};
