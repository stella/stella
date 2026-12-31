import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { ok } from "node:assert";
import { createFormatter } from "use-intl/core";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import {
  type BlockedInvoiceDocument,
  INVOICE_XML_REVIEW_ACCEPT,
  type InvoiceReport,
} from "@stll/api-contract/invoice-report";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/invoices/invoice-1",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, render, fireEvent, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");

const { formatCurrencyAmount } =
  await import("@/components/billing/format-currency");
const { MEDIUM_DATE, plainDateEpoch } =
  await import("@/components/billing/format-plain-date");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { MonthlyReportDialog } = await import("./monthly-report-dialog");
const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  globalThis.fetch = originalFetch;
  await act(async () => cleanup());
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const failures = [
  { title: "total mismatch", received: 8800 },
  { title: "current excess mismatch", excess: 75 },
  { title: "credit note counted as an original", credit: true },
  { title: "duplicate original", reused: true },
  { title: "payment outside month", outsideMonth: true },
  { title: "record date outside month", markerDrift: true },
  { title: "impossible record date", markerDay: "32" },
  { title: "timestamp instead of a record date", markerDay: "03T12:00" },
  {
    title: "same payment also counted as a legacy settlement",
    duplicate: true,
  },
  { title: "wrong month", priorMonth: true },
  { title: "wrong basis", basis: "supply" as const },
];

const affected = [
  {
    invoiceId: "019ccc01-1111-7ee1-8555-123456789011",
    workspaceId: "019ccc01-1111-7ee1-8555-123456789021",
    documentType: "invoice",
    sellerName: "Alfa s.r.o.",
    reason: "reference",
    number: "001",
  },
  {
    invoiceId: "019ccc01-1111-7ee1-8555-123456789012",
    workspaceId: "019ccc01-1111-7ee1-8555-123456789022",
    documentType: "invoice",
    sellerName: "Beta s.r.o.",
    reason: "reference",
    number: "001",
  },
] as const satisfies readonly BlockedInvoiceDocument[];

