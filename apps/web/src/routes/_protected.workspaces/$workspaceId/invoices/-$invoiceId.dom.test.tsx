import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { toSafeId } from "@/lib/safe-id";
import type { InvoiceSends } from "@/lib/workspaces/queries/invoices";
import type { OrganizationSettings } from "@/queries/organization-settings";

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-1/invoices/invoice-1",
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const WORKSPACE_ID = "019a0000-0000-7000-8000-000000000001";
const INVOICE_ID = "019a0000-0000-7000-8000-000000000002";
const ORIGINAL_FETCH = globalThis.fetch;
const requests: string[] = [];
const invoiceUpdates: unknown[] = [];
const bootstrapFetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

globalThis.fetch = bootstrapFetch;

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, render, waitFor, fireEvent, act } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { parseTimeZoneId } = await import("@stll/time");
const { panic } = await import("better-result");

const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { invoiceByIdOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { Route: invoiceRoute } =
  await import("@/routes/_protected.workspaces/$workspaceId/invoices/$invoiceId");

type Invoice = Awaited<
  ReturnType<NonNullable<ReturnType<typeof invoiceByIdOptions>["queryFn"]>>
>;

const invoice = {
  id: toSafeId<"invoice">(INVOICE_ID),
  workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
  clientId: null,
  organizationId: toSafeId<"organization">(
    "019a0000-0000-7000-8000-000000000003",
  ),
  externalSource: null,
  externalId: null,
  externalChangeKey: null,
  importedAt: null,
  status: "sent",
  documentType: "invoice",
  currency: "EUR",
  language: "en",
  invoiceNumber: "INV-2026-001",
  invoiceDate: "2026-01-15",
  dueDate: "2026-02-15",
  taxableSupplyDate: null,
  reference: null,
  originalInvoiceId: null,
  correctsInvoiceId: null,
  sellerProfileId: null,
  buyerName: "Kovář Legal",
  buyerRegistrationId: null,
  buyerTaxId: null,
  buyerVatId: null,
  buyerAddressLine1: null,
  buyerAddressLine2: null,
  buyerCity: null,
  buyerPostalCode: null,
  buyerCountry: null,
  billingMode: "hourly",
  flatFeeAmount: null,
  notes: null,
  vatExchangeRate: null,
  vatExchangeRateSource: null,
  vatExchangeRateDate: null,
  vatExchangeRateReference: null,
  vatExchangeRateTaxPoint: null,
  netAmount: cents(0),
  vatAmount: cents(0),
  totalAmount: cents(0),
  totals: {
    netAmountMinor: cents(0),
    vatAmountMinor: cents(0),
    grossAmountMinor: cents(0),
    vatBreakdown: [],
  },
  lines: [],
  timeEntries: [],
  expenses: [],
  payments: [],
  paidAmount: cents(0),
  refundedAmount: cents(0),
  refundLimit: null,
  outstandingAmount: cents(0),
  settlement: { kind: "open" },
  originalInvoice: null,
  correctedInvoice: null,
  creditNotes: { type: "complete", rows: [] },
  advanceDeductions: [],
  deductibleAdvances: { type: "complete", rows: [] },
  deductedBy: { type: "complete", rows: [] },
  removal: { type: "correct-only" },
  sentAt: "2026-01-15T10:00:00.000Z",
  paidAt: null,
  finalizedAt: "2026-01-15T10:00:00.000Z",
  createdAt: "2026-01-15T10:00:00.000Z",
  updatedAt: "2026-01-15T10:00:00.000Z",
} satisfies Invoice;

afterEach(() => {
  cleanup();
  globalThis.fetch = bootstrapFetch;
  requests.length = 0;
  invoiceUpdates.length = 0;
});

afterAll(async () => {
  globalThis.fetch = ORIGINAL_FETCH;
  await unregisterDomEnvironment();
});

const mountInvoice = async (
  role: "external" | "member",
  deploymentEnabled = true,
  grantEnabled = true,
  existingSends: InvoiceSends["items"] = [],
  shownInvoice: Invoice = invoice,
) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const pathname = new URL(request.url).pathname;
      requests.push(pathname);
      if (pathname.endsWith("/sends")) {
        return role === "external"
          ? Response.json({ message: "Unavailable" }, { status: 403 })
          : Response.json({
              items: existingSends,
              nextCursor: null,
              limit: 50,
              defaultRecipients: [],
              replyTo: "member@example.test",
            } satisfies InvoiceSends);
      }
      if (pathname.startsWith("/api/auth/")) {
        return Response.json(null);
      }
      if (request.method === "PATCH" && pathname.endsWith(INVOICE_ID)) {
        invoiceUpdates.push(await request.json());
        return Response.json({ id: INVOICE_ID });
      }
      return Response.json(
        {
          message: `Unexpected invoice detail request: ${request.method} ${pathname}`,
        },
        { status: 500 },
      );
    },
    { preconnect: () => undefined },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(roleOptions.queryKey, role);
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: invoice.organizationId,
      userId: "member-1",
    }).queryKey,
    {
      declaredFeatureIds: ["invoice-links"],
      deploymentFeatures: {
        legalLists: false,
        invoiceLinks: deploymentEnabled,
      },
      capabilities: {
        "invoice-links": { status: grantEnabled ? "enabled" : "hidden" },
      },
      documentProcessingMode: "off",
      matterNumberPattern: "{year}/{number}",
      documentNamePattern: null,
      matterNumberPadding: 3,
      matterNumberingEnabled: false,
      notificationDetailsHidden: false,
      practiceJurisdictions: [],
      promptCachingEnabled: true,
      aiInstructions: "",
      aiInstructionsMaxLength: 3000,
      managedAIResidency: "eu",
      memoryExtractionEnabled: false,
      localRunMaxApprovalMode: "full_auto",
      localRunNetwork: { mode: "open" },
      desktopAIActions: "preferred",
      timeMinimumUnitMinutes: 1,
      timeEditWindowDays: 30,
      timeLockedThroughMonth: null,
      timeNarrativeRequired: false,
      timeZone: parseTimeZoneId("UTC") ?? panic("UTC fixture must exist"),
      primaryJurisdictionTimeZone:
        parseTimeZoneId("UTC") ?? panic("UTC fixture must exist"),
      timeZoneSource: "organization",
    } satisfies OrganizationSettings,
  );
  client.setQueryData(
    invoiceByIdOptions(WORKSPACE_ID, INVOICE_ID).queryKey,
    shownInvoice,
  );

  const component = invoiceRoute.options.component;
  if (!component) {
    throw new Error("Invoice detail route must declare a component");
  }
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
  });
  const page = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId/invoices/$invoiceId",
    component,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren([page])]),
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE_ID}/invoices/${INVOICE_ID}`],
    }),
    isServer: false,
  });
  await appRouter.load();
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: invoice.organizationId,
              email: "member@example.test",
              id: "member-1",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { client, view };
};

test("a read-only member opens a sent invoice without requesting send history", async () => {
  const { client, view } = await mountInvoice("external");

  expect(await view.findByText(invoice.invoiceNumber)).toBeDefined();
  expect(requests.some((pathname) => pathname.endsWith("/sends"))).toBe(false);
  expect(
    view.queryByText(messages.billing.invoices.sending.historyTitle),
  ).toBeNull();
  expect(
    view.queryByText(messages.billing.invoices.sending.loadFailed),
  ).toBeNull();
  view.unmount();
  client.clear();
});

test("a member with invoice update permission loads send history", async () => {
  const { client, view } = await mountInvoice("member");

  expect(
    await view.findByText(messages.billing.invoices.sending.historyTitle),
  ).toBeDefined();
  await waitFor(() => {
    expect(requests.some((pathname) => pathname.endsWith("/sends"))).toBe(true);
  });
  expect(
    view.queryByText(messages.billing.invoices.sending.historyEmpty),
  ).toBeDefined();
  view.unmount();
  client.clear();
});

const draftInvoice = {
  ...invoice,
  status: "draft",
  notes: "Opening notes",
  sentAt: null,
  finalizedAt: null,
} satisfies Invoice;

const openEditForm = async () => {
  const mounted = await mountInvoice("member", true, true, [], draftInvoice);
  const edit = await mounted.view.findByRole("button", {
    name: messages.billing.invoices.editInvoice,
  });
  await act(async () => {
    fireEvent.click(edit);
  });
  await mounted.view.findByLabelText(messages.common.reference);
  return mounted;
};

test("editing an invoice saves only the edited fields and keeps a colleague's newer ones", async () => {
  const { client, view } = await openEditForm();
  fireEvent.change(view.getByLabelText(messages.common.reference), {
    target: { value: "PO-42" },
  });
  // A colleague's change arrives while the form is open.
  await act(async () => {
    client.setQueryData(invoiceByIdOptions(WORKSPACE_ID, INVOICE_ID).queryKey, {
      ...draftInvoice,
      dueDate: "2026-03-01",
      notes: "Newer notes",
    });
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  });

  await waitFor(() => {
    expect(invoiceUpdates).toEqual([{ reference: "PO-42" }]);
  });
  view.unmount();
  client.clear();
});

test("a field put back to its opening value keeps a colleague's newer one", async () => {
  const { client, view } = await openEditForm();
  const notes = view.getByLabelText(messages.common.notes);
  fireEvent.change(notes, { target: { value: "Typed by mistake" } });
  await act(async () => {
    client.setQueryData(invoiceByIdOptions(WORKSPACE_ID, INVOICE_ID).queryKey, {
      ...draftInvoice,
      notes: "Newer notes",
    });
  });
  fireEvent.change(notes, { target: { value: draftInvoice.notes } });
  fireEvent.change(view.getByLabelText(messages.common.reference), {
    target: { value: "PO-42" },
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  });

  await waitFor(() => {
    expect(invoiceUpdates).toEqual([{ reference: "PO-42" }]);
  });
  view.unmount();
  client.clear();
});

test("spaces added around an invoice field are not an edit", async () => {
  const { client, view } = await openEditForm();
  fireEvent.change(view.getByLabelText(messages.common.notes), {
    target: { value: `${draftInvoice.notes}  ` },
  });
  fireEvent.change(view.getByLabelText(messages.common.reference), {
    target: { value: "PO-42" },
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  });

  await waitFor(() => {
    expect(invoiceUpdates).toEqual([{ reference: "PO-42" }]);
  });
  view.unmount();
  client.clear();
});

test("clearing an invoice field sends null for that field alone", async () => {
  const { client, view } = await openEditForm();
  fireEvent.change(view.getByLabelText(messages.common.notes), {
    target: { value: "" },
  });
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  });

  await waitFor(() => {
    expect(invoiceUpdates).toEqual([{ notes: null }]);
  });
  view.unmount();
  client.clear();
});

for (const deploymentEnabled of [false, true]) {
  for (const grantEnabled of [false, true]) {
    test(`invoice email controls follow deployment availability ${deploymentEnabled}, grant ${grantEnabled}`, async () => {
      const { client, view } = await mountInvoice(
        "member",
        deploymentEnabled,
        grantEnabled,
        [
          {
            id: toSafeId<"invoiceSend">("019a0000-0000-7000-8000-000000000004"),
            recipients: ["billing@example.test"],
            failedRecipients: [],
            message: null,
            replyTo: "member@example.test",
            language: "en",
            deliveryStatus: "delivered",
            linkStatus: "active",
            sentBy: null,
            createdAt: "2026-10-30T10:00:00Z",
            expiresAt: "2026-11-30T10:00:00Z",
            revokedAt: null,
            firstViewedAt: null,
          },
        ],
      );
      expect(await view.findByText(invoice.invoiceNumber)).toBeDefined();
      const send = view.queryByRole("button", {
        name: messages.billing.invoices.sendByEmail,
      });
      expect(send !== null).toBe(deploymentEnabled && grantEnabled);
      expect(
        await view.findByText(messages.billing.invoices.sending.historyTitle),
      ).toBeDefined();
      expect(
        await view.findByRole("button", {
          name: messages.billing.invoices.sending.revoke,
        }),
      ).toBeDefined();
      expect(
        view.queryByRole("button", {
          name: messages.billing.invoices.sending.sendAgain,
        }) !== null,
      ).toBe(deploymentEnabled && grantEnabled);
      if (send !== null) {
        await act(async () => {
          fireEvent.click(send);
        });
        expect(await view.findByRole("dialog")).toBeDefined();
        expect(
          await view.findByText(messages.billing.invoices.sending.recipients),
        ).toBeDefined();
      } else {
        expect(view.queryByRole("dialog")).toBeNull();
      }
      view.unmount();
      client.clear();
    });
  }
}
