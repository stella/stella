import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { formatCurrencyAmount } =
  await import("@/components/billing/format-currency");
const { InvoiceShare } = await import("./invoice-share");
const { OutstandingLead } = await import("./matter-outstanding");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

type Invoices = ComponentProps<typeof OutstandingLead>["invoices"];

const invoice = {
  id: "first",
  currency: "EUR",
  dueDate: "2024-02-29",
  documentType: "invoice",
  totalAmount: 12_000,
  matterShare: 12_000,
  outstandingAmount: 3000,
  paidAmount: 9000,
  settlement: { kind: "open" },
  status: "sent",
} as const satisfies Invoices[number];

const cell = (row: Invoices[number]) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    <InvoiceShare invoice={row} />
  </IntlProvider>
);

test("show the remaining balance beside the original share after receipts or credits", () => {
  const view = render(cell(invoice));
  const money = (amount: number) =>
    formatCurrencyAmount(amount, invoice.currency);
  expect(view.container.textContent).toBe(
    `${money(12_000)}Outstanding ${money(3000)}`,
  );
  view.rerender(cell({ ...invoice, paidAmount: 0, outstandingAmount: 2000 }));
  expect(view.container.textContent).toBe(
    `${money(12_000)}Outstanding ${money(2000)}`,
  );
  view.rerender(cell({ ...invoice, matterShare: 2500 }));
  expect(view.container.textContent).toBe(money(2500));
});

test("show a remaining refund only on the whole original", () => {
  const overpaid = {
    ...invoice,
    status: "paid",
    outstandingAmount: 0,
    settlement: { kind: "overpaid", refundAmount: 1500 },
  } as const;
  const view = render(cell(overpaid));
  expect(view.container.textContent).toBe(
    `${formatCurrencyAmount(12_000, "EUR")}Refund due ${formatCurrencyAmount(1500, "EUR")}`,
  );
  for (const row of [
    { ...overpaid, documentType: "credit_note" },
    { ...overpaid, matterShare: 3500 },
    { ...overpaid, paidAmount: 1000 },
    { ...invoice, status: "void" },
    { ...invoice, status: "draft" },
    {
      ...invoice,
      status: "paid",
      settlement: { kind: "paid" },
      outstandingAmount: 0,
    },
    { ...invoice, paidAmount: 0, outstandingAmount: invoice.totalAmount },
  ] as const satisfies readonly Invoices[number][]) {
    view.rerender(cell(row));
    expect(view.container.textContent).toBe(
      formatCurrencyAmount(row.matterShare, row.currency),
    );
  }
});

const lead = (invoices: Invoices, complete: boolean) => (
  <IntlProvider locale="en" messages={messages} timeZone="UTC">
    <FormattingProvider locale="en-GB" timeZone="UTC">
      <OutstandingLead
        invoices={invoices}
        complete={complete}
        today="2024-03-30"
      />
    </FormattingProvider>
  </IntlProvider>
);

test("expand the matter's overdue total to see the remaining amounts by age", async () => {
  const invoices = [
    invoice,
    { ...invoice, id: "old", dueDate: "2023-12-01", outstandingAmount: 250 },
    { ...invoice, id: "today", dueDate: "2024-03-30", outstandingAmount: 500 },
  ];
  const view = render(lead(invoices, true));
  expect(screen.getByRole("heading", { level: 2 }).textContent).toContain(
    formatCurrencyAmount(3750, "EUR"),
  );
  expect(screen.getByText(/due 30 Mar 2024/u).textContent).toContain(
    formatCurrencyAmount(500, "EUR"),
  );
  const trigger = screen.getByRole("button", { name: /2 invoices overdue/u });
  expect(trigger.textContent).toContain(formatCurrencyAmount(3250, "EUR"));
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  const labels = messages.billing.invoices.overdueByAge;
  await screen.findByText(labels.through30);
  expect(screen.queryByText(labels.over90)).not.toBeNull();
  expect(screen.queryByText(labels.through60)).toBeNull();
  expect(
    screen.getAllByRole("definition").map((row) => row.textContent),
  ).toEqual([
    `1 invoice overdue · ${formatCurrencyAmount(3000, "EUR")}`,
    `1 invoice overdue · ${formatCurrencyAmount(250, "EUR")}`,
  ]);
  view.rerender(lead(invoices, false));
  expect(view.container.textContent).toBe("");
  view.rerender(lead([{ ...invoice, matterShare: 5000 }], true));
  expect(view.container.textContent).toBe("");
});

test("a refund due on a matter stays visible beside open invoices and on its own", () => {
  const original = {
    ...invoice,
    id: "paid",
    paidAmount: 12_000,
    status: "paid",
    outstandingAmount: 0,
    settlement: { kind: "overpaid", refundAmount: 1500 },
  } as const satisfies Invoices[number];
  const view = render(
    lead([original, { ...original, id: "czk", currency: "CZK" }], true),
  );
  const title = () => screen.getByRole("heading", { level: 2 }).textContent;
  expect(title()).toContain("Refund due");
  expect(screen.queryByText(/due 30 Mar 2024/u)).toBeNull();
  expect(title()).toContain(formatCurrencyAmount(1500, "EUR"));
  expect(title()).toContain(formatCurrencyAmount(1500, "CZK"));
  view.rerender(lead([original, invoice], true));
  expect(title()).toContain(formatCurrencyAmount(3000, "EUR"));
  expect(screen.getByText(/Refund due/u).textContent).toContain(
    formatCurrencyAmount(1500, "EUR"),
  );
  view.rerender(lead([original], false));
  expect(view.container.textContent).toBe("");
  view.rerender(lead([{ ...original, settlement: { kind: "paid" } }], true));
  expect(title()).toBe(messages.billing.invoices.nothingOutstanding);
});

test("remaining amounts with future and missing due dates stay distinct", () => {
  const later = {
    ...invoice,
    dueDate: "2024-03-31",
    paidAmount: 8000,
    outstandingAmount: 3001,
  };
  const credit = {
    ...invoice,
    id: "credit",
    documentType: "credit_note",
    dueDate: null,
    totalAmount: -999,
    matterShare: -999,
    outstandingAmount: 999,
    paidAmount: 0,
  } as const;
  const unscheduled = {
    ...invoice,
    id: "undated",
    dueDate: null,
    currency: "CZK",
    outstandingAmount: 1,
    paidAmount: 11_999,
  };
  const paid = {
    ...invoice,
    id: "paid",
    status: "paid",
    dueDate: null,
    outstandingAmount: 0,
    paidAmount: 12_000,
    settlement: { kind: "paid" },
  } as const;
  const invoices = [later, credit, unscheduled, paid];
  const view = render(lead(invoices, true));
  const labels = messages.billing.invoices;
  expect(screen.getByText(labels.dueLater, { exact: false }).textContent).toBe(
    `${labels.dueLater} · ${formatCurrencyAmount(3001, "EUR")}`,
  );
  expect(
    screen.getByText(labels.withoutDueDate, { exact: false }).textContent,
  ).toBe(`${labels.withoutDueDate} · ${formatCurrencyAmount(1, "CZK")}`);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(lead(invoices, false));
  expect(view.container.textContent).toBe("");
  view.rerender(lead([paid, credit], true));
  expect(view.container.textContent).toBe(labels.nothingOutstanding);
});
