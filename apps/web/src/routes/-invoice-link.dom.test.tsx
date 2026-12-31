import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, expect, setSystemTime, spyOn, test } from "bun:test";
import * as v from "valibot";

import { INVOICE_EXPORT_FORMATS } from "@stll/api-contract/invoice-report";
import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/invoice-link" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const clipboard = await import("@stll/clipboard");
const { renderToStaticMarkup } = await import("react-dom/server");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { qrImageSource } = await import("./-invoice-link.logic");
const { InvoiceSummary, invoiceLinkViewOptions } =
  await import("./-invoice-link.page");

const invoice = {
  title: "Invoice 2026-18",
  language: "en",
  dir: "ltr",
  documentType: "invoice",
  settlement: { kind: "open" },
  refunded: null,
  outstandingAmount: cents(12_000),
  seller: "Legal practice",
  buyer: { label: "Customer", value: "Client" },
  meta: [{ label: "Invoice number", value: "2026-18" }],
  totals: [
    { label: "Net", value: "EUR 100.00" },
    { label: "VAT", value: "EUR 20.00" },
    { label: "Total", value: "EUR 120.00" },
  ],
  payment: null,
  files: {
    pdf: {
      fileName: v.parse(
        v.pipe(v.string(), v.brand("SanitizedFileName")),
        "2026-18.pdf",
      ),
    },
    eInvoice: null,
  },
  expiresAt: "2026-11-01T00:00:00.000Z",
} satisfies ComponentProps<typeof InvoiceSummary>["invoice"];

afterAll(unregisterDomEnvironment);

type Summary = ComponentProps<typeof InvoiceSummary>["invoice"];

const SummaryPage = ({
  client,
  summary,
}: {
  client: InstanceType<typeof QueryClient>;
  summary: Summary;
}) => (
  <QueryClientProvider client={client}>
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <InvoiceSummary invoice={summary} token={"0f".repeat(32)} />
      </FormattingProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const renderSummary = (summary: Summary) => {
  const client = new QueryClient();
  const markup = renderToStaticMarkup(
    <SummaryPage client={client} summary={summary} />,
  );
  client.clear();
  const host = document.createElement("div");
  // safe-html: React renderToStaticMarkup escapes this test's fixed invoice values.
  host.innerHTML = markup;
  return host;
};

test.each(
  INVOICE_EXPORT_FORMATS.filter(
    (format) => format === "isdoc" || format === "ubl",
  ),
)("a %s download identifies the file beside the PDF", (format) => {
  const fileName = v.parse(
    v.pipe(v.string(), v.brand("SanitizedFileName")),
    format === "ubl"
      ? "invoice-2026-18-ubl.xml"
      : "invoice-2026-18-isdoc.isdoc",
  );
  const host = renderSummary({
    ...invoice,
    files: { pdf: invoice.files.pdf, eInvoice: { format, fileName } },
  });
  const labels = [...host.querySelectorAll("button")].map(
    (button) => button.textContent,
  );
  expect(labels).toContain(messages.invoiceLink.downloadEInvoice[format]);
  expect(labels).not.toContain(
    messages.invoiceLink.downloadEInvoice[format === "ubl" ? "isdoc" : "ubl"],
  );
  expect(labels).toContain(messages.templates.downloadPdf);
});

test("a fully credited invoice says nothing is due and requests no payment", () => {
  const host = renderSummary({
    ...invoice,
    settlement: { kind: "credited" },
    outstandingAmount: cents(0),
  });
  expect(title(host)).toBe(messages.invoiceLink.credited);
  expect(host.textContent).toContain(messages.invoiceLink.creditedDescription);
  expect(host.textContent).not.toContain(messages.invoiceLink.paid);
  expect(host.querySelector("img")).toBeNull();
  const open = renderSummary(invoice);
  expect(open.textContent).not.toContain(messages.invoiceLink.credited);
});

test("a partial refund distinguishes the amount returned from the amount still owed", () => {
  const host = renderSummary({
    ...invoice,
    refunded: "EUR 10.00",
    settlement: { kind: "overpaid", refund: "EUR 20.00" },
    outstandingAmount: cents(0),
  });
  expect(host.textContent).toContain(
    messages.billing.refunds.summary.replace("{amount}", "EUR 10.00"),
  );
  expect(title(host)).toBe(
    messages.invoiceLink.overpaid.replace("{amount}", "EUR 20.00"),
  );
  expect(host.textContent).toContain(messages.invoiceLink.overpaidDescription);
  expect(host.querySelector("img")).toBeNull();
});

const PAYMENT = {
  label: "Payment",
  amountDue: { label: "Amount due", value: "EUR 120.00" },
  dueBy: { label: "Due by", value: "8 January 2027" },
  details: [
    { label: "IBAN", value: "NL00 EXMP 0000 0000 00" },
    { label: "Payment reference", value: "202618" },
  ],
  qrSvg: "<svg>120</svg>",
} satisfies NonNullable<Summary["payment"]>;

const statedFacts = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('[role="term"]'), (term) => [
    term.textContent,
    term.parentElement?.querySelector('[role="definition"]')?.textContent,
  ]);

