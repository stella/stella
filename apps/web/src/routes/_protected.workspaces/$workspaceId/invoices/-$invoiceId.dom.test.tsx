import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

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
const { cleanup, render, waitFor, fireEvent, act, within } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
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
  status: InvoiceStatus;

  constructor(status: InvoiceStatus) {
    this.status = status;
  }

  async answer(request: Request): Promise<Response> {
    if (request.method === "GET") {
      if (!this.readable) {
        throw new TypeError("Connection lost while reading the invoice");
      }
      return Response.json({ ...invoice, status: this.status });
    }
    const body: unknown = await request.json();
    const action =
      typeof body === "object" && body !== null && "action" in body
        ? String(body.action)
        : panic("A transition names its action");
    this.actions.push(action);
    const lost = this.lostReply;
    this.lostReply = null;
    if (lost === "before_commit") {
      return loseReply(this.lostAs);
    }
    const move =
      API_TRANSITIONS[action] ?? panic("Unknown invoice action", action);
    if (!move.from.includes(this.status)) {
      return Response.json(
        {
          code: "invoice_transition_unavailable",
          message: `Cannot ${action} invoice from its current status`,
        },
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
  return { client, view, history: appRouter.history };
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

type StatusPageOptions = {
  shown?: Partial<Invoice>;
  /** Whether invoices can be emailed; one was already. */
  sending?: boolean;
};

const mountStatusActions = async (
  status: InvoiceStatus,
  { shown = {}, sending = false }: StatusPageOptions = {},
) => {
  const server = new InvoiceStatusServer(status);
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
  const { client, view, history } = await mountInvoice(
    "member",
    sending,
    sending,
    sending ? [PAST_SEND] : [],
    { ...invoice, ...shown, status },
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
    settled: async () =>
      await waitFor(() => expect(client.isMutating()).toBe(0)),
    close: () => {
      toast.mockRestore();
      view.unmount();
      client.clear();
    },
  };
};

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
    label: messages.billing.invoices.void,
    from: "finalized",
    to: "void",
  },
] as const;

const pressAction = async (
  page: Awaited<ReturnType<typeof mountStatusActions>>,
  { action, label }: (typeof STATUS_ACTIONS)[number],
  presses = 1,
) => {
  let target = await page.findButton(label);
  if (action === "void") {
    await page.press(label);
    target = within(await page.view.findByRole("alertdialog")).getByRole(
      "button",
      { name: messages.billing.invoices.voidInvoice },
    );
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
          selector: "h2 + span",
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
          selector: "h2 + span",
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

const VOID = STATUS_ACTIONS[3];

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
      await page.view.findByText(STATUS_LABELS.void, {
        selector: "h2 + span",
      }),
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
        await page.view.findByText(STATUS_LABELS.void, {
          selector: "h2 + span",
        }),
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
        const outdated = await page.findButton(label);
        expect(outdated.getAttribute("aria-disabled")).toBe("true");
        await page.press(label);
      }
      expect(page.server.actions).toEqual([statusAction.action]);
      expect(page.toast).not.toHaveBeenCalled();

      page.server.readable = true;
      await page.press(messages.common.refresh);

      expect(
        await page.view.findByText(STATUS_LABELS[statusAction.to], {
          selector: "h2 + span",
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

test("an action the current status no longer allows says so and shows that status", async () => {
  const page = await mountStatusActions("finalized");
  page.server.status = "draft";
  try {
    await page.press(messages.billing.invoices.markSent);

    expect(
      await page.findButton(messages.billing.invoices.finalize),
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
  workspace: {
    id: toSafeId<"workspace">(WORKSPACE_ID),
    name: "Lease",
    color: null,
  },
} satisfies Invoice["lines"][number];

const DEPOSIT = {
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
    label: messages.billing.invoices.finalize,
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
      messages.common.delete,
      messages.billing.invoices.deduction.deductAdvance,
      messages.common.remove,
      messages.billing.invoices.lineOverrides.resetRecorded,
    ],
  },
  {
    from: "finalized",
    label: messages.billing.invoices.markSent,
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
      messages.billing.invoices.sending.sendAgain,
      messages.billing.invoices.issueCreditNote,
      messages.billing.invoices.removal.correctInvoice,
      messages.billing.invoices.payments.record,
      messages.billing.invoices.payments.void,
    ],
  },
] satisfies readonly {
  from: InvoiceStatus;
  label: string;
  shown: Partial<Invoice>;
  offers: readonly string[];
}[];

/** What stays available whatever the status: reading, and closing a link. */
const STATUS_FREE_BUTTONS = new Set<string>([
  messages.common.refresh,
  messages.templates.downloadPdf,
  messages.billing.invoices.sending.revoke,
]);

const enabledControls = (page: HTMLElement): string[] => [
  ...within(page)
    .getAllByRole("button")
    .filter(
      (control) =>
        control.getAttribute("aria-disabled") !== "true" &&
        !control.hasAttribute("disabled") &&
        control.getAttribute("aria-busy") !== "true",
    )
    .map(
      (control) => control.getAttribute("aria-label") ?? control.textContent,
    ),
  ...within(page)
    .queryAllByRole("textbox")
    .filter((control) => !control.hasAttribute("disabled"))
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
  async ({ from, label, shown, offers, blocking, readable, lostReply }) => {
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

      await page.press(label);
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
  const { queryKey } = invoiceByIdOptions(WORKSPACE_ID, INVOICE_ID);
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
    await page.press(messages.billing.invoices.markSent);

    const running = await page.findButton(messages.billing.invoices.markSent);
    expect(running.getAttribute("aria-busy")).toBe("true");
    for (const name of [
      messages.billing.revertToDraft,
      messages.billing.invoices.void,
    ]) {
      const waiting = await page.findButton(name);
      expect(waiting.getAttribute("aria-disabled")).toBe("true");
      await page.press(name);
    }
    expect(page.view.queryByRole("alertdialog")).toBeNull();
    await act(async () => gate.resolve(undefined));
    await page.settled();
    expect(page.server.actions).toEqual(["send"]);
  } finally {
    held.mockRestore();
    page.close();
  }
});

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
      await page.press(start);
      await page.press(confirm);
      await waitFor(() => expect(writes).toBe(1));
      await act(async () => {
        await page.client.invalidateQueries({
          queryKey: invoiceByIdOptions(WORKSPACE_ID, INVOICE_ID).queryKey,
        });
      });
      await waitFor(() =>
        // The open dialog hides the page behind it from the default query.
        expect(
          page.view.queryAllByRole("button", { name: start, hidden: true })
            .length,
        ).toBe(0),
      );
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

/** What the page learns of a recalculation before it reads the invoice again. */
const RECALCULATION_REPLIES = [
  {
    reply: "confirmed",
    answer: () => Response.json({ id: INVOICE_ID }),
    notice: messages.billing.invoices.statusOutOfDate,
  },
  {
    reply: "lost",
    answer: () => {
      throw new TypeError("Failed to fetch");
    },
    notice: messages.billing.invoices.statusUnconfirmed,
  },
];

test.each(RECALCULATION_REPLIES)(
  "a draft whose VAT recalculation is $reply is not issued until its new total is read",
  async ({ answer, notice }) => {
    const page = await mountStatusActions("draft", {
      shown: { totalAmount: cents(10_000) },
    });
    const pageFetch = globalThis.fetch;
    const writes: unknown[] = [];
    let readable = true;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (request.method === "POST" && pathname.endsWith("/transition")) {
          writes.push(await request.json());
          return Response.json(
            { code: "invoice_line_vat_outdated", message: "Outdated VAT" },
            { status: 409 },
          );
        }
        if (request.method === "PATCH" && pathname.endsWith(INVOICE_ID)) {
          writes.push(await request.json());
          readable = false;
          return answer();
        }
        if (request.method === "GET" && pathname.endsWith(INVOICE_ID)) {
          return readable
            ? Response.json({
                ...invoice,
                status: "draft",
                totalAmount: cents(writes.length > 1 ? 12_100 : 10_000),
              })
            : Response.json({ message: "Unreadable" }, { status: 503 });
        }
        return await pageFetch(request);
      },
      { preconnect: () => undefined },
    );
    try {
      await page.press(messages.billing.invoices.finalize);
      await page.press(messages.billing.invoices.recalculateVat);
      await page.view.findAllByText(notice);
      await page.settled();

      const blocked = await page.findButton(messages.billing.invoices.finalize);
      expect(blocked.getAttribute("aria-disabled")).toBe("true");
      await page.press(messages.billing.invoices.finalize);
      expect(writes).toEqual([
        { action: "finalize" },
        { recalculateVat: true },
      ]);

      readable = true;
      await page.press(messages.common.refresh);
      await waitFor(() =>
        expect(page.view.getByText(/121\.00/u)).toBeDefined(),
      );
      expect(page.view.queryAllByText(notice)).toHaveLength(0);
      const open = await page.findButton(messages.billing.invoices.finalize);
      expect(open.getAttribute("aria-disabled")).not.toBe("true");
    } finally {
      globalThis.fetch = pageFetch;
      page.close();
    }
  },
);

test("a read already running when the VAT is recalculated does not open the draft for issuing", async () => {
  const page = await mountStatusActions("draft", {
    shown: { totalAmount: cents(10_000) },
  });
  const pageFetch = globalThis.fetch;
  const recalculated = Promise.withResolvers<Response>();
  const earlierRead = Promise.withResolvers<Response>();
  const writes: string[] = [];
  let reads = 0;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname.endsWith("/transition")) {
        writes.push("transition");
        return Response.json(
          { code: "invoice_line_vat_outdated", message: "Outdated VAT" },
          { status: 409 },
        );
      }
      if (request.method === "PATCH" && pathname.endsWith(INVOICE_ID)) {
        writes.push("recalculate");
        return await recalculated.promise;
      }
      if (request.method === "GET" && pathname.endsWith(INVOICE_ID)) {
        if (!writes.includes("recalculate")) {
          return Response.json({
            ...invoice,
            status: "draft",
            totalAmount: cents(10_000),
          });
        }
        reads += 1;
        return reads === 1
          ? await earlierRead.promise
          : Response.json({ message: "Unreadable" }, { status: 503 });
      }
      return await pageFetch(request);
    },
    { preconnect: () => undefined },
  );
  try {
    await page.press(messages.billing.invoices.finalize);
    await page.press(messages.billing.invoices.recalculateVat);
    await waitFor(() => expect(writes).toContain("recalculate"));
    let refreshed: Promise<void> = Promise.resolve();
    act(() => {
      refreshed = page.client.invalidateQueries({
        queryKey: invoiceByIdOptions(WORKSPACE_ID, INVOICE_ID).queryKey,
      });
    });
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => {
      recalculated.resolve(Response.json({ id: INVOICE_ID }));
    });
    await act(async () => {
      earlierRead.resolve(
        Response.json({
          ...invoice,
          status: "draft",
          totalAmount: cents(10_000),
        }),
      );
      await refreshed;
    });
    await page.view.findAllByText(messages.billing.invoices.statusOutOfDate);
    await page.settled();

    const finalize = await page.findButton(messages.billing.invoices.finalize);
    expect(finalize.getAttribute("aria-disabled")).toBe("true");
    await page.press(messages.billing.invoices.finalize);
    expect(writes).toEqual(["transition", "recalculate"]);
  } finally {
    globalThis.fetch = pageFetch;
    page.close();
  }
});

