import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import type { EInvoice, EInvoicePreview } from "@stll/api-contract/e-invoice";

import messages from "@/i18n/langs/en.json";

import "@/test-support/device-modules";

const { EInvoiceDetails } = await import("./e-invoice-details");

const payment = {
  meansCode: "58",
  dueDate: null,
  amount: null,
  iban: null,
  bic: null,
  accountNumber: "001",
  bankCode: null,
  reference: null,
} satisfies EInvoice["payments"][number];

type InvoiceFixture = {
  syntax: EInvoicePreview["syntax"];
  totals: EInvoice["totals"];
  payments?: EInvoice["payments"];
};

const render = ({ syntax, totals, payments = [] }: InvoiceFixture) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <EInvoiceDetails
        preview={{
          syntax,
          version: null,
          attachments: [],
          invoices: [
            {
              documentType: "invoice",
              typeCode: null,
              number: "INV-0099",
              currency: "EUR",
              issueDate: null,
              taxPointDate: null,
              dueDate: null,
              seller: { name: "Supplier", address: [], identifiers: [] },
              buyer: { name: "Buyer", address: [], identifiers: [] },
              lines: [],
              lineCount: 0,
              vatBreakdown: [],
              totals,
              settlementReference: syntax === "cii" ? "000789" : null,
              payments,
              notes: [],
            },
          ],
        }}
      />
    </IntlProvider>,
  );

test("shows one CII settlement reference with or without payment accounts", () => {
  const invoice = {
    syntax: "cii",
    totals: {
      netAmount: null,
      taxAmount: null,
      grossAmount: null,
      prepaidAmount: null,
      payableAmount: "120.00",
    },
  } as const satisfies InvoiceFixture;
  const accounts = render({
    ...invoice,
    payments: [payment, { ...payment, accountNumber: "002" }],
  });
  expect(accounts).toContain(">001<");
  expect(accounts).toContain(">002<");
  for (const html of [render(invoice), accounts]) {
    expect(html).toContain(messages.eInvoice.paymentReference);
    expect(html.match(/000789/gu)).toHaveLength(1);
  }
});

test("shows the ISDOC gross deduction and difference separately from deposits", () => {
  const html = render({
    syntax: "isdoc",
    totals: {
      netAmount: "6000.00",
      taxAmount: "1260.00",
      grossAmount: "7260.00",
      alreadyClaimedGross: "1210.00",
      grossDifference: "6050.00",
      prepaidAmount: "50.00",
      payableAmount: "6000.00",
    },
  });
  expect(html).toContain("Already claimed with VAT");
  expect(html).toContain(">1210.00 EUR<");
  expect(html).toContain("Difference with VAT");
  expect(html).toContain(">6050.00 EUR<");
  expect(html).toContain(messages.eInvoice.prepaidAmount);
  expect(html).toContain(">50.00 EUR<");
  expect(html).toContain(messages.eInvoice.payableAmount);
  expect(html).not.toContain("Total allowances");
});

test("shows a stated UBL zero and keeps missing totals absent", () => {
  const html = render({
    syntax: "ubl",
    totals: {
      lineNetTotal: "100.00",
      allowanceTotal: "0.00",
      chargeTotal: "10.00",
      netAmount: "110.00",
      taxAmount: null,
      grossAmount: null,
      prepaidAmount: null,
      payableAmount: null,
    },
  });
  expect(html).toContain("Line total without VAT");
  expect(html).toContain(">100.00 EUR<");
  expect(html).toContain("Total allowances");
  expect(html).toContain(">0.00 EUR<");
  expect(html).toContain("Total charges");
  expect(html).toContain(">10.00 EUR<");
  expect(html).not.toContain(messages.eInvoice.payableAmount);
  expect(html).not.toContain("Already claimed with VAT");
});
