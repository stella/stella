import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { InfiniteQueryObserver, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { invoicesInfiniteOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { INVOICE_PREFILL_PERMISSION } =
  await import("@/lib/organization/permissions/permission-grant");
const { AdvanceInvoiceDialog } = await import("./advance-invoice-dialog");

const PREFILL_GRANT = ownerGrant(INVOICE_PREFILL_PERMISSION);
const WORKSPACE = "019086ce-4321-7000-8000-000000000001";
const OTHER_WORKSPACE = "019086ce-4321-7000-8000-000000000009";
const INVOICE = "019086ce-4321-7000-8000-000000000002";

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

test.each([{ outcome: "created" }, { outcome: "refused" }])(
  "creating an advance invoice reads the matter's invoices back once ($outcome)",
  async ({ outcome }) => {
    const base = `/v1/invoices/${WORKSPACE}`;
    const calls: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        calls.push(`${request.method} ${pathname}`);
        if (request.method === "PUT" && pathname === base) {
          return outcome === "refused"
            ? Response.json({ message: "Refused" }, { status: 409 })
            : Response.json({ id: INVOICE });
        }
        if (request.method === "POST") {
          return Response.json({});
        }
        if (pathname === `${base}/prefill`) {
          return Response.json({
            invoiceDate: "2026-10-01",
            currency: "EUR",
            vat: { vatRateBps: 2100, vatTreatment: "standard" },
          });
        }
        return Response.json({ items: [], nextCursor: null, limit: 50 });
      },
      { preconnect: () => undefined },
    );
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
    const stops = [WORKSPACE, OTHER_WORKSPACE].map((workspaceId) =>
      new InfiniteQueryObserver(
        client,
        invoicesInfiniteOptions(PREFILL_GRANT, {
          workspaceId,
          limit: 50,
          documentType: null,
        }),
      ).subscribe(() => undefined),
    );
    let open = true;
    const root = router.createRootRoute({ component: router.Outlet });
    const page = router.createRoute({
      getParentRoute: () => root,
      path: "/",
      component: () => (
        <AdvanceInvoiceDialog
          grant={PREFILL_GRANT}
          onOpenChange={(next) => {
            open = next;
          }}
          open
          workspaceId={WORKSPACE}
        />
      ),
    });
    const invoice = router.createRoute({
      getParentRoute: () => root,
      path: "/workspaces/$workspaceId/invoices/$invoiceId",
      component: () => null,
    });
    const appRouter = router.createRouter({
      routeTree: root.addChildren([page, invoice]),
      history: router.createMemoryHistory({ initialEntries: ["/"] }),
      isServer: false,
    });
    await appRouter.load();
    const reads = (workspaceId: string) =>
      calls.filter((call) => call === `GET /v1/invoices/${workspaceId}`).length;
    try {
      render(
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <router.RouterProvider router={appRouter} />
            </FormattingProvider>
          </IntlProvider>
        </QueryClientProvider>,
      );
      const [description, amount] = await screen.findAllByRole("textbox");
      if (description === undefined || amount === undefined) {
        throw new TypeError("Expected the description and amount fields");
      }
      await act(async () => {
        fireEvent.change(description, { target: { value: "Retainer" } });
      });
      await act(async () => {
        fireEvent.change(amount, { target: { value: "500" } });
      });
      expect(reads(WORKSPACE)).toBe(1);
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", {
            name: messages.billing.invoices.advance.create,
          }),
        );
      });
      await waitFor(() => expect(calls).toContain(`PUT ${base}`));
      await waitFor(() => {
        expect(client.isMutating()).toBe(0);
        expect(client.isFetching()).toBe(0);
      });

      const created = outcome === "created";
      expect(reads(WORKSPACE)).toBe(created ? 2 : 1);
      expect(reads(OTHER_WORKSPACE)).toBe(1);
      expect(open).toBe(!created);
      expect(appRouter.state.location.pathname).toBe(
        created ? `/workspaces/${WORKSPACE}/invoices/${INVOICE}` : "/",
      );
    } finally {
      for (const stop of stops) {
        stop();
      }
      client.clear();
    }
  },
);
