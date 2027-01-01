import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import type { BlockedInvoiceDocument } from "@stll/api-contract/invoice-report";
import { cents } from "@stll/money";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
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

const { onlineManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createAppQueryClient } = await import("@/lib/react-query");
const { cleanup, render, waitFor, fireEvent, act, within } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { createTranslator, IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { parseTimeZoneId } = await import("@stll/time");
const { panic } = await import("better-result");

const { activeMemberOptions, roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { invoiceByIdOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { Route: invoiceRoute } =
  await import("@/routes/_protected.workspaces/$workspaceId/invoices/$invoiceId");

const GRANT = ownerGrant(BILLING_MATTER_READ_PERMISSION);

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
  settlementAccountId: null,
  settlementScheme: null,
  settlementIban: null,
  settlementBic: null,
  settlementAccountNumber: null,
  settlementSortCode: null,
  settlementRoutingNumber: null,
  settlementAccountType: null,
  settlementBankName: null,
  settlementSnapshottedAt: null,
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
  creditNoteFinal: false,
  advanceDeductions: [],
  deductibleAdvances: { type: "complete", rows: [] },
  deductedBy: { type: "complete", rows: [] },
  removal: { type: "correct-only" },
  workOnRemoval: { type: "freed" },
  replacementIssue: null,
  draftNumber: null,
  creditNoteReplacement: null,
  sentAt: "2026-01-15T10:00:00.000Z",
  paidAt: null,
  finalizedAt: "2026-01-15T10:00:00.000Z",
  createdAt: "2026-01-15T10:00:00.000Z",
  updatedAt: "2026-01-15T10:00:00.000Z",
} satisfies Invoice;

afterEach(() => {
  cleanup();
  setSystemTime();
  globalThis.fetch = bootstrapFetch;
  requests.length = 0;
  invoiceUpdates.length = 0;
});

afterAll(async () => {
  globalThis.fetch = ORIGINAL_FETCH;
  await unregisterDomEnvironment();
});

type InvoiceStatus = Invoice["status"];

/** The moves and the refusal of apps/api/src/handlers/invoices/transition.ts. */
const API_TRANSITIONS: Record<
  string,
  { from: readonly InvoiceStatus[]; to: InvoiceStatus }
> = {
  finalize: { from: ["draft"], to: "finalized" },
  send: { from: ["finalized"], to: "sent" },
  void: { from: ["finalized", "sent", "paid"], to: "void" },
  revert_to_draft: { from: ["finalized"], to: "draft" },
};

type LostReply = "before_commit" | "after_commit";

type LostAs = "connection" | "crash";

const LOSSES = [{ lostAs: "connection" }, { lostAs: "crash" }] as const;

/** The API answers every failure it cannot name with this crash: see
 *  API_ERROR_CODE.internalServerError in apps/api/src/lib/api-handlers.ts. */
const loseReply = (lostAs: LostAs): Response => {
  if (lostAs === "connection") {
    throw new TypeError("Connection lost while the status changed");
  }
  return Response.json(
    { code: "internal_server_error", message: "Internal server error" },
    { status: 500 },
  );
};

/** One stored invoice whose transition replies and reads can be lost. */
class InvoiceStatusServer {
  readonly actions: string[] = [];
  lostReply: LostReply | null = null;
  lostAs: LostAs = "connection";
  readable = true;
  /** Whether opening the page first reads the invoice, as the route does. */
  routeReads = false;
  readonly original: Invoice;
  status: InvoiceStatus;
  updatedAt: Invoice["updatedAt"];
  buyerName: Invoice["buyerName"];
  totalAmount: Invoice["totalAmount"];
  /** Holds back the answer to every read until it settles. */
  held: Promise<undefined> | undefined;
  /** The version each transition was decided on. */
  readonly versions: unknown[] = [];
  readonly requests: unknown[] = [];

  constructor(original: Invoice) {
    this.original = original;
    this.status = original.status;
    this.updatedAt = original.updatedAt;
    this.buyerName = original.buyerName;
    this.totalAmount = original.totalAmount;
  }

  async answer(request: Request): Promise<Response> {
    if (request.method === "GET") {
      if (!this.readable) {
        throw new TypeError("Connection lost while reading the invoice");
      }
      await this.held;
      return Response.json({
        ...this.original,
        status: this.status,
        buyerName: this.buyerName,
        totalAmount: this.totalAmount,
        updatedAt: this.updatedAt,
      });
    }
    const body: unknown = await request.json();
    const action =
      typeof body === "object" && body !== null && "action" in body
        ? String(body.action)
        : panic("A transition names its action");
    this.actions.push(action);
    this.requests.push(body);
    const version =
      typeof body === "object" && body !== null && "expectedUpdatedAt" in body
        ? body.expectedUpdatedAt
        : undefined;
    this.versions.push(version);
    const lost = this.lostReply;
    this.lostReply = null;
    if (lost === "before_commit") {
      return loseReply(this.lostAs);
    }
    const move =
      API_TRANSITIONS[
        action === "finalize_with_payment_instruction" ? "finalize" : action
      ] ?? panic("Unknown invoice action", action);
    if (!move.from.includes(this.status)) {
      return Response.json(
        {
          code: "invoice_transition_unavailable",
          message: `Cannot ${action} invoice from its current status`,
        },
        { status: 409 },
      );
    }
    if (version !== undefined && version !== this.updatedAt) {
      return Response.json(
        { code: "version_conflict", message: "Invoice changed" },
        { status: 409 },
      );
    }
    this.status = move.to;
    if (lost === "after_commit") {
      return loseReply(this.lostAs);
    }
    return Response.json({ id: INVOICE_ID });
  }
}

/** Runs the route's own loader, which is typed for the whole app's router. */
const loadInvoiceRoute = async (
  queryClient: InstanceType<typeof QueryClient>,
  params: { workspaceId: string; invoiceId: string },
): Promise<void> => {
  const loader: unknown = invoiceRoute.options.loader;
  if (typeof loader !== "function") {
    return panic("The invoice route declares a loader");
  }
  await Reflect.apply(loader, undefined, [
    { context: { queryClient }, params },
  ]);
};

const mountInvoice = async (
  role: "external" | "member",
  deploymentEnabled = true,
  grantEnabled = true,
  existingSends: InvoiceSends["items"] = [],
  shownInvoice: Invoice = invoice,
  statusServer?: InvoiceStatusServer,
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
      if (statusServer !== undefined && pathname.includes(INVOICE_ID)) {
        return await statusServer.answer(request);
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
    defaultOptions: {
      // Without a connection a write fails at once, as in the app.
      ...createAppQueryClient().getDefaultOptions(),
      queries: { retry: false, staleTime: Infinity },
    },
  });
  client.setQueryData(roleOptions.queryKey, role);
  client.setQueryData(activeMemberOptions.queryKey, {
    id: "membership-1",
    organizationId: invoice.organizationId,
    role,
    billingAccess: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    userId: "member-1",
    user: {
      id: "member-1",
      email: "member@example.test",
      name: "Member",
      image: undefined,
    },
  });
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
      protectAiActivity: false,
      notificationDetailsHidden: false,
      citationStyle: null,
      myCitationStyle: null,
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
    invoiceByIdOptions(GRANT, {
      workspaceId: WORKSPACE_ID,
      invoiceId: INVOICE_ID,
    }).queryKey,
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
    loader: async ({ params }) => {
      if (statusServer?.routeReads === true) {
        await loadInvoiceRoute(client, params);
      }
    },
  });
  const elsewhere = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/elsewhere",
    component: () => null,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([page, elsewhere]),
    ]),
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE_ID}/invoices/${INVOICE_ID}`],
    }),
    isServer: false,
  });
  await appRouter.load();
  const renderInvoice = () =>
    render(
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
  const view = await act(async () => renderInvoice());
  return { client, view, history: appRouter.history };
};

test("overdue follows the organization across midnight on the same device", async () => {
  setSystemTime(new Date("2026-02-15T10:30:00Z"));
  const { client, view } = await mountInvoice("external", true, true, [], {
    ...invoice,
    totalAmount: cents(10_000),
    outstandingAmount: cents(10_000),
  });
  const overdue = messages.billing.invoices.overdue;
  await view.findByText(invoice.invoiceNumber);
  expect(view.queryByText(overdue)).toBeNull();
  const { queryKey } = organizationSettingsOptions({
    organizationId: invoice.organizationId,
    userId: "member-1",
  });
  const settings =
    client.getQueryData(queryKey) ?? panic("Expected organization settings");
  await act(async () => {
    client.setQueryData(queryKey, {
      ...settings,
      timeZone:
        parseTimeZoneId("Pacific/Kiritimati") ?? panic("Expected time zone"),
    });
  });
  await view.findByText(overdue);
  // The fixture refuses a settings refresh. The previous calendar is cached.
  await act(async () => {
    await client.refetchQueries({ queryKey, exact: true });
  });
  await view.findByRole("button", { name: messages.common.retry });
  expect(view.queryByText(overdue)).toBeNull();
  expect(view.getByText(invoice.invoiceNumber)).toBeDefined();
  await act(async () => {
    client.setQueryData(queryKey, settings);
  });
  await waitFor(() =>
    expect(
      view.queryByRole("button", { name: messages.common.retry }) === null,
    ).toBe(true),
  );
  expect(view.queryByText(overdue)).toBeNull();
  view.unmount();
  client.clear();
});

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

test("an invoice nobody emailed shows no send history", async () => {
  const { client, view } = await mountInvoice("member");

  expect(await view.findByText(invoice.invoiceNumber)).toBeDefined();
  await waitFor(() => {
    expect(requests.some((pathname) => pathname.endsWith("/sends"))).toBe(true);
  });
  expect(
    view.queryByText(messages.billing.invoices.sending.historyTitle),
  ).toBeNull();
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

test.each([true, false])(
  "a draft credit separates the original's balance from its potential excess (preview available %s)",
  async (available) => {
    const { formatCurrencyAmount } =
      await import("@/components/billing/format-currency");
    const id = toSafeId<"invoice">("019a0000-0000-7000-8000-000000000009");
    const { client, view } = await mountInvoice("external", true, true, [], {
      ...draftInvoice,
      documentType: "credit_note",
      originalInvoiceId: id,
      totalAmount: cents(-3000),
      netAmount: cents(-3000),
      totals: {
        ...draftInvoice.totals,
        netAmountMinor: cents(-3000),
        grossAmountMinor: cents(-3000),
      },
      outstandingAmount: cents(3000),
      refundLimit: cents(0),
      originalInvoice: {
        id,
        invoiceNumber: "INV-2025-012",
        status: "sent",
        creditPreview: available
          ? {
              current: {
                outstandingAmount: cents(2500),
                excessAmount: cents(0),
              },
              projected: {
                outstandingAmount: cents(0),
                excessAmount: cents(500),
              },
            }
          : null,
      },
    });
    const t = createTranslator({
      locale: "en",
      messages,
      namespace: "billing.invoices",
    });
    const expected = available
      ? t("creditPreview", {
          current: t("payments.outstandingAmount", {
            amount: formatCurrencyAmount(2500, invoice.currency),
          }),
          projected: t("creditExcess", {
            amount: formatCurrencyAmount(500, invoice.currency),
          }),
        })
      : t("creditPreviewUnavailable");
    expect(
      await view.findByText(expected, { normalizer: (value) => value }),
    ).toBeDefined();
    expect(view.queryByText(t("payments.refundDue"))).toBeNull();
    view.unmount();
    client.clear();
  },
);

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
    client.setQueryData(
      invoiceByIdOptions(GRANT, {
        workspaceId: WORKSPACE_ID,
        invoiceId: INVOICE_ID,
      }).queryKey,
      {
        ...draftInvoice,
        dueDate: "2026-03-01",
        notes: "Newer notes",
      },
    );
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

test("an edit whose answer is lost names the connection and keeps what was typed", async () => {
  const { client, view } = await openEditForm();
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
  const answer = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "PATCH") {
        throw new TypeError("Failed to fetch");
      }
      return await answer(request);
    },
    { preconnect: () => undefined },
  );
  try {
    const reference = view.getByLabelText(messages.common.reference);
    fireEvent.change(reference, { target: { value: "PO-42" } });
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: messages.common.save }));
    });

    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls.at(0)?.[0]).toMatchObject({
      title: messages.common.networkError,
    });
    expect(view.getByDisplayValue("PO-42")).toBe(reference);
  } finally {
    toast.mockRestore();
    view.unmount();
    client.clear();
  }
});

test("a field put back to its opening value keeps a colleague's newer one", async () => {
  const { client, view } = await openEditForm();
  const notes = view.getByLabelText(messages.common.notes);
  fireEvent.change(notes, { target: { value: "Typed by mistake" } });
  await act(async () => {
    client.setQueryData(
      invoiceByIdOptions(GRANT, {
        workspaceId: WORKSPACE_ID,
        invoiceId: INVOICE_ID,
      }).queryKey,
      {
        ...draftInvoice,
        notes: "Newer notes",
      },
    );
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

const PAST_SEND = {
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
} satisfies InvoiceSends["items"][number];

for (const deploymentEnabled of [false, true]) {
  for (const grantEnabled of [false, true]) {
    test(`invoice email controls follow deployment availability ${deploymentEnabled}, grant ${grantEnabled}`, async () => {
      const { client, view } = await mountInvoice(
        "member",
        deploymentEnabled,
        grantEnabled,
        [PAST_SEND],
      );
      expect(await view.findByText(invoice.invoiceNumber)).toBeDefined();
      await act(async () => {
        fireEvent.click(
          view.getByRole("button", { name: messages.common.actions }),
        );
      });
      await view.findByRole("menu");
      const send = view.queryByRole("menuitem", {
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
          name: messages.common.sendAgain,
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

const chooseAction = async (
  view: Awaited<ReturnType<typeof mountInvoice>>["view"],
  name: string,
) => {
  const trigger = await view.findByRole("button", {
    name: messages.common.actions,
  });
  await act(async () => {
    fireEvent.click(trigger);
  });
  const item = await view.findByRole("menuitem", { name });
  await act(async () => {
    fireEvent.click(item);
  });
};

type StatusPageOptions = {
  shown?: Partial<Invoice>;
  /** Whether invoices can be emailed; one was already. */
  sending?: boolean;
};

const mountStatusActions = async (
  status: InvoiceStatus,
  { shown = {}, sending = false }: StatusPageOptions = {},
) => {
  const server = new InvoiceStatusServer({ ...invoice, ...shown, status });
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
  const { client, view, history } = await mountInvoice(
    "member",
    sending,
    sending,
    sending ? [PAST_SEND] : [],
    server.original,
    server,
  );
  const findButton = async (name: string) =>
    await view.findByRole("button", { name });
  return {
    client,
    server,
    toast,
    view,
    history,
    findButton,
    press: async (name: string) => {
      const target = await findButton(name);
      await act(async () => {
        fireEvent.click(target);
      });
    },
    /** Opens the menu of rarer actions and chooses one. */
    choose: async (name: string) => await chooseAction(view, name),
    settled: async () =>
      await waitFor(() => expect(client.isMutating()).toBe(0)),
    close: () => {
      toast.mockRestore();
      view.unmount();
      client.clear();
    },
  };
};

test.each([
  ["vat_mix", messages.billing.invoiceComposer.xmlVatMix],
  [
    "seller_registration",
    messages.billing.invoiceComposer.xmlSellerRegistration,
  ],
] as const)(
  "a member requesting UBL sees the affected invoice and a translated %s reason",
  async (reason, explanation) => {
    const page = await mountStatusActions("sent");
    const original = globalThis.fetch;
    const exports: unknown[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (
          !new URL(request.url).pathname.endsWith(
            `/invoices/${WORKSPACE_ID}/export`,
          )
        ) {
          return await original(request);
        }
        exports.push(await request.json());
        const blocked = {
          invoiceId: INVOICE_ID,
          workspaceId: WORKSPACE_ID,
          documentType: "invoice",
          number: invoice.invoiceNumber,
          sellerName: "Example Law Office",
          reason,
        } satisfies BlockedInvoiceDocument;
        return Response.json(
          {
            code: "invoice_report_import_unsupported",
            message: "Unsupported format",
            blockedInvoiceNumbers: [blocked.number],
            blockedInvoiceDocuments: [blocked],
          },
          { status: 409 },
        );
      },
      { preconnect: original.preconnect },
    );
    try {
      await page.press(messages.clauses.export);
      const item = await page.view.findByRole("menuitem", { name: /^UBL /u });
      await act(async () => {
        fireEvent.click(item);
      });
      const dialog = await page.view.findByRole("dialog", {
        name: messages.billing.invoiceComposer.xmlBlocked,
      });
      expect(exports).toEqual([{ format: "ubl", invoiceIds: [INVOICE_ID] }]);
      expect(dialog.textContent).toContain(explanation);
      expect(dialog.textContent).toContain(
        messages.billing.invoiceComposer.xmlLimits,
      );
      expect(within(dialog).getByRole("link").getAttribute("href")).toBe(
        `/workspaces/${WORKSPACE_ID}/invoices/${INVOICE_ID}`,
      );
      expect(page.toast).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = original;
      page.close();
    }
  },
);

const STATUS = "[data-slot=list-item-status]";
const STATUS_LABELS = messages.billing.invoices.statuses;
const STATUS_ACTIONS = [
  {
    action: "finalize",
    label: messages.billing.invoices.finalize,
    from: "draft",
    to: "finalized",
  },
  {
    action: "send",
    label: messages.billing.invoices.markSent,
    from: "finalized",
    to: "sent",
  },
  {
    action: "revert_to_draft",
    label: messages.billing.revertToDraft,
    from: "finalized",
    to: "draft",
  },
  {
    action: "void",
    label: messages.billing.invoices.voidInvoice,
    from: "finalized",
    to: "void",
  },
] as const;

const pressAction = async (
  page: Awaited<ReturnType<typeof mountStatusActions>>,
  { action, label }: (typeof STATUS_ACTIONS)[number],
  presses = 1,
) => {
  let target: HTMLElement;
  switch (action) {
    case "finalize":
      target = await page.findButton(label);
      break;
    case "revert_to_draft":
      await act(async () => {
        fireEvent.click(await page.findButton(messages.common.actions));
      });
      target = await page.view.findByRole("menuitem", { name: label });
      break;
    case "send":
    case "void": {
      const shown = page.view.queryByRole("button", { name: label });
      await (shown === null ? page.choose(label) : page.press(label));
      target = within(await page.view.findByRole("alertdialog")).getByRole(
        "button",
        { name: label },
      );
      break;
    }
    default:
      action satisfies never;
      panic("Unknown status action");
  }
  await act(async () => {
    for (let press = 0; press < presses; press += 1) {
      fireEvent.click(target);
    }
  });
};

test.each(STATUS_ACTIONS)(
  "a double click on $action changes the status once and reports no failure",
  async (statusAction) => {
    const page = await mountStatusActions(statusAction.from);
    try {
      await pressAction(page, statusAction, 2);

      expect(
        await page.view.findByText(STATUS_LABELS[statusAction.to], {
          selector: STATUS,
        }),
      ).toBeDefined();
      await page.settled();
      expect(page.server.actions).toEqual([statusAction.action]);
      expect(page.toast).not.toHaveBeenCalled();
    } finally {
      page.close();
    }
  },
);

test.each(
  STATUS_ACTIONS.flatMap((statusAction) =>
    LOSSES.map((loss) => ({ ...statusAction, ...loss })),
  ),
)(
  "$action whose reply was lost ($lostAs) after the server applied it shows the new status",
  async ({ lostAs, ...statusAction }) => {
    const page = await mountStatusActions(statusAction.from);
    page.server.lostAs = lostAs;
    page.server.lostReply = "after_commit";
    try {
      await pressAction(page, statusAction);

      await page.settled();
      expect(
        await page.view.findByText(STATUS_LABELS[statusAction.to], {
          selector: STATUS,
        }),
      ).toBeDefined();
      expect(page.server.actions).toEqual([statusAction.action]);
      expect(page.toast).not.toHaveBeenCalled();
    } finally {
      page.close();
    }
  },
);

test.each(LOSSES)(
  "a finalize lost ($lostAs) before the server applied it leaves a draft to finalize again",
  async ({ lostAs }) => {
    const page = await mountStatusActions("draft");
    page.server.lostAs = lostAs;
    page.server.lostReply = "before_commit";
    try {
      await page.press(messages.billing.invoices.finalize);
      await page.settled();

      expect(page.toast).toHaveBeenCalledTimes(1);
      expect(page.server.status).toBe("draft");
      expect(page.view.queryByRole("alert")).toBeNull();

      await page.press(messages.billing.invoices.finalize);

      expect(
        await page.findButton(messages.billing.invoices.markSent),
      ).toBeDefined();
      expect(page.server.actions).toEqual(["finalize", "finalize"]);
    } finally {
      page.close();
    }
  },
);

test("a transition nobody can confirm blocks further ones until the invoice is read", async () => {
  const page = await mountStatusActions("draft");
  page.server.lostReply = "after_commit";
  page.server.readable = false;
  try {
    await page.press(messages.billing.invoices.finalize);

    const notice = await page.view.findByRole("alert");
    expect(notice.textContent).toContain(
      messages.billing.invoices.statusUnconfirmed,
    );
    expect(page.toast).not.toHaveBeenCalled();
    const finalize = await page.findButton(messages.billing.invoices.finalize);
    expect(finalize.getAttribute("aria-disabled")).toBe("true");
    await page.press(messages.billing.invoices.finalize);
    expect(page.server.actions).toEqual(["finalize"]);

    page.server.readable = true;
    await page.press(messages.common.refresh);

    expect(
      await page.findButton(messages.billing.invoices.markSent),
    ).toBeDefined();
    expect(page.view.queryByRole("alert")).toBeNull();
    expect(page.server.actions).toEqual(["finalize"]);
  } finally {
    page.close();
  }
});

const [FINALIZE, MARK_SENT, REVERT, VOID] = STATUS_ACTIONS;

test("voiding with a reply and a status nobody can read closes the question and says so once", async () => {
  const page = await mountStatusActions(VOID.from);
  page.server.lostReply = "after_commit";
  page.server.readable = false;
  try {
    await pressAction(page, VOID);

    const notice = await page.view.findByText(
      messages.billing.invoices.statusUnconfirmed,
      { selector: "[role=alert] span" },
    );
    await page.settled();
    await waitFor(() =>
      expect(page.view.queryByRole("alertdialog") === null).toBe(true),
    );
    expect(page.view.getAllByRole("alert")).toEqual([
      notice.closest("[role=alert]") ?? panic("The notice is an alert"),
    ]);
    expect(page.toast).not.toHaveBeenCalled();

    page.server.readable = true;
    await page.press(messages.common.refresh);
    expect(
      await page.view.findByText(STATUS_LABELS.void, { selector: STATUS }),
    ).toBeDefined();
    expect(page.server.actions).toEqual(["void"]);
  } finally {
    page.close();
  }
});

test.each(LOSSES)(
  "a void lost ($lostAs) before the server applied it keeps the question open and says so once",
  async ({ lostAs }) => {
    const page = await mountStatusActions(VOID.from);
    page.server.lostAs = lostAs;
    page.server.lostReply = "before_commit";
    try {
      await pressAction(page, VOID);
      await page.settled();

      const question = within(await page.view.findByRole("alertdialog"));
      expect(await question.findByRole("alert")).toBeDefined();
      expect(page.toast).not.toHaveBeenCalled();
      expect(page.server.status).toBe(VOID.from);

      await act(async () => {
        fireEvent.click(
          question.getByRole("button", {
            name: messages.billing.invoices.voidInvoice,
          }),
        );
      });
      expect(
        await page.view.findByText(STATUS_LABELS.void, { selector: STATUS }),
      ).toBeDefined();
      expect(page.server.actions).toEqual(["void", "void"]);
      expect(page.toast).not.toHaveBeenCalled();
    } finally {
      page.close();
    }
  },
);

test("an unconfirmed transition that a later read finds undone reports it once", async () => {
  const page = await mountStatusActions("draft");
  page.server.lostReply = "before_commit";
  page.server.readable = false;
  try {
    await page.press(messages.billing.invoices.finalize);
    await page.view.findByRole("alert");
    expect(page.toast).not.toHaveBeenCalled();

    page.server.readable = true;
    await page.press(messages.common.refresh);
    await waitFor(() =>
      expect(page.view.queryAllByRole("alert").length).toBe(0),
    );

    expect(page.toast).toHaveBeenCalledTimes(1);
    const finalize = await page.findButton(messages.billing.invoices.finalize);
    expect(finalize.getAttribute("aria-disabled")).not.toBe("true");
  } finally {
    page.close();
  }
});

describe("finalising while the connection goes", () => {
  afterEach(() => {
    onlineManager.setOnline(true);
  });

  /** Drops the connection at one moment of the finalising. */
  const finaliseLosing = async (
    page: Awaited<ReturnType<typeof mountStatusActions>>,
    moment: "click" | "write" | "read",
  ) => {
    const answer = page.server.answer.bind(page.server);
    const back = Promise.withResolvers<undefined>();
    const reads: ("online" | "offline")[] = [];
    if (moment === "read") {
      page.server.held = back.promise;
    }
    spyOn(page.server, "answer").mockImplementation(async (request) => {
      if (request.method === "GET") {
        reads.push(onlineManager.isOnline() ? "online" : "offline");
      }
      if ((request.method === "GET") === (moment === "read")) {
        onlineManager.setOnline(false);
      }
      return await answer(request);
    });
    if (moment === "click") {
      onlineManager.setOnline(false);
    }
    await page.press(messages.billing.invoices.finalize);
    return {
      reads,
      reconnect: async () =>
        await act(async () => {
          back.resolve(undefined);
          onlineManager.setOnline(true);
        }),
    };
  };

  test("without one at the click says so at once, then that it did not happen", async () => {
    const page = await mountStatusActions("draft");
    page.server.lostReply = "before_commit";
    try {
      const { reads, reconnect } = await finaliseLosing(page, "click");
      await page.view.findByRole("alert");
      await page.settled();
      expect(reads).toEqual([]);
      expect(page.toast).not.toHaveBeenCalled();

      await reconnect();
      await waitFor(() => expect(page.toast).toHaveBeenCalledTimes(1));
      expect(page.view.queryByRole("alert")).toBeNull();
      expect(page.server.actions).toEqual(["finalize"]);
      expect(page.server.status).toBe("draft");
    } finally {
      page.close();
    }
  });

  test.each([
    { lostReply: "after_commit", shown: "finalized", notices: 0 },
    { lostReply: "before_commit", shown: "draft", notices: 1 },
  ] as const)(
    "lost just as the $shown invoice arrives still counts that answer",
    async ({ lostReply, shown, notices }) => {
      const page = await mountStatusActions("draft");
      page.server.lostReply = lostReply;
      const { queryKey } = invoiceByIdOptions(GRANT, {
        workspaceId: WORKSPACE_ID,
        invoiceId: INVOICE_ID,
      });
      const cache = page.client.getQueryCache();
      const unsubscribe = cache.subscribe((event) => {
        if (
          event.type === "updated" &&
          event.action.type === "success" &&
          event.query === cache.find({ queryKey })
        ) {
          onlineManager.setOnline(false);
        }
      });
      try {
        await page.press(messages.billing.invoices.finalize);
        await page.settled();

        expect(
          await page.view.findByText(STATUS_LABELS[shown], {
            selector: STATUS,
          }),
        ).toBeDefined();
        await waitFor(() =>
          expect(page.view.queryAllByRole("alert").length).toBe(0),
        );
        expect(onlineManager.isOnline()).toBe(false);
        expect(page.toast).toHaveBeenCalledTimes(notices);
      } finally {
        unsubscribe();
        page.close();
      }
    },
  );

  test.each([{ moment: "write" }, { moment: "read" }] as const)(
    "lost during the $moment says so at once, then shows the new status",
    async ({ moment }) => {
      const page = await mountStatusActions("draft");
      page.server.lostReply = "after_commit";
      try {
        const { reconnect } = await finaliseLosing(page, moment);
        await page.view.findByRole("alert");
        await page.settled();

        await reconnect();
        expect(
          await page.view.findByText(STATUS_LABELS.finalized, {
            selector: STATUS,
          }),
        ).toBeDefined();
        expect(page.view.queryByRole("alert")).toBeNull();
        expect(page.server.actions).toEqual(["finalize"]);
        expect(page.toast).not.toHaveBeenCalled();
      } finally {
        page.close();
      }
    },
  );
});

test("a transition the automatic refresh finds undone is reported too", async () => {
  const page = await mountStatusActions("draft");
  page.server.lostReply = "before_commit";
  const answer = page.server.answer.bind(page.server);
  let reads = 0;
  const flaky = spyOn(page.server, "answer").mockImplementation(
    async (request) => {
      if (request.method === "GET") {
        reads += 1;
        page.server.readable = reads > 1;
      }
      return await answer(request);
    },
  );
  try {
    await page.press(messages.billing.invoices.finalize);
    await page.settled();

    expect(reads).toBeGreaterThan(1);
    expect(page.view.queryByRole("alert")).toBeNull();
    expect(page.toast).toHaveBeenCalledTimes(1);
  } finally {
    flaky.mockRestore();
    page.close();
  }
});

test("an unconfirmed transition still blocks after leaving the page and coming back", async () => {
  const page = await mountStatusActions("draft");
  page.server.lostReply = "after_commit";
  page.server.readable = false;
  try {
    await page.press(messages.billing.invoices.finalize);
    await page.view.findByRole("alert");

    await act(async () => page.history.push("/elsewhere"));
    await waitFor(() =>
      expect(page.view.queryAllByRole("button").length).toBe(0),
    );
    await act(async () => page.history.back());

    expect(await page.view.findByRole("alert")).toBeDefined();
    const finalize = await page.findButton(messages.billing.invoices.finalize);
    expect(finalize.getAttribute("aria-disabled")).toBe("true");
    await page.press(messages.billing.invoices.finalize);
    expect(page.server.actions).toEqual(["finalize"]);
  } finally {
    page.close();
  }
});

test.each(STATUS_ACTIONS)(
  "$action that went through blocks the outdated page until the invoice is read",
  async (statusAction) => {
    const page = await mountStatusActions(statusAction.from);
    page.server.readable = false;
    try {
      await pressAction(page, statusAction);

      const notice = await page.view.findByRole("alert");
      expect(notice.textContent).toContain(
        messages.billing.invoices.statusOutOfDate,
      );
      for (const { label, from } of STATUS_ACTIONS) {
        if (from !== statusAction.from) {
          continue;
        }
        const outdated = await page.findButton(
          page.view.queryByRole("button", { name: label }) === null
            ? messages.common.actions
            : label,
        );
        expect(outdated.getAttribute("aria-disabled")).toBe("true");
        await act(async () => {
          fireEvent.click(outdated);
        });
        expect(page.view.queryByRole("menu")).toBeNull();
      }
      expect(page.server.actions).toEqual([statusAction.action]);
      expect(page.toast).not.toHaveBeenCalled();

      page.server.readable = true;
      await page.press(messages.common.refresh);

      expect(
        await page.view.findByText(STATUS_LABELS[statusAction.to], {
          selector: STATUS,
        }),
      ).toBeDefined();
      expect(page.view.queryByRole("alert")).toBeNull();
      expect(page.server.actions).toEqual([statusAction.action]);
    } finally {
      page.close();
    }
  },
);

test("an action someone else already took shows the new status without a failure", async () => {
  const page = await mountStatusActions("draft");
  page.server.status = "finalized";
  try {
    await page.press(messages.billing.invoices.finalize);

    expect(
      await page.findButton(messages.billing.invoices.markSent),
    ).toBeDefined();
    expect(page.toast).not.toHaveBeenCalled();
  } finally {
    page.close();
  }
});

const EDITED_AT = "2026-01-16T09:00:00.000Z";

test("review the buyer, amount and requested method before issuing", async () => {
  const page = await mountStatusActions("draft", {
    shown: {
      paymentInstruction: "card",
      currency: "CZK",
      totalAmount: cents(435_600),
      finalizedAt: null,
    },
  });
  try {
    expect(
      await page.view.findByText(
        messages.billing.invoices.payments.methods.card,
      ),
    ).toBeDefined();
    await page.press(messages.billing.invoiceComposer.issueInvoice);
    const review = within(await page.view.findByRole("alertdialog"));
    expect(
      review.getByText(messages.billing.invoices.payments.methods.card),
    ).toBeDefined();
    const { formatCurrencyAmount } =
      await import("@/components/billing/format-currency");
    expect(review.getByText("Kovář Legal")).toBeDefined();
    expect(
      review.getByText(formatCurrencyAmount(435_600, "CZK"), {
        normalizer: (value) => value,
      }),
    ).toBeDefined();
    expect(
      review.queryByText(messages.billing.invoiceComposer.instructionNotice),
    ).toBeNull();
    const copy = messages.billing.invoiceComposer;
    expect(review.getByText(copy.instructionReview)).toBeDefined();
    const limits = review.getByRole("button", { name: copy.xmlPaymentLimits });
    await act(async () => {
      fireEvent.click(limits);
    });
    const details = within(
      await page.view.findByRole("dialog", {
        name: copy.xmlFormats,
      }),
    );
    expect(details.getByText(copy.xmlCompanyMethod)).toBeDefined();
    expect(details.getByText(copy.xmlSlovakInvoice)).toBeDefined();
    await act(async () => {
      fireEvent.click(limits);
    });
    await waitFor(() =>
      expect(
        page.view.queryByRole("dialog", { name: copy.xmlFormats }) === null,
      ).toBe(true),
    );
    expect(page.server.requests).toEqual([]);
    await act(async () => {
      fireEvent.click(
        review.getByRole("button", {
          name: messages.billing.invoiceComposer.issueInvoice,
        }),
      );
    });
    await page.findButton(messages.billing.invoices.markSent);
    expect(page.server.requests).toEqual([
      {
        action: "finalize_with_payment_instruction",
        expectedUpdatedAt: invoice.updatedAt,
        confirmPaymentInstruction: { method: "card", xml: "unavailable" },
      },
    ]);
  } finally {
    page.close();
  }
});

test.each([true, false])(
  "an edited cash draft needs a fresh review (refreshed before confirmation: %s)",
  async (refreshedBeforeConfirmation) => {
    const page = await mountStatusActions("draft", {
      shown: {
        paymentInstruction: "cash",
        currency: "CZK",
        totalAmount: cents(435_600),
        finalizedAt: null,
      },
    });
    try {
      const { formatCurrencyAmount } =
        await import("@/components/billing/format-currency");
      await page.press(messages.billing.invoiceComposer.issueInvoice);
      const review = within(await page.view.findByRole("alertdialog"));
      expect(
        review.getByText(messages.billing.invoices.payments.methods.cash),
      ).toBeDefined();
      expect(
        review.getByText(messages.billing.invoiceComposer.instructionReview),
      ).toBeDefined();
      const answer = async (label: string) => {
        const dialog = within(await page.view.findByRole("alertdialog"));
        await act(async () => {
          fireEvent.click(dialog.getByRole("button", { name: label }));
        });
      };
      page.server.updatedAt = EDITED_AT;
      page.server.buyerName = "Edited buyer";
      page.server.totalAmount = cents(512_900);
      if (refreshedBeforeConfirmation) {
        await act(async () => {
          await page.client.invalidateQueries();
        });
        await waitFor(() =>
          expect(document.body.textContent).toContain("Edited buyer"),
        );
        expect(review.getByText("Kovář Legal")).toBeDefined();
      }
      await answer(messages.billing.invoiceComposer.issueInvoice);
      await page.view.findByText(messages.billing.invoices.changedMeanwhile);
      const changed = within(await page.view.findByRole("alertdialog"));
      expect(
        changed.queryByRole("button", {
          name: messages.billing.invoiceComposer.issueInvoice,
        }),
      ).toBeNull();
      expect(
        changed.queryByText(messages.billing.invoiceComposer.instructionReview),
      ).toBeNull();
      expect(
        changed.queryByText(messages.billing.invoiceComposer.xmlPaymentLimits),
      ).toBeNull();
      expect(page.server.status).toBe("draft");
      await waitFor(() =>
        expect(document.body.textContent).toContain("Edited buyer"),
      );
      expect(changed.getByText("Kovář Legal")).toBeDefined();
      expect(changed.queryByText("Edited buyer")).toBeNull();
      expect(
        changed.getByText(formatCurrencyAmount(435_600, "CZK"), {
          normalizer: (value) => value,
        }),
      ).toBeDefined();
      const request = {
        action: "finalize_with_payment_instruction",
        expectedUpdatedAt: invoice.updatedAt,
        confirmPaymentInstruction: { method: "cash", xml: "unavailable" },
      };
      const staleRequests = refreshedBeforeConfirmation ? [] : [request];
      expect(page.server.requests).toEqual(staleRequests);
      expect(page.toast).not.toHaveBeenCalled();
      await answer(messages.common.back);
      await waitFor(() =>
        expect(page.view.queryByRole("alertdialog") === null).toBe(true),
      );
      await page.press(messages.billing.invoiceComposer.issueInvoice);
      const reopened = within(await page.view.findByRole("alertdialog"));
      expect(reopened.getByText("Edited buyer")).toBeDefined();
      expect(
        reopened.getByText(formatCurrencyAmount(512_900, "CZK"), {
          normalizer: (value) => value,
        }),
      ).toBeDefined();
      expect(
        reopened.getByText(messages.billing.invoices.payments.methods.cash),
      ).toBeDefined();
      await answer(messages.billing.invoiceComposer.issueInvoice);
      await page.findButton(messages.billing.invoices.markSent);
      expect(page.server.status).toBe("finalized");
      expect(page.server.requests).toEqual([
        ...staleRequests,
        { ...request, expectedUpdatedAt: EDITED_AT },
      ]);
    } finally {
      page.close();
    }
  },
);

test("finalizing an invoice someone edited meanwhile issues nothing until the edit was shown", async () => {
  const page = await mountStatusActions("draft");
  page.server.updatedAt = EDITED_AT;
  try {
    await page.press(messages.billing.invoices.finalize);
    await page.settled();

    expect(page.server.status).toBe("draft");
    expect(page.toast).toHaveBeenCalledTimes(1);
    expect(page.toast.mock.calls.at(0)?.at(0)).toMatchObject({
      title: messages.billing.invoices.changedMeanwhile,
    });

    await page.press(messages.billing.invoices.finalize);

    expect(
      await page.findButton(messages.billing.invoices.markSent),
    ).toBeDefined();
    expect(page.server.versions).toEqual([invoice.updatedAt, EDITED_AT]);
  } finally {
    page.close();
  }
});

test("voiding an invoice someone edited meanwhile says so in the question", async () => {
  const page = await mountStatusActions("finalized");
  page.server.updatedAt = EDITED_AT;
  try {
    await pressAction(page, VOID);

    const question = await page.view.findByRole("alertdialog");
    expect(
      await within(question).findByText(
        messages.billing.invoices.changedMeanwhile,
      ),
    ).toBeDefined();
    // Pressing again answers the same question, about the invoice not seen.
    await act(async () => {
      fireEvent.click(
        within(question).getByRole("button", {
          name: messages.billing.invoices.voidInvoice,
        }),
      );
    });
    await page.settled();
    expect(page.server.versions).toEqual([
      invoice.updatedAt,
      invoice.updatedAt,
    ]);
    expect(page.server.status).toBe("finalized");
    expect(page.toast).not.toHaveBeenCalled();
  } finally {
    page.close();
  }
});

test("a question answers for the invoice it was asked about, not one read behind it", async () => {
  const page = await mountStatusActions("finalized");
  try {
    await page.choose(messages.billing.invoices.voidInvoice);
    const question = await page.view.findByRole("alertdialog");
    page.server.updatedAt = EDITED_AT;
    page.server.buyerName = "Edited buyer";
    await act(async () => {
      await page.client.invalidateQueries();
    });
    // The page behind the question shows the newer invoice.
    await waitFor(() =>
      expect(document.body.textContent).toContain("Edited buyer"),
    );
    await act(async () => {
      fireEvent.click(
        within(question).getByRole("button", {
          name: messages.billing.invoices.voidInvoice,
        }),
      );
    });
    await page.settled();

    expect(page.server.versions).toEqual([invoice.updatedAt]);
    expect(page.server.status).toBe("finalized");
  } finally {
    page.close();
  }
});

test("finalize waits while the page reads an invoice it knows is old", async () => {
  const page = await mountStatusActions("draft");
  const reading = Promise.withResolvers<undefined>();
  page.server.held = reading.promise;
  page.server.updatedAt = EDITED_AT;
  try {
    await act(async () => {
      void page.client.invalidateQueries();
    });
    await page.press(messages.billing.invoices.finalize);
    expect(page.server.actions).toEqual([]);

    await act(async () => {
      reading.resolve(undefined);
      await reading.promise;
    });
    await waitFor(async () => {
      const finalize = await page.findButton(
        messages.billing.invoices.finalize,
      );
      expect(isDisabledControl(finalize)).toBe(false);
    });
    await page.press(messages.billing.invoices.finalize);
    await page.settled();
    expect(page.server.versions).toEqual([EDITED_AT]);
    expect(page.toast).not.toHaveBeenCalled();
  } finally {
    page.close();
  }
});

test("an action the current status no longer allows says so and shows that status", async () => {
  const page = await mountStatusActions("finalized");
  page.server.status = "sent";
  try {
    await pressAction(page, REVERT);

    expect(
      await page.view.findByText(STATUS_LABELS.sent, { selector: STATUS }),
    ).toBeDefined();
    expect(page.toast).toHaveBeenCalledTimes(1);
    expect(page.toast.mock.calls.at(0)?.at(0)).toMatchObject({
      title: messages.errors.apiCodes.invoiceTransitionUnavailable,
    });
  } finally {
    page.close();
  }
});

const BILLED_LINE = {
  workspaceId: toSafeId<"workspace">(WORKSPACE_ID),
  id: toSafeId<"invoiceLine">("019a0000-0000-7000-8000-000000000005"),
  position: 0,
  recordedDescription: "Lease review",
  recordedQuantity: "1",
  recordedUnit: "h",
  recordedUnitPrice: cents(10_000),
  recordedNetAmount: cents(10_000),
  description: "Lease review, first draft",
  quantity: "1",
  unit: "h",
  unitPrice: cents(10_000),
  vatRateBps: 0,
  vatTreatment: "not_vat_payer",
  exemptionReason: null,
  netAmount: cents(10_000),
  vatAmount: cents(0),
  grossAmount: cents(10_000),
  source: "time_entry",
  billingPurpose: "ordinary",
  timeEntryId: null,
  expenseId: null,
  releasedAt: null,
  creditedLineId: null,
  creditedById: null,
  unreservedLineNet: null,
  workspace: {
    id: toSafeId<"workspace">(WORKSPACE_ID),
    name: "Lease",
    color: null,
  },
} satisfies Invoice["lines"][number];

const DEPOSIT = {
  evidence: "recorded",
  id: toSafeId<"invoicePayment">("019a0000-0000-7000-8000-000000000006"),
  invoiceId: toSafeId<"invoice">(INVOICE_ID),
  amount: cents(2000),
  reference: "Deposit",
  paidOn: "2026-01-16",
  method: "bank_transfer",
  note: null,
  recordedBy: null,
  createdAt: "2026-01-16T10:00:00.000Z",
  voidedAt: null,
  voidedBy: null,
} satisfies Invoice["payments"][number];

/** Pages that together offer every action an invoice's status decides on. */
const FULL_PAGES = [
  {
    from: "draft",
    change: FINALIZE,
    shown: {
      finalizedAt: null,
      sentAt: null,
      lines: [BILLED_LINE],
      removal: { type: "deletable-draft" },
      deductibleAdvances: {
        type: "complete",
        rows: [
          {
            id: toSafeId<"invoice">("019a0000-0000-7000-8000-000000000007"),
            invoiceNumber: "ADV-2026-001",
            invoiceDate: "2026-01-02",
            totalAmount: cents(1000),
            paidAmount: cents(1000),
            deductedAmount: cents(0),
            deductibleAmount: cents(1000),
          },
        ],
      },
    },
    offers: [
      messages.billing.invoices.editInvoice,
      messages.common.actions,
      messages.common.remove,
      messages.billing.invoices.lineOverrides.resetRecorded,
    ],
  },
  {
    from: "finalized",
    change: MARK_SENT,
    shown: {
      lines: [BILLED_LINE],
      payments: [DEPOSIT],
      paidAmount: cents(2000),
      outstandingAmount: cents(8000),
      removal: { type: "correct-only" },
    },
    offers: [
      messages.clauses.export,
      messages.billing.invoices.send,
      messages.common.sendAgain,
      messages.common.actions,
      messages.billing.invoices.payments.record,
      messages.billing.invoices.payments.void,
    ],
  },
] satisfies readonly {
  from: InvoiceStatus;
  change: (typeof STATUS_ACTIONS)[number];
  shown: Partial<Invoice>;
  offers: readonly string[];
}[];

/** What stays available whatever the status: reading, and closing a link. */
const STATUS_FREE_BUTTONS = new Set<string>([
  messages.common.refresh,
  messages.templates.downloadPdf,
  messages.billing.invoices.sending.revoke,
]);

/** An open question hides the page behind it, whose controls count too. */
const enabledControls = (page: HTMLElement): string[] => [
  ...within(page)
    .getAllByRole("button", { hidden: true })
    .filter(
      (control) =>
        control.getAttribute("aria-disabled") !== "true" &&
        !isDisabledControl(control) &&
        control.getAttribute("aria-busy") !== "true",
    )
    .map(
      (control) => control.getAttribute("aria-label") ?? control.textContent,
    ),
  ...within(page)
    .queryAllByRole("textbox", { hidden: true })
    .filter((control) => !isDisabledControl(control))
    .map((control) => control.getAttribute("aria-label") ?? ""),
];

/** How each state that blocks the page comes about. */
const BLOCKING_STATES = [
  { blocking: "running", readable: true, lostReply: null },
  { blocking: "unconfirmed", readable: false, lostReply: "after_commit" },
  { blocking: "applied_unread", readable: false, lostReply: null },
] satisfies {
  blocking: string;
  readable: boolean;
  lostReply: LostReply | null;
}[];

test.each(
  FULL_PAGES.flatMap((full) =>
    BLOCKING_STATES.map((state) => ({ ...full, ...state })),
  ),
)(
  "every action on a $from invoice waits while its status is $blocking",
  async ({ from, change, shown, offers, blocking, readable, lostReply }) => {
    const page = await mountStatusActions(from, { shown, sending: true });
    const gate = Promise.withResolvers<undefined>();
    const answer = page.server.answer.bind(page.server);
    const held = spyOn(page.server, "answer").mockImplementation(
      async (request) => {
        if (blocking === "running") {
          await gate.promise;
        }
        return await answer(request);
      },
    );
    page.server.readable = readable;
    page.server.lostReply = lostReply;
    try {
      for (const offer of offers) {
        expect(await page.findButton(offer)).toBeDefined();
      }
      expect(enabledControls(page.view.container)).toEqual(
        expect.arrayContaining([...offers]),
      );

      await pressAction(page, change);
      if (blocking !== "running") {
        await page.view.findByRole("alert");
      }

      await waitFor(() =>
        expect(
          enabledControls(page.view.container).filter(
            (name) => !STATUS_FREE_BUTTONS.has(name),
          ),
        ).toEqual([]),
      );
    } finally {
      await act(async () => gate.resolve(undefined));
      await page.settled();
      held.mockRestore();
      page.close();
    }
  },
);

test("opening an invoice while its status changes shows it as out of date", async () => {
  const page = await mountStatusActions("draft");
  const { queryKey } = invoiceByIdOptions(GRANT, {
    workspaceId: WORKSPACE_ID,
    invoiceId: INVOICE_ID,
  });
  const change = Promise.withResolvers<undefined>();
  const opening = Promise.withResolvers<Response>();
  const answer = page.server.answer.bind(page.server);
  const held = spyOn(page.server, "answer").mockImplementation(
    async (request) => {
      if (request.method !== "GET") {
        await change.promise;
      }
      return await answer(request);
    },
  );
  try {
    await page.press(messages.billing.invoices.finalize);
    await act(async () => page.history.push("/elsewhere"));
    await waitFor(() =>
      expect(page.view.queryAllByRole("button").length).toBe(0),
    );
    page.client.removeQueries({ queryKey, exact: true });

    // The page's read leaves before the change and answers after it.
    page.server.readable = false;
    page.server.routeReads = true;
    held.mockImplementationOnce(async () => await opening.promise);
    await act(async () => page.history.back());
    await waitFor(() =>
      expect(page.client.getQueryState(queryKey)?.fetchStatus).toBe("fetching"),
    );
    await act(async () => change.resolve(undefined));
    await waitFor(() => expect(page.server.actions).toEqual(["finalize"]));
    await act(async () =>
      opening.resolve(Response.json({ ...invoice, status: "draft" })),
    );

    const notice = await page.view.findByRole("alert");
    expect(notice.textContent).toContain(
      messages.billing.invoices.statusOutOfDate,
    );
    await page.settled();
    const finalize = await page.findButton(messages.billing.invoices.finalize);
    expect(finalize.getAttribute("aria-disabled")).toBe("true");
  } finally {
    held.mockRestore();
    page.close();
  }
});

test("the other status actions wait while one is running", async () => {
  const page = await mountStatusActions("finalized");
  const gate = Promise.withResolvers<undefined>();
  const answer = page.server.answer.bind(page.server);
  const held = spyOn(page.server, "answer").mockImplementation(
    async (request) => {
      await gate.promise;
      return await answer(request);
    },
  );
  try {
    await pressAction(page, REVERT);

    for (const name of [
      messages.billing.invoices.markSent,
      messages.common.actions,
    ]) {
      const waiting = await page.findButton(name);
      expect(waiting.getAttribute("aria-disabled")).toBe("true");
      await page.press(name);
    }
    expect(page.view.queryByRole("alertdialog")).toBeNull();
    expect(page.view.queryByRole("menu")).toBeNull();
    await act(async () => gate.resolve(undefined));
    await page.settled();
    expect(page.server.actions).toEqual(["revert_to_draft"]);
  } finally {
    held.mockRestore();
    page.close();
  }
});

test.each([
  { name: "stands", voidedAt: null, offered: false },
  {
    name: "was voided",
    voidedAt: "2026-01-17T10:00:00.000Z",
    offered: true,
  },
])(
  "void and revert are offered $offered where a payment $name",
  async ({ voidedAt, offered }) => {
    const page = await mountStatusActions("finalized", {
      shown: { payments: [{ ...DEPOSIT, voidedAt }] },
    });
    try {
      await page.press(messages.common.actions);
      const menu = within(await page.view.findByRole("menu"));
      for (const name of [
        messages.billing.invoices.voidInvoice,
        messages.billing.revertToDraft,
      ]) {
        expect(menu.queryByRole("menuitem", { name }) !== null).toBe(offered);
      }
    } finally {
      page.close();
    }
  },
);

test.each([
  {
    asks: "deleting a draft",
    from: "draft",
    action: messages.billing.invoices.removal.deleteInvoice,
    removal: { type: "deletable-draft" },
  },
  {
    asks: "deleting an issued invoice",
    from: "finalized",
    action: messages.billing.invoices.removal.deleteInvoice,
    removal: {
      type: "deletable-unsent",
      invoiceNumber: "2026-002",
      numberRelease: "next_reuses",
    },
  },
  {
    asks: "voiding",
    from: "finalized",
    action: messages.billing.invoices.voidInvoice,
    removal: { type: "correct-only" },
  },
] satisfies readonly {
  asks: string;
  from: InvoiceStatus;
  action: string;
  removal: Invoice["removal"];
}[])(
  "$asks says where the billed work goes",
  async ({ from, action, removal }) => {
    const {
      workFreed: freed,
      workFreedWhenCredited,
      workFreedWhenReissued,
      workPartlyFreed,
      workStaysBilled,
    } = messages.billing.invoices.removal;
    const original = { invoiceId: FOLLOW_UP_ID, invoiceNumber: "2026-001" };
    const outcomes = [
      { work: { type: "freed" }, says: freed },
      {
        work: {
          type: "freed_when_credited",
          creditNoteId: "019a0000-0000-7000-8000-000000000009",
          ...original,
        },
        says: workFreedWhenCredited.replace("{number}", "2026-001"),
      },
      {
        work: { type: "freed_when_reissued", ...original },
        says: workFreedWhenReissued.replaceAll("{number}", "2026-001"),
      },
      {
        work: { type: "partly_freed", ...original },
        says: workPartlyFreed.replace("{number}", "2026-001"),
      },
      {
        work: { type: "stays_billed", ...original },
        says: workStaysBilled.replace("{number}", "2026-001"),
      },
    ] satisfies { work: Invoice["workOnRemoval"]; says: string }[];
    for (const { work, says } of outcomes) {
      const page = await mountStatusActions(from, {
        shown: { removal, workOnRemoval: work },
      });
      try {
        await page.choose(action);
        expect(await page.view.findByText(says)).toBeDefined();
        for (const other of outcomes) {
          if (other.says !== says) {
            expect(page.view.queryByText(other.says)).toBeNull();
          }
        }
      } finally {
        page.close();
      }
    }
  },
);

const FOLLOW_UP_ID = toSafeId<"invoice">(
  "019a0000-0000-7000-8000-000000000008",
);

test.each([
  {
    opens: "the draft that corrects it",
    start: messages.billing.invoices.removal.correctInvoice,
    confirm: messages.billing.invoices.removal.correctConfirm,
    reply: {
      creditNoteId: "019a0000-0000-7000-8000-000000000009",
      replacementInvoiceId: FOLLOW_UP_ID,
    },
    afterwards: {
      lines: [BILLED_LINE],
      removal: { type: "blocked", reason: "draft_credit_note", nextStep: "" },
    },
  },
  {
    opens: "its credit note",
    start: messages.billing.invoices.issueCreditNote,
    confirm: messages.billing.invoices.credit.create,
    reply: { id: FOLLOW_UP_ID },
    afterwards: {
      lines: [{ ...BILLED_LINE, creditedById: FOLLOW_UP_ID }],
      removal: { type: "correct-only" },
    },
  },
] satisfies readonly {
  opens: string;
  start: string;
  confirm: string;
  reply: Record<string, string>;
  afterwards: Partial<Invoice>;
}[])(
  "an invoice read again before the reply still opens $opens",
  async ({ start, confirm, reply, afterwards }) => {
    const page = await mountStatusActions("sent", {
      shown: { lines: [BILLED_LINE] },
    });
    const pageFetch = globalThis.fetch;
    const created = Promise.withResolvers<Response>();
    let writes = 0;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname.endsWith("/corrections") || request.method === "PUT") {
          writes += 1;
          return await created.promise;
        }
        if (request.method === "GET" && pathname.endsWith(INVOICE_ID)) {
          return Response.json({ ...invoice, ...afterwards, status: "sent" });
        }
        if (request.method === "GET" && pathname.endsWith(FOLLOW_UP_ID)) {
          return Response.json({ ...draftInvoice, id: FOLLOW_UP_ID });
        }
        return await pageFetch(request);
      },
      { preconnect: () => undefined },
    );
    try {
      await page.choose(start);
      await page.press(confirm);
      await waitFor(() => expect(writes).toBe(1));
      await act(async () => {
        await page.client.invalidateQueries({
          queryKey: invoiceByIdOptions(GRANT, {
            workspaceId: WORKSPACE_ID,
            invoiceId: INVOICE_ID,
          }).queryKey,
        });
      });
      await act(async () => {
        created.resolve(Response.json(reply));
      });
      await waitFor(() =>
        expect(page.history.location.pathname).toBe(
          `/workspaces/${WORKSPACE_ID}/invoices/${FOLLOW_UP_ID}`,
        ),
      );
      expect(page.view.queryByRole("dialog")).toBeNull();
    } finally {
      page.close();
    }
  },
);

test.each([
  { draftNumber: "taken", said: 1 },
  { draftNumber: "available", said: 0 },
  { draftNumber: null, said: 0 },
] as const)(
  "a draft whose number is $draftNumber says so before it is issued, and can still be issued",
  async ({ draftNumber, said }) => {
    const { view } = await mountInvoice("member", true, true, [], {
      ...invoice,
      status: "draft",
      finalizedAt: null,
      sellerProfileId: toSafeId<"sellerProfile">(
        "7d0f3b1e-52a4-4c0e-9a57-3f5c1f0a6c11",
      ),
      draftNumber,
    });
    expect(
      view.queryAllByText(messages.errors.apiCodes.invoiceNumberTaken),
    ).toHaveLength(said);
    expect(
      isDisabledControl(
        view.getByRole("button", { name: messages.billing.invoices.finalize }),
      ),
    ).toBe(false);
  },
);

test.each([
  { before: "taken", after: "available" },
  { before: "available", after: "taken" },
] as const)(
  "saving another number on a draft turns $before into $after without a reload",
  async ({ before, after }) => {
    const draft = {
      ...draftInvoice,
      sellerProfileId: toSafeId<"sellerProfile">(
        "7d0f3b1e-52a4-4c0e-9a57-3f5c1f0a6c11",
      ),
    } satisfies Invoice;
    const { client, view } = await mountInvoice("member", true, true, [], {
      ...draft,
      draftNumber: before,
    });
    const notices = () =>
      view.queryAllByText(messages.errors.apiCodes.invoiceNumberTaken).length;
    expect(notices()).toBe(before === "taken" ? 1 : 0);
    const answer = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        return request.method === "GET" && pathname.endsWith(INVOICE_ID)
          ? Response.json({
              ...draft,
              invoiceNumber: "INV-2026-777",
              draftNumber: after,
            } satisfies Invoice)
          : await answer(request);
      },
      { preconnect: () => undefined },
    );

    fireEvent.click(
      await view.findByRole("button", {
        name: messages.billing.invoices.editInvoice,
      }),
    );
    fireEvent.change(
      await view.findByLabelText(messages.billing.invoices.invoiceNumber),
      { target: { value: "INV-2026-777" } },
    );
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: messages.common.save }));
    });

    expect(await view.findByText("INV-2026-777")).toBeDefined();
    expect(invoiceUpdates).toEqual([{ invoiceNumber: "INV-2026-777" }]);
    expect(notices()).toBe(after === "taken" ? 1 : 0);
    view.unmount();
    client.clear();
  },
);

const removalMessages = messages.billing.invoices.removal;

test.each([
  {
    waits: "a replacement for its credit note",
    text: removalMessages.replacementAfterCreditNote,
    shown: {
      status: "draft",
      finalizedAt: null,
      replacementIssue: {
        type: "issue_credit_note",
        creditNoteId: FOLLOW_UP_ID,
      },
    },
  },
  {
    waits: "a replacement for the rest of the credit",
    text: removalMessages.replacementAfterRest,
    shown: {
      status: "draft",
      finalizedAt: null,
      replacementIssue: { type: "credit_the_rest", invoiceId: FOLLOW_UP_ID },
    },
  },
  {
    waits: "a replacement for a credit note with the right VAT",
    text: removalMessages.replacementAfterVat,
    shown: {
      status: "draft",
      finalizedAt: null,
      replacementIssue: { type: "correct_the_vat", invoiceId: FOLLOW_UP_ID },
    },
  },
  {
    waits: "a credit note whose VAT is final for the replacement's deletion",
    text: removalMessages.replacementVatFinal,
    shown: {
      documentType: "credit_note",
      creditNoteReplacement: {
        type: "vat_is_final",
        invoiceId: FOLLOW_UP_ID,
        invoiceNumber: null,
      },
    },
  },
  {
    waits: "an issued credit note for the replacement",
    text: removalMessages.replacementNext,
    shown: {
      documentType: "credit_note",
      creditNoteReplacement: {
        type: "ready",
        invoiceId: FOLLOW_UP_ID,
        invoiceNumber: null,
      },
    },
  },
  {
    waits: "nothing beside an issued replacement",
    text: removalMessages.replacementNumber.replace("{number}", "INV-2"),
    shown: {
      documentType: "credit_note",
      creditNoteReplacement: {
        type: "issued",
        invoiceId: FOLLOW_UP_ID,
        invoiceNumber: "INV-2",
      },
    },
  },
] satisfies readonly {
  waits: string;
  text: string;
  shown: Partial<Invoice>;
}[])("$waits: the page leads there", async ({ text, shown }) => {
  const { view } = await mountInvoice("member", true, true, [], {
    ...invoice,
    ...shown,
  });
  expect(view.getByRole("link", { name: text }).getAttribute("href")).toBe(
    `/workspaces/${WORKSPACE_ID}/invoices/${FOLLOW_UP_ID}`,
  );
  expect(
    view.queryByRole("button", { name: messages.billing.invoices.finalize }),
  ).toBeNull();
});

test("a replacement whose credit notes keep other VAT says how the work is billed", async () => {
  const { view } = await mountInvoice("member", true, true, [], {
    ...invoice,
    status: "draft",
    finalizedAt: null,
    replacementIssue: { type: "vat_is_final", invoiceId: FOLLOW_UP_ID },
  });
  expect(view.getByText(removalMessages.replacementVatFinal)).toBeTruthy();
  expect(
    view.queryByRole("button", { name: messages.billing.invoices.finalize }),
  ).toBeNull();
});

test.each([
  ["waiting", removalMessages.replacementAfterRest],
  ["waiting_for_vat", removalMessages.replacementAfterVat],
] as const)(
  "a credit note whose replacement is %s says what comes before it",
  async (type, text) => {
    const { view } = await mountInvoice("member", true, true, [], {
      ...invoice,
      documentType: "credit_note",
      creditNoteReplacement: {
        type,
        invoiceId: FOLLOW_UP_ID,
        invoiceNumber: null,
      },
    });
    expect(view.getByText(text)).toBeTruthy();
    expect(view.queryByText(removalMessages.replacementNext)).toBeNull();
  },
);

test.each([
  ["voided_replacement", removalMessages.replacementVoided],
  ["credit_note_keeps_work", removalMessages.replacementVoidedCreditNote],
  ["credited_work_kept", removalMessages.creditedWorkKept],
] as const)(
  "an invoice blocked by %s names the way on",
  async (reason, text) => {
    const { view } = await mountInvoice("member", true, true, [], {
      ...invoice,
      removal: { type: "blocked", reason, nextStep: "" },
    });
    expect(view.getByText(text)).toBeDefined();
  },
);

const listedNote = (
  number: string,
  status: "sent" | "void",
  final: boolean,
  refundedAmount = 0,
) => ({
  id: toSafeId<"invoice">(`01900000-0000-7000-8000-0000000000${number}`),
  invoiceNumber: `CN-${number}`,
  invoiceDate: "2026-01-20",
  refundedAmount,
  status,
  final,
});

test.each([
  {
    voidable: "the only credit note that can be voided",
    rows: [
      listedNote("91", "void", false),
      listedNote("92", "sent", true),
      listedNote("93", "sent", false),
    ],
    text: removalMessages.replacementVoidedCreditNoteNumber.replaceAll(
      "{number}",
      "CN-93",
    ),
  },
  {
    voidable: "none of two that can be voided",
    rows: [listedNote("92", "sent", false), listedNote("93", "sent", false)],
    text: removalMessages.replacementVoidedCreditNote,
  },
  {
    voidable: "no credit note beside a refunded one",
    rows: [
      listedNote("93", "sent", false),
      listedNote("94", "sent", false, 100),
    ],
    text: removalMessages.replacementVoidedCreditNote,
  },
  {
    voidable: "no single credit note with a refund",
    rows: [listedNote("94", "sent", false, 100)],
    text: removalMessages.replacementVoidedCreditNote,
  },
])("the way on names $voidable", async ({ rows, text }) => {
  const { view } = await mountInvoice("member", true, true, [], {
    ...invoice,
    creditNotes: { type: "complete", rows: [...rows] },
    removal: {
      type: "blocked",
      reason: "credit_note_keeps_work",
      nextStep: "",
    },
  });
  expect(view.getByText(text)).toBeDefined();
  for (const { invoiceNumber, status } of rows) {
    const shown = messages.billing.invoices.statuses[status];
    expect(
      view.getByRole("link", {
        name: (name) => name.startsWith(`${invoiceNumber} · ${shown}`),
      }),
    ).toBeDefined();
  }
});

test("an ordinary credited invoice gives no advice about voiding", async () => {
  const { view } = await mountInvoice("member", true, true, [], {
    ...invoice,
    removal: { type: "blocked", reason: "issued_credit_note", nextStep: "" },
  });
  expect(view.queryByText(removalMessages.replacementVoided)).toBeNull();
  expect(
    view.queryByText(removalMessages.replacementVoidedCreditNote),
  ).toBeNull();
  expect(view.queryByText(removalMessages.creditedWorkKept)).toBeNull();
});

test("a correction still running cannot be sent again from a reopened dialog", async () => {
  const start = messages.billing.invoices.removal.correctInvoice;
  const confirm = messages.billing.invoices.removal.correctConfirm;
  const page = await mountStatusActions("sent", {
    shown: { lines: [BILLED_LINE] },
  });
  const pageFetch = globalThis.fetch;
  const reply = Promise.withResolvers<Response>();
  let writes = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "GET") {
        return await pageFetch(request);
      }
      writes += 1;
      return await reply.promise;
    },
    { preconnect: () => undefined },
  );
  try {
    await page.choose(start);
    await page.press(confirm);
    await waitFor(() => expect(writes).toBe(1));
    await page.press(messages.common.cancel);
    await waitFor(() =>
      expect(page.view.queryAllByRole("dialog").length).toBe(0),
    );

    await page.choose(start);
    const again = await page.findButton(confirm);
    expect(again.getAttribute("aria-disabled")).toBe("true");
    await page.press(confirm);
    await act(async () =>
      reply.resolve(Response.json({ message: "Refused" }, { status: 409 })),
    );
    await page.settled();

    expect(writes).toBe(1);
    const retry = await page.findButton(confirm);
    expect(retry.getAttribute("aria-disabled")).not.toBe("true");
  } finally {
    globalThis.fetch = pageFetch;
    page.close();
  }
});

test("finalizing says what happened and offers the way back once", async () => {
  const page = await mountStatusActions("draft", { sending: true });
  try {
    await page.press(messages.billing.invoices.finalize);

    const said = await page.view.findByRole("status");
    expect(said.textContent).toContain(invoice.invoiceNumber);
    await page.press(messages.common.actions);
    await page.view.findByRole("menu");
    expect(
      page.view.queryByRole("menuitem", {
        name: messages.billing.revertToDraft,
      }),
    ).toBeNull();
    await act(async () => {
      fireEvent.click(
        within(said).getByRole("button", {
          name: messages.billing.revertToDraft,
          hidden: true,
        }),
      );
    });

    expect(
      await page.view.findByText(STATUS_LABELS.draft, { selector: STATUS }),
    ).toBeDefined();
    expect(page.view.queryByRole("status")).toBeNull();
    expect(page.server.actions).toEqual(["finalize", "revert_to_draft"]);
  } finally {
    page.close();
  }
});

test("the second click of a double click on finalize sends nothing", async () => {
  const page = await mountStatusActions("draft", { sending: true });
  try {
    await page.press(messages.billing.invoices.finalize);
    const send = await page.findButton(messages.billing.invoices.send);
    await act(async () => {
      fireEvent.click(send, { detail: 2 });
    });
    expect(page.view.queryByRole("dialog")).toBeNull();

    // A press at another point is one of its own, however soon it comes.
    await act(async () => {
      fireEvent.click(send, { clientX: 200, detail: 1 });
    });
    expect(await page.view.findByRole("dialog")).toBeDefined();
  } finally {
    page.close();
  }
});

test("a sent invoice past its due date leads with what is due and says it is late once", async () => {
  const page = await mountStatusActions("sent", {
    shown: {
      payments: [DEPOSIT],
      paidAmount: cents(2000),
      outstandingAmount: cents(8000),
      totalAmount: cents(10_000),
      dueDate: "2020-02-15",
    },
  });
  try {
    expect(
      await page.view.findByRole("heading", {
        name: "Outstanding €80.00 of €100.00",
      }),
    ).toBeDefined();
    expect(
      page.view.getAllByText(messages.billing.invoices.overdue),
    ).toHaveLength(1);
    expect(
      page.view.getAllByRole("button", {
        name: messages.billing.invoices.payments.record,
      }),
    ).toHaveLength(1);
  } finally {
    page.close();
  }
});

test("a member who may only read an invoice gets no main button", async () => {
  const { client, view } = await mountInvoice("external", true, true, [], {
    ...invoice,
    status: "draft",
    invoiceNumber: null,
  });
  expect(
    await view.findByText(messages.billing.invoices.noNumberYet),
  ).toBeDefined();
  expect(view.getAllByText(STATUS_LABELS.draft)).toHaveLength(1);
  expect(
    view.queryByRole("button", { name: messages.billing.invoices.finalize }),
  ).toBeNull();
  view.unmount();
  client.clear();
});

test("an invoice shown from an earlier read takes no action until it is read again", async () => {
  const page = await mountStatusActions("draft");
  const { queryKey } = invoiceByIdOptions(GRANT, {
    workspaceId: WORKSPACE_ID,
    invoiceId: INVOICE_ID,
  });
  try {
    await act(async () => page.history.push("/elsewhere"));
    await page.client.invalidateQueries({ queryKey, refetchType: "none" });
    page.server.readable = false;
    page.server.routeReads = true;
    await act(async () => page.history.back());

    const notice = await page.view.findByRole("alert");
    expect(notice.textContent).toContain(
      messages.billing.invoices.statusUnconfirmed,
    );
    await page.press(messages.billing.invoices.finalize);
    expect(page.server.actions).toEqual([]);

    page.server.readable = true;
    await page.press(messages.common.refresh);
    await waitFor(() =>
      expect(page.view.queryByRole("alert") === null).toBe(true),
    );
    await page.press(messages.billing.invoices.finalize);
    await page.settled();
    expect(page.server.actions).toEqual(["finalize"]);
  } finally {
    page.close();
  }
});

test("a payment being recorded waits, with what was typed, until the invoice is read again", async () => {
  const page = await mountStatusActions("sent", {
    shown: { outstandingAmount: cents(8000), totalAmount: cents(8000) },
  });
  const { queryKey } = invoiceByIdOptions(GRANT, {
    workspaceId: WORKSPACE_ID,
    invoiceId: INVOICE_ID,
  });
  const record = messages.billing.invoices.payments.record;
  try {
    await page.press(record);
    const dialog = within(await page.view.findByRole("dialog"));
    const reference = await dialog.findByRole("textbox", {
      name: messages.common.reference,
    });
    await act(async () => {
      fireEvent.change(reference, { target: { value: "Bank 42" } });
    });
    page.server.readable = false;
    await act(async () => {
      await page.client.invalidateQueries({ queryKey });
    });

    expect((await dialog.findByRole("alert")).textContent).toContain(
      messages.billing.invoices.statusUnconfirmed,
    );
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: record }));
      const form = reference.closest("form") ?? panic("The dialog has a form");
      fireEvent.submit(form);
    });
    expect(requests.filter((path) => path.endsWith("/payments"))).toEqual([]);

    page.server.readable = true;
    await act(async () => {
      fireEvent.click(
        dialog.getByRole("button", { name: messages.common.refresh }),
      );
    });
    await waitFor(() =>
      expect(dialog.queryByRole("alert") === null).toBe(true),
    );
    expect(reference.getAttribute("value")).toBe("Bank 42");
  } finally {
    page.close();
  }
});

test("a question asked before a failed read removes nothing", async () => {
  const page = await mountStatusActions("draft", {
    shown: { finalizedAt: null, sentAt: null, lines: [BILLED_LINE] },
  });
  const { queryKey } = invoiceByIdOptions(GRANT, {
    workspaceId: WORKSPACE_ID,
    invoiceId: INVOICE_ID,
  });
  try {
    await page.press(messages.common.remove);
    const question = within(await page.view.findByRole("alertdialog"));
    page.server.readable = false;
    await act(async () => {
      await page.client.invalidateQueries({ queryKey });
    });
    // The page behind the question knows by now.
    await page.view.findAllByText(messages.billing.invoices.statusUnconfirmed);
    await act(async () => {
      fireEvent.click(
        question.getByRole("button", {
          name: messages.billing.invoices.removeLine,
        }),
      );
    });

    expect(
      await question.findByText(messages.billing.invoices.statusUnconfirmed),
    ).toBeDefined();
    expect(requests.filter((path) => path.includes("/lines/"))).toEqual([]);
  } finally {
    page.close();
  }
});

test("an unsaved line edit stays when a colleague's line arrives", async () => {
  const shown = {
    finalizedAt: null,
    sentAt: null,
    lines: [BILLED_LINE],
  };
  const page = await mountStatusActions("draft", { shown });
  const { queryKey } = invoiceByIdOptions(GRANT, {
    workspaceId: WORKSPACE_ID,
    invoiceId: INVOICE_ID,
  });
  const lineField = (name: string) => page.view.getByRole("textbox", { name });
  try {
    await page.view.findByRole("textbox", {
      name: messages.billing.invoiceComposer.rate,
    });
    fireEvent.change(lineField(messages.common.description), {
      target: { value: "Lease review, my words" },
    });
    await act(async () => {
      page.client.setQueryData(queryKey, {
        ...invoice,
        ...shown,
        status: "draft",
        lines: [
          {
            ...BILLED_LINE,
            description: "Lease review, a colleague's words",
            quantity: "2",
          },
        ],
      });
    });

    await waitFor(() =>
      expect(
        lineField(messages.billing.invoices.lineOverrides.quantity),
      ).toHaveProperty("value", "2"),
    );
    expect(lineField(messages.common.description)).toHaveProperty(
      "value",
      "Lease review, my words",
    );
  } finally {
    page.close();
  }
});

test("an invoice that cannot be read says so in its page and reads it again", async () => {
  const page = await mountStatusActions("sent");
  const { queryKey } = invoiceByIdOptions(GRANT, {
    workspaceId: WORKSPACE_ID,
    invoiceId: INVOICE_ID,
  });
  try {
    await act(async () => page.history.push("/elsewhere"));
    page.client.removeQueries({ queryKey, exact: true });
    page.server.readable = false;
    page.server.routeReads = true;
    await act(async () => page.history.back());

    const retry = await page.findButton(messages.common.retry);
    expect(page.view.getByLabelText(messages.common.back)).toBeDefined();
    page.server.readable = true;
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(await page.view.findByText(invoice.invoiceNumber)).toBeDefined();
  } finally {
    page.close();
  }
});

test.each([
  { grossAmount: 12_100, header: "Amount incl. VAT", vatAmount: 2100 },
  { grossAmount: 10_000, header: "Amount", vatAmount: 0 },
])(
  "the lines' amounts are named $header when they hold $vatAmount of VAT",
  async ({ grossAmount, header, vatAmount }) => {
    const page = await mountStatusActions("sent", {
      shown: {
        lines: [
          {
            ...BILLED_LINE,
            grossAmount: cents(grossAmount),
            vatAmount: cents(vatAmount),
          },
        ],
      },
    });
    try {
      expect(await page.view.findByText(header)).toBeDefined();
    } finally {
      page.close();
    }
  },
);