const title = (host: HTMLElement) => host.querySelector("h1")?.textContent;

test("an open invoice leads with what is due and by when, and states each fact once", () => {
  const host = renderSummary({ ...invoice, payment: PAYMENT });
  expect(title(host)).toBe("Amount due EUR 120.00");
  expect(host.querySelector("header")?.textContent).toContain(
    "Due by 8 January 2027",
  );
  expect(statedFacts(host)).toEqual(
    [...PAYMENT.details, invoice.buyer, ...invoice.meta, ...invoice.totals].map(
      ({ label, value }) => [label, value],
    ),
  );
  expect(host.querySelector("img")?.getAttribute("src")).toBe(
    qrImageSource(PAYMENT.qrSvg),
  );
});

test("an invoice without a customer starts with its first stated fact", () => {
  const host = renderSummary({ ...invoice, buyer: null });
  expect(statedFacts(host)).toEqual(
    [...invoice.meta, ...invoice.totals].map(({ label, value }) => [
      label,
      value,
    ]),
  );
});

test("each payment detail is copied by a button that names it", async () => {
  const client = new QueryClient();
  const copied = spyOn(clipboard, "copyToClipboard").mockResolvedValue(
    Result.ok(undefined),
  );
  try {
    const ui = render(
      <SummaryPage
        client={client}
        summary={{ ...invoice, payment: PAYMENT }}
      />,
    );
    for (const { label, value } of PAYMENT.details) {
      fireEvent.click(
        ui.getByRole("button", { name: `${messages.common.copy}: ${label}` }),
      );
      await waitFor(() => expect(copied.mock.lastCall?.[0]).toBe(value));
    }
    expect(copied).toHaveBeenCalledTimes(PAYMENT.details.length);
  } finally {
    copied.mockRestore();
    cleanup();
    client.clear();
  }
});

test("the invoice's own words keep its language and direction", () => {
  const host = renderSummary({
    ...invoice,
    dir: "rtl",
    language: "ar",
    payment: PAYMENT,
  });
  for (const text of [invoice.seller, PAYMENT.amountDue.value]) {
    const holder = Array.from(host.querySelectorAll("header [lang]")).find(
      (node) => node.textContent.includes(text),
    );
    expect(holder?.getAttribute("lang")).toBe("ar");
    expect(holder?.getAttribute("dir")).toBe("rtl");
  }
});

test("a partly paid invoice states the rest beside the total it differs from", () => {
  const rest = { ...PAYMENT.amountDue, value: "EUR 20.00" };
  const host = renderSummary({
    ...invoice,
    outstandingAmount: cents(2000),
    payment: { ...PAYMENT, amountDue: rest },
  });
  expect(title(host)).toBe("Amount due EUR 20.00");
  expect(statedFacts(host).slice(-2)).toEqual([
    ["Total", "EUR 120.00"],
    [rest.label, rest.value],
  ]);
});

test("a document that asks for no payment is headed by its own name, once", () => {
  const host = renderSummary(invoice);
  expect(title(host)).toBe(invoice.title);
  expect(host.textContent.split(invoice.title)).toHaveLength(2);
});

test("a revisit after the freshness window shows the current balance and payment request", async () => {
  const client = new QueryClient();
  const opened = {
    ...invoice,
    payment: PAYMENT,
  } satisfies ComponentProps<typeof InvoiceSummary>["invoice"];
  const partlyPaid = {
    ...opened,
    outstandingAmount: cents(2000),
    payment: {
      ...opened.payment,
      amountDue: { ...PAYMENT.amountDue, value: "EUR 20.00" },
      qrSvg: "<svg>20</svg>",
    },
  } satisfies ComponentProps<typeof InvoiceSummary>["invoice"];
  let current: ComponentProps<typeof InvoiceSummary>["invoice"] = opened;
  let views = 0;
  const options = invoiceLinkViewOptions("0f".repeat(32), async () => {
    views += 1;
    return await Promise.resolve(current);
  });
  try {
    setSystemTime(new Date("2026-10-30T10:00:00Z"));
    expect(await client.query(options)).toEqual(opened);
    current = partlyPaid;
    // Repeat renders inside the window reuse the audited view.
    setSystemTime(new Date("2026-10-30T10:00:30Z"));
    expect(await client.query(options)).toEqual(opened);
    expect(views).toBe(1);
    setSystemTime(new Date("2026-10-30T10:01:01Z"));
    expect(await client.query(options)).toEqual(partlyPaid);
    expect(views).toBe(2);
  } finally {
    setSystemTime();
    client.clear();
  }
});
