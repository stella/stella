import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { ok } from "node:assert";

import { CAPABILITY_REQUEST_HEADER } from "@stll/api-contract/capability-request";
import type { InvoiceReport } from "@stll/api-contract/invoice-report";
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

test("month navigation downloads the selected preview revision across matters", async () => {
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
        exports.push(await request.json());
        return Response.json({
          downloadUrl: "https://download.example.test/report.zip",
        });
      }
      const month = url.searchParams.get("month") ?? "";
      months.push(month);
      const payment = {
        invoiceId: "2",
        number: "2025-012",
        paidOn: `${month}-03`,
        reference: null,
      };
      return Response.json({
        month,
        basis: "issue",
        revision: month,
        groups: [
          {
            sellerId: "1",
            sellerName: `Černá & Suchý ${month}`,
            currency: "CZK",
            issued: 12_300,
            advances: 0,
            credits: 0,
            vat: 0,
            received: months.length > 2 ? 8800 : 8700,
            refunded: 1500,
            outstanding: 12_300,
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
              },
            ],
            payments: [
              { ...payment, id: "p1", method: "card", amount: 2400 },
              { ...payment, id: "p2", method: "bank_transfer", amount: 2000 },
              { ...payment, id: "p3", method: "card", amount: 4300 },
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
        </IntlProvider>
      </QueryClientProvider>,
    );
    await screen.findByText(/Černá/u);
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
    const labels = messages.billing.invoices.payments;
    fireEvent.click(screen.getByText(`${labels.title} (4)`));
    const received = await screen.findByRole("columnheader", {
      name: messages.billing.accountant.received,
    });
    const table = received.closest("table");
    ok(table);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(
      rows.map((row) =>
        within(row)
          .getAllByRole("cell")
          .map((cell) => cell.textContent),
      ),
    ).toEqual([
      [
        labels.methods.bank_transfer,
        formatCurrencyAmount(2000, "CZK"),
        formatCurrencyAmount(0, "CZK"),
      ],
      [
        labels.methods.card,
        formatCurrencyAmount(6700, "CZK"),
        formatCurrencyAmount(1500, "CZK"),
      ],
    ]);
    await screen.findByText("CN-001");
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
    await screen.findByRole("alert");
    expect(
      screen.queryByRole("button", {
        name: messages.billing.accountant.download,
      }),
    ).toBeNull();
    expect(screen.queryByText("CN-001")).toBeNull();
  } finally {
    click.mockRestore();
  }
});