async function checkReport(
  failure: (typeof failures)[number],
  confirmXml = false,
  affectedInvoices?: readonly BlockedInvoiceDocument[],
) {
  const router = await import("@tanstack/react-router");
  const root = router.createRootRoute();
  const invoice = router.createRoute({
    getParentRoute: () => root,
    path: "/workspaces/$workspaceId/invoices/$invoiceId",
    component: () => null,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([invoice]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const months: string[] = [];
  const exports: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith("/monthly/export")) {
        expect(request.headers.get(CAPABILITY_REQUEST_HEADER)).toBe(
          "invoice-reports.monthly.export",
        );
        if (confirmXml) {
          expect(request.headers.get("Accept")).toBe(INVOICE_XML_REVIEW_ACCEPT);
        } else {
          expect(request.headers.get("Accept")).not.toBe(
            INVOICE_XML_REVIEW_ACCEPT,
          );
        }
        exports.push(await request.json());
        if (confirmXml && exports.length === 1) {
          return Response.json(
            {
              code: "invoice_report_import_unsupported",
              blockedInvoiceNumbers: affectedInvoices?.map(
                (row) => row.number,
              ) ?? ["INV-C", "INV-T"],
              blockedInvoiceDocuments: affectedInvoices,
              message: "XML unavailable",
            },
            { status: 409 },
          );
        }
        return Response.json({
          downloadUrl: "https://download.example.test/report.zip",
        });
      }
      const month = url.searchParams.get("month") ?? "";
      months.push(month);
      const drift = months.length === 3 ? failure : null;
      const previousMonth = months.at(0) ?? month;
      const payment = {
        invoiceId: "2",
        number: "2025-012",
        paidOn: `${month}-03`,
        reference: null,
      };
      return Response.json({
        month: drift?.priorMonth ? previousMonth : month,
        basis: drift?.basis ?? "issue",
        revision: month,
        groups: [
          {
            sellerId: "1",
            sellerName: `Černá & Suchý ${month}`,
            currency: "CZK",
            issued: 24_600,
            advances: 0,
            credits: 0,
            vat: 0,
            received: drift?.received ?? 8700,
            refunded: 1500,
            outstanding: 12_300,
            currentExcess: drift?.excess ?? 750,
            documents: [
              {
                id: "1",
                number: "2026-001",
                documentType: "invoice",
                issueDate: `${month}-01`,
                taxableSupplyDate: null,
                gross: 12_300,
                vat: 0,
                outstanding: 12_300,
                currentExcess: 0,
              },
              {
                id: drift?.reused ? "1" : "2",
                number: "2026-002",
                documentType: drift?.credit ? "credit_note" : "invoice",
                issueDate: `${month}-01`,
                taxableSupplyDate: null,
                gross: 12_300,
                vat: 0,
                outstanding: 0,
                currentExcess: 750,
              },
            ],
            legacySettlements:
              months.length === 1
                ? []
                : [
                    {
                      id: drift?.duplicate ? "p1" : "legacy",
                      invoiceId: "4",
                      number: "INV-LEGACY",
                      recordDate: `${drift?.markerDrift ? previousMonth : month}-${drift?.markerDay ?? "03"}`,
                      amount: 1250,
                    },
                  ],
            payments: [
              {
                ...payment,
                id: "p1",
                method: "card",
                paidOn: drift?.outsideMonth
                  ? `${previousMonth}-04`
                  : `${month}-04`,
                amount: 2400,
              },
              { ...payment, id: "p2", method: "bank_transfer", amount: 2000 },
              { ...payment, id: "p3", method: "card", amount: 3100 },
              { ...payment, id: "p5", method: "card", amount: 1200 },
              {
                ...payment,
                id: "p4",
                invoiceId: "3",
                number: "CN-001",
                method: "card",
                amount: -1500,
              },
            ],
            vatBreakdown: [],
          },
        ],
      } satisfies InvoiceReport);
    },
    { preconnect: originalFetch.preconnect },
  );
  const click = spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
    () => undefined,
  );
  try {
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <router.RouterContextProvider router={appRouter}>
            <FormattingProvider locale="en-GB" timeZone="UTC">
              <AuthenticatedUserProvider
                user={{
                  id: "billing-member",
                  activeOrganizationId: "firm-1",
                  email: "member@example.test",
                  image: null,
                  name: "Member",
                  preferredName: null,
                  timezoneId: "UTC",
                  wordEditShortcut: null,
                }}
              >
                <MonthlyReportDialog
                  grant={ownerGrant(BILLING_MATTER_READ_PERMISSION)}
                  onClose={() => undefined}
                />
              </AuthenticatedUserProvider>
            </FormattingProvider>
          </router.RouterContextProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    await screen.findByText(/Černá/u);
    const accountant = messages.billing.accountant;
    expect(
      screen.queryByText(`${accountant.legacySettlements} (0)`),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.common.datePicker.previousMonth,
      }),
    );
    await waitFor(() => expect(months).toHaveLength(2));
    const selected = months.at(1);
    ok(selected);
    expect(months[0]).not.toBe(selected);
    await screen.findByText(`Černá & Suchý ${selected}`);
    const balance = screen.getByText(accountant.currentExcess, {
      selector: "dt",
    });
    expect(balance.nextElementSibling?.textContent).toBe(
      formatCurrencyAmount(750, "CZK"),
    );
    fireEvent.click(screen.getByText(`${messages.common.documents} (2)`));
    const col = await screen.findByRole("columnheader", {
      name: accountant.currentExcess,
    });
    const documents = col.closest("table");
    ok(documents);
    const headers = within(documents).getAllByRole("columnheader");
    const outstanding = within(documents).getByRole("columnheader", {
      name: accountant.outstanding,
    });
    const invoiceRow = within(documents).getByText("2026-002").closest("tr");
    ok(invoiceRow);
    const cells = within(invoiceRow).getAllByRole("cell");
    expect(cells.at(headers.indexOf(col))?.textContent).toBe(
      formatCurrencyAmount(750, "CZK"),
    );
    expect(cells.at(headers.indexOf(outstanding))?.textContent).toBe(
      formatCurrencyAmount(0, "CZK"),
    );
    const labels = messages.billing.invoices.payments;
    fireEvent.click(screen.getByText(`${labels.title} (5)`));
    const received = await screen.findByRole("columnheader", {
      name: messages.billing.accountant.received,
    });
    const table = received.closest("table");
    ok(table);
    const formatter = createFormatter({ locale: "en-GB", timeZone: "UTC" });
    const date = (day: string) =>
      formatter.dateTime(plainDateEpoch(`${selected}-${day}`), MEDIUM_DATE);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(
      rows.map((row) =>
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
      ),
    ).toEqual([
      [
        date("03"),
        labels.methods.bank_transfer,
        formatCurrencyAmount(2000, "CZK"),
        formatCurrencyAmount(0, "CZK"),
      ],
      [
        date("03"),
        labels.methods.card,
        formatCurrencyAmount(4300, "CZK"),
        formatCurrencyAmount(1500, "CZK"),
      ],
      [
        date("04"),
        labels.methods.card,
        formatCurrencyAmount(2400, "CZK"),
        formatCurrencyAmount(0, "CZK"),
      ],
      [
        messages.billing.total,
        labels.methods.bank_transfer,
        formatCurrencyAmount(2000, "CZK"),
        formatCurrencyAmount(0, "CZK"),
      ],
      [
        messages.billing.total,
        labels.methods.card,
        formatCurrencyAmount(6700, "CZK"),
        formatCurrencyAmount(1500, "CZK"),
      ],
    ]);
    await screen.findByText("CN-001");
    fireEvent.click(screen.getByText(`${accountant.legacySettlements} (1)`));
    await screen.findByText(accountant.legacyHint);
    const markerNumber = await screen.findByText("INV-LEGACY");
    const marker = markerNumber.closest("tr");
    ok(marker);
    expect(
      within(marker)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual(["INV-LEGACY", date("03"), formatCurrencyAmount(1250, "CZK")]);
    if (confirmXml) {
      const select = screen.getByRole("combobox", {
        name: messages.billing.invoices.export.accounting,
      });
      await act(async () => {
        fireEvent.mouseDown(select, { button: 0 });
      });
      const option = await screen.findByRole("option", { name: /pohoda/iu });
      await act(async () => {
        fireEvent.pointerDown(option, { button: 0, pointerType: "mouse" });
        fireEvent.click(option, { button: 0, detail: 1 });
      });
      const download = screen.getByRole("button", {
        name: messages.billing.accountant.download,
      });
      await act(async () => {
        download.focus();
        fireEvent.click(download);
      });
      const refusal = await screen.findByRole("dialog", {
        name: messages.billing.invoiceComposer.xmlBlocked,
      });
      expect(refusal.textContent).toContain("entire monthly ZIP");
      expect(refusal.textContent).toContain(
        messages.billing.accountant.noImport,
      );
      if (affectedInvoices) {
        const links = within(refusal).queryAllByRole("link");
        expect(links.map((link) => link.getAttribute("href"))).toEqual(
          affectedInvoices.map(
            ({ workspaceId, invoiceId }) =>
              `/workspaces/${workspaceId}/invoices/${invoiceId}`,
          ),
        );
        for (const [index, document] of affectedInvoices.entries()) {
          const link = links.at(index);
          ok(link);
          expect(link.closest("li")?.textContent).toContain(
            document.reason === "number"
              ? messages.billing.invoiceComposer.xmlNumber
              : messages.billing.invoiceComposer.xmlReference,
          );
          expect(link.textContent).toContain(
            document.documentType === "credit_note"
              ? messages.billing.numberSeries.creditNote
              : messages.billing.numberSeries.invoice,
          );
          expect(link.textContent).toContain(document.number);
          if (document.sellerName) {
            expect(link.textContent).toContain(document.sellerName);
          }
        }
      } else {
        expect(refusal.textContent).toContain("INV-C");
        expect(refusal.textContent).toContain("INV-T");
      }
      expect(click).not.toHaveBeenCalled();
      expect(exports).toEqual([
        {
          month: selected,
          revision: selected,
          basis: "issue",
          format: "pohoda",
        },
      ]);
      return;
    }
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.billing.accountant.download,
      }),
    );
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(exports).toEqual([
      { month: selected, revision: selected, basis: "issue", format: "none" },
    ]);
    fireEvent.click(
      screen.getByRole("button", {
        name: messages.common.datePicker.previousMonth,
      }),
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(messages.workspaces.views.exportFailed);
    expect(
      screen.queryByRole("button", {
        name: messages.billing.accountant.download,
      }),
    ).toBeNull();
    expect(screen.queryByText("CN-001")).toBeNull();
    expect(screen.queryByText("INV-LEGACY")).toBeNull();
    fireEvent.click(
      within(alert).getByRole("button", { name: messages.common.retry }),
    );
    await screen.findByRole("button", {
      name: messages.billing.accountant.download,
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(months.at(-1)).toBe(months.at(-2));
    expect(exports).toHaveLength(1);
  } finally {
    click.mockRestore();
  }
}
for (const failure of failures) {
  test(`month navigation downloads the selected preview and retries after ${failure.title}`, async () => {
    await checkReport(failure);
  });
}

test("a refused XML archive shows every affected invoice without a download", async () => {
  await checkReport({ title: "wrong month", priorMonth: true }, true);
});

test("a refused month distinguishes two sellers whose invoices are both 001", async () => {
  await checkReport({ title: "wrong month", priorMonth: true }, true, affected);
});

test("identical seller names and missing sellers retain exact invoice links", async () => {
  await checkReport({ title: "wrong month", priorMonth: true }, true, [
    affected[0],
    {
      ...affected[1],
      documentType: "credit_note",
      sellerName: affected[0].sellerName,
    },
    {
      ...affected[1],
      sellerName: null,
      reason: "number",
      number: "INV-2026-001-0045",
      invoiceId: "019ccc01-1111-7ee1-8555-123456789013",
    },
  ]);
});
