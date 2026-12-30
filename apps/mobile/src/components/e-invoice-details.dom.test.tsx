import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import type { EInvoice } from "@stll/api-contract/e-invoice";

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

const render = (payments: EInvoice["payments"]) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <EInvoiceDetails
        preview={{
          syntax: "cii",
          version: null,
          attachments: [],
          invoices: [
            {
              documentType: "invoice",
              typeCode: "380",
              number: "CII-0099",
              currency: "EUR",
              issueDate: null,
              taxPointDate: null,
              dueDate: null,
              seller: { name: "Supplier", address: [], identifiers: [] },
              buyer: { name: "Buyer", address: [], identifiers: [] },
              lines: [],
              lineCount: 0,
              vatBreakdown: [],
              totals: {
                netAmount: null,
                taxAmount: null,
                grossAmount: null,
                prepaidAmount: null,
                payableAmount: "120.00",
              },
              settlementReference: "000789",
              payments,
              notes: [],
            },
          ],
        }}
      />
    </IntlProvider>,
  );

test("shows one CII settlement reference with or without payment accounts", () => {
  const accounts = render([payment, { ...payment, accountNumber: "002" }]);
  expect(accounts).toContain(">001<");
  expect(accounts).toContain(">002<");
  for (const html of [render([]), accounts]) {
    expect(html).toContain(messages.eInvoice.paymentReference);
    expect(html.match(/000789/gu)).toHaveLength(1);
  }
});