test("a draft refused for its VAT shows the new total after a recalculation and is not issued by it", async () => {
  const page = await mountStatusActions("draft", {
    shown: { totalAmount: cents(10_000) },
  });
  const pageFetch = globalThis.fetch;
  const writes: unknown[] = [];
  const newTotal = Promise.withResolvers<undefined>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (request.method === "POST" && pathname.endsWith("/transition")) {
        writes.push(await request.json());
        return Response.json(
          { code: "invoice_line_vat_outdated", message: "Outdated VAT" },
          { status: 409 },
        );
      }
      if (request.method === "PATCH" && pathname.endsWith(INVOICE_ID)) {
        writes.push(await request.json());
        return Response.json({ id: INVOICE_ID });
      }
      if (request.method === "GET" && pathname.endsWith(INVOICE_ID)) {
        await newTotal.promise;
        return Response.json({
          ...invoice,
          status: "draft",
          totalAmount: cents(12_100),
        });
      }
      return await pageFetch(request);
    },
    { preconnect: () => undefined },
  );
  try {
    await page.press(messages.billing.invoices.finalize);
    const reason = await page.view.findByRole("alert");
    expect(reason.textContent).toContain(
      messages.errors.apiCodes.invoiceLineVatOutdated,
    );
    expect(page.toast).not.toHaveBeenCalled();

    await page.press(messages.billing.invoices.recalculateVat);
    const waiting = await page.findButton(messages.billing.invoices.finalize);
    expect(waiting.getAttribute("aria-disabled")).toBe("true");
    await page.press(messages.billing.invoices.finalize);
    await act(async () => newTotal.resolve(undefined));
    await waitFor(() =>
      expect(page.view.queryAllByRole("alert").length).toBe(0),
    );
    expect(writes).toEqual([{ action: "finalize" }, { recalculateVat: true }]);
    expect(page.view.getByText(/121\.00/u)).toBeDefined();
    const finalize = await page.findButton(messages.billing.invoices.finalize);
    expect(finalize.getAttribute("aria-disabled")).not.toBe("true");
  } finally {
    page.close();
  }
});
