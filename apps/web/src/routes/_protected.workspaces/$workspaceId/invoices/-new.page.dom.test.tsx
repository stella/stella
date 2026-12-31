import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { INVOICE_PAYMENT_INSTRUCTIONS } from "@stll/api-contract/billing";
import type { TimeEntryListPage } from "@stll/api-contract/time-entry-types";
import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { RouteErrorLifecycleController } from "@/lib/analytics/route-error-lifecycle";
import type {
  InvoiceActivity,
  InvoicePrefill,
} from "@/lib/workspaces/queries/invoices";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { onlineManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { rootKeys } = await import("@/lib/auth-query-options");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { INVOICE_PREFILL_PERMISSION } =
  await import("@/lib/organization/permissions/permission-grant");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { toSafeId } = await import("@/lib/safe-id");
const { invoiceActivityOptions, invoicePrefillOptions } =
  await import("@/lib/workspaces/queries/invoices");
const { RouteErrorLifecycleProvider } =
  await import("@/lib/analytics/route-error-lifecycle-context");
const { DefaultErrorComponent } = await import("@/components/route-components");
const { NewInvoicePage } = await import("./-new.page");
const { NewInvoicePending } = await import("./-new.pending");
const { Route } = await import("./new");

const WORKSPACE_ID = toSafeId<"workspace">(
  "00000000-0000-4000-8000-000000000041",
);
const INVOICE_ID = toSafeId<"invoice">("00000000-0000-4000-8000-000000000042");
const MEMBER = {
  id: "billing-member",
  activeOrganizationId: "organization-1",
  email: "member@example.test",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const PREFILL = invoicePrefillOptions(ownerGrant(INVOICE_PREFILL_PERMISSION), {
  workspaceId: WORKSPACE_ID,
});

let workKind: "time" | "expense" = "time";
let activity: InvoiceActivity = [];
let splitMonths = false;
const paymentCases = [
  "ordinary",
  ...INVOICE_PAYMENT_INSTRUCTIONS,
  "paused",
] as const;
let paymentCase: (typeof paymentCases)[number] = "ordinary";
let activityReadFails = false;
let holdActivity: Promise<null> | undefined;

/** A matter with approved hours or an approved expense. */
const prefillOf = (entryCount: number) =>
  ({
    currency: "EUR",
    language: "en",
    invoiceDate: "2026-10-30",
    taxableSupplyDate: "2026-10-28",
    dueDays: 14,
    dueDaysSource: "default",
    seller: null,
    sellerSource: "default",
    issueBlockers: [],
    clientId: null,
    buyer: {
      buyerName: "Northwind Shipping",
      buyerRegistrationId: null,
      buyerTaxId: null,
      buyerVatId: null,
      buyerAddressLine1: null,
      buyerAddressLine2: null,
      buyerCity: null,
      buyerPostalCode: null,
      buyerCountry: "DE",
    },
    buyerSource: "client",
    vat: {
      vatTreatment: "not_vat_payer",
      vatRateBps: 0,
      reason: "seller_not_vat_payer",
    },
    vatRatePeriods: [],
    billingMode: "hourly",
    flatFeeAmount: null,
    timeEntries: Array.from(
      { length: workKind === "time" ? entryCount : 0 },
      (_, index) => ({
        id: toSafeId<"timeEntry">(
          `00000000-0000-4000-8000-00000000005${index}`,
        ),
        userId: null,
        dateWorked: splitMonths && index === 1 ? "2026-09-28" : "2026-10-28",
        durationMinutes: 60,
        billedMinutes: 60,
        rateAtEntry: cents(20_000),
        currency: "EUR",
        narrative: "Review of the charter party",
        invoiceNarrative: null,
        noCharge: false,
        taskCode: null,
        activityCode: null,
        timekeeperName: null,
      }),
    ),
    expenses:
      workKind === "expense" && entryCount > 0
        ? [
            {
              id: toSafeId<"expense">("00000000-0000-4000-8000-000000000057"),
              dateIncurred: "2026-10-28",
              amount: cents(5000),
              markup: 0,
              currency: "EUR",
              category: "other",
              description: "Court fee",
              invoiceDescription: null,
            },
          ]
        : [],
  }) satisfies InvoicePrefill;

const currentPrefill = (entryCount: number) => {
  const ordinary = prefillOf(entryCount);
  if (paymentCase === "ordinary") {
    return ordinary;
  }
  return {
    ...ordinary,
    currency: "CZK",
    ...(paymentCase !== "paused" || entryCount > 1
      ? { paymentInstructionCurrency: "CZK" as const }
      : {}),
    buyer: { ...ordinary.buyer, buyerCountry: "CZ" },
    seller: {
      id: toSafeId<"sellerProfile">("00000000-0000-4000-8000-000000000024"),
      legalName: "Harbour Legal",
      vatId: null,
      vatPayer: false,
      defaultCurrency: "CZK",
    },
    timeEntries: ordinary.timeEntries.map((entry) => ({
      ...entry,
      currency: "CZK" as const,
    })),
  } satisfies InvoicePrefill;
};

const submittedTotal = () => {
  const body = saves.at(-1)?.body;
  if (
    typeof body !== "object" ||
    body === null ||
    !("expectedTotalAmount" in body) ||
    typeof body.expectedTotalAmount !== "number"
  ) {
    return panic("Expected the saved invoice amount");
  }
  return body.expectedTotalAmount;
};

let served = 1;
let reads = 0;
let readFails = false;
/** Holds the reply to a read until the test lets it go. */
let holdRead: Promise<null> | undefined;
/** How the next saves are answered, in order; each bills all the work. */
type WorkReply = {
  code: "time_entry_invoiced" | "expense_invoiced" | "invoice_changed";
  existingInvoice?: { workspaceId: string; invoiceId: string };
  remaining?: number;
  refresh?: "failed";
};
const saveReplies: ("lost" | "refused" | "saved" | WorkReply)[] = [];
const saves: { key: string | null; body: unknown; pathname: string }[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith(`/invoices/${WORKSPACE_ID}/ai-activity`)) {
      const body: unknown = await request.json();
      if (
        !body ||
        typeof body !== "object" ||
        !("months" in body) ||
        !Array.isArray(body.months)
      ) {
        return panic("Expected selected invoice months");
      }
      const { months } = body;
      if (months.length === 1) {
        await holdActivity;
      }
      if (activityReadFails && months.length === 1) {
        return Response.json({ message: "Unavailable" }, { status: 500 });
      }
      return Response.json(
        activity.filter((row) => months.includes(row.month)),
      );
    }
    if (pathname.endsWith(`/invoices/${WORKSPACE_ID}/prefill`)) {
      reads += 1;
      await holdRead;
      return readFails
        ? Response.json({ message: "Unavailable" }, { status: 500 })
        : Response.json(currentPrefill(served));
    }
    if (
      request.method === "PUT" &&
      (pathname.endsWith(`/invoices/${WORKSPACE_ID}`) ||
        pathname.endsWith(`/invoices/${WORKSPACE_ID}/payment-instructions`))
    ) {
      saves.push({
        pathname,
        key: request.headers.get("Idempotency-Key"),
        body: await request.json(),
      });
      served = 0;
      const reply = saveReplies.shift();
      if (typeof reply === "object") {
        const { remaining, refresh, ...problem } = reply;
        served = remaining ?? 0;
        readFails = refresh === "failed";
        return Response.json(
          { message: "Work changed", ...problem },
          { status: 409 },
        );
      }
      switch (reply) {
        case "lost":
          throw new TypeError("Failed to fetch");
        case "refused":
          return Response.json({ message: "Already billed" }, { status: 400 });
        case "saved":
          return Response.json({
            id: INVOICE_ID,
            totalAmount: submittedTotal(),
          });
        case undefined:
          return panic("Unexpected save");
        default:
          reply satisfies never;
      }
    }
    if (pathname.endsWith(`/invoices/${WORKSPACE_ID}/${INVOICE_ID}`)) {
      return Response.json({
        id: INVOICE_ID,
        status: "draft",
        invoiceNumber: null,
        totalAmount: submittedTotal(),
        currency: paymentCase === "ordinary" ? "EUR" : "CZK",
        ...(paymentCase !== "ordinary" &&
          paymentCase !== "paused" && { paymentInstruction: paymentCase }),
        dueDate: null,
      });
    }
    if (
      pathname.includes("/time-entries/") ||
      pathname.includes("/expenses/")
    ) {
      return Response.json({
        items: [],
        limit: 50,
        nextCursor: null,
      } satisfies TimeEntryListPage);
    }
    return panic("Unexpected new invoice request", {
      method: request.method,
      pathname,
    });
  },
  { preconnect: () => undefined },
);

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => cleanup());
  for (const client of clients.splice(0)) {
    client.clear();
  }
  served = 1;
  workKind = "time";
  splitMonths = false;
  paymentCase = "ordinary";
  activity = [];
  activityReadFails = false;
  holdActivity = undefined;
  reads = 0;
  readFails = false;
  holdRead = undefined;
  saveReplies.length = 0;
  saves.length = 0;
  onlineManager.setOnline(true);
  mock.restore();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const routeErrors = {
  caught: () => undefined,
  routeResolved: () => undefined,
  retryStarted: async () => undefined,
  shown: () => undefined,
  updateInspectorState: () => undefined,
} satisfies RouteErrorLifecycleController;

const HOME = "matter home";
const EXISTING_INVOICE = "Existing invoice";

const openMatter = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(rootKeys.role, "owner");
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: MEMBER.activeOrganizationId,
      userId: MEMBER.id,
    }),
    { timeZone: "UTC" },
  );
  const root = createRootRoute({ component: Outlet });
  const protectedRoute = createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ queryClient: client, user: { id: MEMBER.id } }),
  });
  const home = createRoute({
    getParentRoute: () => protectedRoute,
    path: "/",
    component: () => <p>{HOME}</p>,
  });
  const newInvoice = createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId/invoices/new",
    loader: async ({ context, params }) => {
      const { loader } = Route.options;
      if (typeof loader !== "function") {
        return panic("The new invoice route declares a loader");
      }
      await Reflect.apply(loader, undefined, [{ context, params }]);
      return undefined;
    },
    component: NewInvoicePage,
    pendingComponent: NewInvoicePending,
  });
  const detail = createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces/$workspaceId/invoices/$invoiceId",
    component: () => <p>{EXISTING_INVOICE}</p>,
  });
  const router = createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([home, newInvoice, detail]),
    ]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    defaultErrorComponent: DefaultErrorComponent,
    isServer: false,
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={MEMBER}>
            <RouteErrorLifecycleProvider controller={routeErrors}>
              <RouterProvider router={router} />
            </RouteErrorLifecycleProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const go = async (path: string) => {
    await act(async () => {
      await router.navigate({ href: path });
    });
  };
  return {
    client,
    router,
    openInvoice: async () =>
      await go(`/workspaces/${WORKSPACE_ID}/invoices/new`),
    leave: async () => {
      await go("/");
      await screen.findByText(HOME);
    },
  };
};

/** Ages the answer the page read before, as a later visit finds it. */
const ageBy = (client: InstanceType<typeof QueryClient>, ms: number) => {
  const read =
    client.getQueryState(PREFILL.queryKey) ?? panic("Nothing was read before");
  client.setQueryData(PREFILL.queryKey, prefillOf(1), {
    updatedAt: read.dataUpdatedAt - ms,
  });
};

const includeBoxes = () =>
  screen
    .queryAllByRole("checkbox", {
      name: messages.billing.invoiceComposer.include,
    })
    .map((box) => box.getAttribute("aria-checked"));

test("opening reads the unbilled work once, also after its preload", async () => {
  const { client, router, openInvoice } = await openMatter();
  await act(async () => {
    await router.preloadRoute({
      to: "/workspaces/$workspaceId/invoices/new",
      params: { workspaceId: WORKSPACE_ID },
    });
  });
  expect(reads).toBe(1);
  ageBy(client, 1500);
  await openInvoice();
  await waitFor(() => expect(includeBoxes()).toEqual(["true"]));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(reads).toBe(1);
});

test("a later visit opens on one new read with all its work ticked", async () => {
  const { client, openInvoice, leave } = await openMatter();
  await openInvoice();
  await waitFor(() => expect(includeBoxes()).toEqual(["true"]));
  await leave();
  ageBy(client, 60_000);
  served = 2;
  await openInvoice();
  await waitFor(() => expect(includeBoxes()).toEqual(["true", "true"]));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(reads).toBe(2);
});

test("a later visit whose read fails says so and opens after a retry", async () => {
  const { client, openInvoice, leave } = await openMatter();
  await openInvoice();
  await waitFor(() => expect(includeBoxes()).toEqual(["true"]));
  await leave();
  ageBy(client, 60_000);
  readFails = true;
  await openInvoice();
  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  expect(includeBoxes()).toEqual([]);
  readFails = false;
  served = 2;
  await act(async () => {
    fireEvent.click(retry);
  });
  await waitFor(() => expect(includeBoxes()).toEqual(["true", "true"]));
});

test("a first read that fails is said on the page, and Retry leads on", async () => {
  readFails = true;
  const { openInvoice } = await openMatter();
  await openInvoice();
  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  expect(
    screen.getByRole("link", { name: messages.common.back }),
  ).toBeDefined();
  readFails = false;
  await act(async () => {
    fireEvent.click(retry);
  });
  await waitFor(() => expect(includeBoxes()).toEqual(["true"]));
});

test("a later visit offline says so and opens once back online", async () => {
  const { client, openInvoice, leave } = await openMatter();
  await openInvoice();
  await waitFor(() => expect(includeBoxes()).toEqual(["true"]));
  await leave();
  ageBy(client, 60_000);
  onlineManager.setOnline(false);
  await openInvoice();
  await screen.findByText(messages.common.networkError);
  expect(includeBoxes()).toEqual([]);
  await act(async () => onlineManager.setOnline(true));
  await waitFor(() => expect(includeBoxes()).toEqual(["true"]));
});

/**
 * Opens the page some seconds after its preload: the router does not load
 * again, so the page mounts on the earlier answer and reads the current one.
 */
const openWhileReading = async () => {
  const page = await openMatter();
  await act(async () => {
    await page.router.preloadRoute({
      to: "/workspaces/$workspaceId/invoices/new",
      params: { workspaceId: WORKSPACE_ID },
    });
  });
  ageBy(page.client, 5000);
  const reply = Promise.withResolvers<null>();
  holdRead = reply.promise;
  await page.openInvoice();
  await waitFor(() => expect(reads).toBe(2));
  expect(includeBoxes()).toEqual([]);
  return { ...page, reply };
};

test("work billed elsewhere after the preload is not offered", async () => {
  const { reply } = await openWhileReading();
  served = 0;
  await act(async () => reply.resolve(null));
  await screen.findByText(messages.billing.invoiceComposer.nothingToBill);
  expect(includeBoxes()).toEqual([]);
});

test("an answer in the same millisecond as the earlier one opens the page", async () => {
  const { client, reply } = await openWhileReading();
  const earlier =
    client.getQueryState(PREFILL.queryKey) ?? panic("Nothing was read before");
  await act(async () => {
    client.setQueryData(PREFILL.queryKey, prefillOf(2), {
      updatedAt: earlier.dataUpdatedAt,
    });
  });
  await waitFor(() => expect(includeBoxes()).toEqual(["true", "true"]));
  await act(async () => reply.resolve(null));
});

test("a page whose own read fails says so, and Retry leads on", async () => {
  const { reply } = await openWhileReading();
  readFails = true;
  await act(async () => reply.resolve(null));
  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  expect(includeBoxes()).toEqual([]);
  readFails = false;
  served = 2;
  await act(async () => {
    fireEvent.click(retry);
  });
  await waitFor(() => expect(includeBoxes()).toEqual(["true", "true"]));
});

test("a page whose read is cancelled offers a retry", async () => {
  const { client, reply } = await openWhileReading();
  await act(async () => {
    await client.cancelQueries({ queryKey: PREFILL.queryKey });
    reply.resolve(null);
  });
  await screen.findByText(messages.billing.clientComposer.loadFailed);
  expect(includeBoxes()).toEqual([]);
  served = 2;
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.retry }),
    );
  });
  await waitFor(() => expect(includeBoxes()).toEqual(["true", "true"]));
});

/** Presses one of the page's buttons and waits until its reads have landed. */
const press = async (
  client: InstanceType<typeof QueryClient>,
  name: string,
) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
  await waitFor(() => {
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  });
};

const openIssueStep = async () => {
  const { client, openInvoice } = await openMatter();
  await openInvoice();
  await waitFor(() => expect(includeBoxes()).toEqual(["true"]));
  await press(client, messages.billing.invoiceComposer.continueToDetails);
  await press(client, messages.billing.invoiceComposer.continueToIssue);
  return client;
};

test("after a lost reply the chosen work stays and is sent again as the same request", async () => {
  saveReplies.push("lost", "saved");
  const client = await openIssueStep();
  const notice = spyOn(stellaToast, "add").mockReturnValue("notice");
  await press(client, messages.billing.invoiceComposer.saveDraft);
  expect(saves).toHaveLength(1);
  expect(reads).toBe(2);
  // The invoice may exist by now, so nothing says it was not saved.
  expect(notice).toHaveBeenCalledTimes(1);
  expect(notice.mock.calls.at(0)?.at(0)).toMatchObject({
    title: messages.common.networkError,
  });
  await press(client, messages.billing.invoiceComposer.saveDraft);
  await screen.findByRole("heading", {
    name: messages.billing.invoiceComposer.draftSavedTitle,
  });
  const [first] = saves;
  expect(first?.key).toBeTruthy();
  expect(saves).toHaveLength(2);
  expect(new Set(saves.map((save) => JSON.stringify(save))).size).toBe(1);
});

test("a refused invoice shows the work that is left", async () => {
  saveReplies.push("refused");
  const client = await openIssueStep();
  await press(client, messages.billing.invoiceComposer.saveDraft);
  expect(saves).toHaveLength(1);
  await screen.findByText(messages.billing.invoiceComposer.nothingToBill);
});

const copy = messages.billing.invoiceComposer;
const existingInvoice = { workspaceId: WORKSPACE_ID, invoiceId: INVOICE_ID };

test("a second draft explains which work was invoiced, even when the last item disappears", async () => {
  saveReplies.push({ code: "time_entry_invoiced", existingInvoice });
  const client = await openIssueStep();
  const notice = spyOn(stellaToast, "add").mockReturnValue("notice");
  await press(client, copy.saveDraft);
  await screen.findByRole("link", { name: messages.billing.timeAndExpenses });
  expect(screen.queryByText(copy.nothingToBill)).toBeNull();
  expect(document.querySelector('[data-slot="empty-screen"]')).toBeNull();
  const reason = screen
    .getByRole("heading", { name: copy.timeEntryInvoiced })
    .closest('[role="status"]');
  expect(reason?.textContent).toContain(copy.notCreated);
  expect(document.activeElement).toBe(reason);
  expect(reason?.textContent).not.toContain(copy.selectionUpdated);
  const link = screen.getByRole("link", { name: copy.openInvoice });
  expect(link.getAttribute("href")).toBe(
    `/workspaces/${WORKSPACE_ID}/invoices/${INVOICE_ID}`,
  );
  expect(notice).not.toHaveBeenCalled();
  expect(saves).toHaveLength(1);
  await act(async () => {
    fireEvent.click(link);
  });
  await screen.findByText(EXISTING_INVOICE);
});

test.each([
  { label: "no destination", destination: {} },
  {
    label: "an invalid destination",
    destination: {
      existingInvoice: { ...existingInvoice, invoiceId: "invalid" },
    },
  },
])(
  "an invoiced expense with $label keeps its reason without a link",
  async ({ destination }) => {
    workKind = "expense";
    saveReplies.push({ code: "expense_invoiced", ...destination });
    const client = await openIssueStep();
    await press(client, copy.saveDraft);
    const next = await screen.findByRole("link", {
      name: messages.billing.timeAndExpenses,
    });
    expect(next.getAttribute("href")).toBe(
      `/workspaces/${WORKSPACE_ID}/timesheets`,
    );
    expect(screen.queryByText(copy.nothingToBill)).toBeNull();
    expect(
      screen
        .getByRole("heading", { name: copy.expenseInvoiced })
        .closest('[role="status"]'),
    ).toBe(document.activeElement);
    expect(screen.getByText(copy.notCreated)).toBeDefined();
    expect(screen.queryByRole("link", { name: copy.openInvoice })).toBeNull();
    expect(saves.at(0)?.body).toMatchObject({
      expenseIds: ["00000000-0000-4000-8000-000000000057"],
    });
  },
);

const expectOneAttempt = () => {
  expect(
    screen.queryByRole("button", { name: copy.continueToDetails }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: copy.saveDraft })).toBeNull();
  expect(saves).toHaveLength(1);
};

test("a delayed refresh keeps focus on the invoice link through the empty state", async () => {
  saveReplies.push({ code: "time_entry_invoiced", existingInvoice });
  const client = await openIssueStep();
  const reply = Promise.withResolvers<null>();
  holdRead = reply.promise;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: copy.saveDraft }));
  });
  const link = await screen.findByRole("link", { name: copy.openInvoice });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(includeBoxes()).toEqual(["true"]);
  await act(async () => link.focus());
  const next = screen.queryByRole("button", { name: copy.continueToDetails });
  await act(async () => reply.resolve(null));
  await screen.findByRole("link", { name: messages.billing.timeAndExpenses });
  expect(document.activeElement).toBe(link);
  expect(next).toBeNull();
  expectOneAttempt();
});

test("a failed refresh keeps the reason and does not claim the selection changed", async () => {
  saveReplies.push({ code: "time_entry_invoiced", refresh: "failed" });
  const client = await openIssueStep();
  await press(client, copy.saveDraft);
  await screen.findByRole("button", { name: messages.common.retry });
  expect(screen.getByText(copy.timeEntryInvoiced)).toBeDefined();
  expect(screen.queryByText(copy.selectionUpdated)).toBeNull();
  expectOneAttempt();
  readFails = false;
  await press(client, messages.common.retry);
  await screen.findByRole("link", { name: messages.billing.timeAndExpenses });
  expect(screen.queryByText(copy.selectionUpdated)).toBeNull();
  expect(screen.getByText(copy.notCreated)).toBeDefined();
  expect(saves).toHaveLength(1);
});

test("an unchanged selection does not announce a change", async () => {
  saveReplies.push({ code: "time_entry_invoiced", remaining: 1 });
  const client = await openIssueStep();
  await press(client, copy.saveDraft);
  await screen.findByText(copy.timeEntryInvoiced);
  expect(includeBoxes()).toEqual(["true"]);
  expect(screen.queryByText(copy.selectionUpdated)).toBeNull();
  await press(client, copy.continueToDetails);
  await screen.findByRole("button", { name: copy.continueToIssue });
});

test("an unrelated conflict keeps the ordinary refusal", async () => {
  saveReplies.push({ code: "invoice_changed", existingInvoice });
  const client = await openIssueStep();
  const notice = spyOn(stellaToast, "add").mockReturnValue("notice");
  await press(client, copy.saveDraft);
  await screen.findByText(copy.nothingToBill);
  expect(notice).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(copy.notCreated)).toBeNull();
  expect(screen.queryByRole("link", { name: copy.openInvoice })).toBeNull();
});

const noteName = copy.aiNote.title;
const editedNote = "We used AI to review these documents.";
const prepareWithNote = async (option: "edited" | "suggested") => {
  served = 2;
  saveReplies.push(
    { code: "time_entry_invoiced", existingInvoice, remaining: 1 },
    "saved",
  );
  const { client, openInvoice } = await openMatter();
  await openInvoice();
  const toggle = await screen.findByRole("switch", { name: noteName });
  await act(async () => {
    fireEvent.click(toggle);
  });
  if (option === "edited") {
    await press(client, messages.common.edit);
    await act(async () => {
      fireEvent.change(screen.getByRole("textbox", { name: noteName }), {
        target: { value: editedNote },
      });
    });
    await press(client, messages.common.save);
  }
  await press(client, copy.continueToDetails);
  await press(client, copy.continueToIssue);
  return client;
};

const sendWithNote = async (option: "edited" | "suggested") => {
  const client = await prepareWithNote(option);
  await press(client, copy.saveDraft);
  await screen.findByText(copy.selectionUpdated);
  expect(saves.at(0)?.body).toHaveProperty("notes");
  return client;
};

const saveRemaining = async (client: InstanceType<typeof QueryClient>) => {
  await press(client, copy.continueToDetails);
  await press(client, copy.continueToIssue);
  await press(client, copy.saveDraft);
  expect(saves).toHaveLength(2);
  return saves.at(1)?.body;
};

const twoMonths = [
  { month: "2026-09", purpose: "doc_review", uses: 2 },
  { month: "2026-10", purpose: "chat", uses: 1 },
] satisfies InvoiceActivity;

test.each([messages.common.save, messages.common.cancel])(
  "a changed month keeps the edited note for review before %s",
  async (action) => {
    activity = twoMonths;
    splitMonths = true;
    const client = await sendWithNote("edited");
    const field = await screen.findByRole("textbox", { name: noteName });
    expect(field).toHaveProperty("value", editedNote);
    expect(screen.getByText(copy.aiNote.reviewAgain)).toBeDefined();
    expect(document.activeElement).toBe(field);
    expect(
      screen.queryByRole("button", { name: copy.continueToDetails }),
    ).toBeNull();
    await press(client, action);
    expect(
      screen
        .getByRole("switch", { name: noteName })
        .getAttribute("aria-checked"),
    ).toBe(String(action === messages.common.save));
    const body = await saveRemaining(client);
    if (action === messages.common.save) {
      expect(body).toHaveProperty("notes", editedNote);
    } else {
      expect(body).not.toHaveProperty("notes");
    }
  },
);

test("an unchanged month keeps the note the person edited", async () => {
  activity = twoMonths;
  const client = await sendWithNote("edited");
  expect(screen.getByText(editedNote)).toBeDefined();
  expect(await saveRemaining(client)).toHaveProperty("notes", editedNote);
});

test("undoing the last checkbox after a conflict keeps the edited note on the remaining work", async () => {
  activity = twoMonths;
  const client = await sendWithNote("edited");
  expect(screen.getByText(editedNote)).toBeDefined();
  const toggleRemaining = async () => {
    await act(async () => {
      fireEvent.click(screen.getByRole("checkbox", { name: copy.include }));
    });
  };
  await toggleRemaining();
  expect(includeBoxes()).toEqual(["false"]);
  expect(screen.queryByRole("switch", { name: noteName })).toBeNull();
  await toggleRemaining();
  await screen.findByRole("switch", { name: noteName });
  expect(includeBoxes()).toEqual(["true"]);
  expect(screen.queryByText(copy.aiNote.reviewAgain)).toBeNull();
  expect(screen.getByText(editedNote)).toBeDefined();
  expect(saves).toHaveLength(1);
  expect(await saveRemaining(client)).toMatchObject({
    notes: editedNote,
    timeEntryIds: ["00000000-0000-4000-8000-000000000050"],
    expectedTotalAmount: 20_000,
  });
});

test("a suggested note for other months is replaced with the current suggestion for approval", async () => {
  activity = twoMonths;
  splitMonths = true;
  const client = await sendWithNote("suggested");
  const next = "We used AI to help with work on this matter.";
  expect(saves.at(0)?.body).toHaveProperty(
    "notes",
    "We used AI to help with document review on this matter.",
  );
  expect(await screen.findByRole("textbox", { name: noteName })).toHaveProperty(
    "value",
    next,
  );
  await press(client, messages.common.save);
  expect(await saveRemaining(client)).toHaveProperty("notes", next);
});

test("no activity in the remaining month leaves no hidden note or blocker", async () => {
  activity = [{ month: "2026-09", purpose: "doc_review", uses: 2 }];
  splitMonths = true;
  const client = await sendWithNote("edited");
  expect(screen.queryByRole("switch", { name: noteName })).toBeNull();
  expect(await saveRemaining(client)).not.toHaveProperty("notes");
});

test("a failed activity refresh on the details step offers a retry and keeps the accepted note", async () => {
  activity = twoMonths;
  const client = await sendWithNote("edited");
  await press(client, copy.continueToDetails);
  activityReadFails = true;
  const options = invoiceActivityOptions(
    ownerGrant(INVOICE_PREFILL_PERMISSION),
    { workspaceId: WORKSPACE_ID, userId: MEMBER.id, months: "2026-10" },
  );
  await act(async () => {
    await client.refetchQueries({ queryKey: options.queryKey, exact: true });
  });
  await screen.findByRole("button", { name: messages.common.retry });
  expect(
    screen.queryByRole("button", { name: copy.continueToIssue }),
  ).toBeNull();
  expect(saves).toHaveLength(1);
  activityReadFails = false;
  await press(client, messages.common.retry);
  await press(client, copy.continueToIssue);
  await press(client, copy.saveDraft);
  expect(saves.at(1)?.body).toHaveProperty("notes", editedNote);
});

test("a failed refresh with cached activity keeps a note in progress until retry", async () => {
  served = 1;
  activity = twoMonths;
  const { client, openInvoice } = await openMatter();
  await openInvoice();
  const toggle = await screen.findByRole("switch", { name: noteName });
  await act(async () => {
    fireEvent.click(toggle);
  });
  await press(client, messages.common.edit);
  await act(async () => {
    fireEvent.change(screen.getByRole("textbox", { name: noteName }), {
      target: { value: editedNote },
    });
  });
  activityReadFails = true;
  const options = invoiceActivityOptions(
    ownerGrant(INVOICE_PREFILL_PERMISSION),
    { workspaceId: WORKSPACE_ID, userId: MEMBER.id, months: "2026-10" },
  );
  await act(async () => {
    await client.refetchQueries({ queryKey: options.queryKey, exact: true });
  });
  await screen.findByRole("button", { name: messages.common.retry });
  expect(screen.queryByRole("textbox", { name: noteName })).toBeNull();
  activityReadFails = false;
  await press(client, messages.common.retry);
  expect(await screen.findByRole("textbox", { name: noteName })).toHaveProperty(
    "value",
    editedNote,
  );
  expect(saves).toHaveLength(0);
});

test("a delayed selection refresh offers note edits only after the remaining months are known", async () => {
  activity = twoMonths;
  splitMonths = true;
  const client = await prepareWithNote("edited");
  const reply = Promise.withResolvers<null>();
  holdRead = reply.promise;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: copy.saveDraft }));
  });
  await screen.findByRole("link", { name: copy.openInvoice });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  const pendingSwitch = screen.queryByRole("switch", { name: noteName });
  const pendingEdit = screen.queryByRole("button", {
    name: messages.common.edit,
  });
  await act(async () => reply.resolve(null));
  const field = await screen.findByRole("textbox", { name: noteName });
  expect(pendingSwitch).toBeNull();
  expect(pendingEdit).toBeNull();
  expect(field).toHaveProperty("value", editedNote);
  expectOneAttempt();
  await press(client, messages.common.save);
  expect(await saveRemaining(client)).toHaveProperty("notes", editedNote);
});

test("a pending activity read holds the edited note without moving focus from the invoice link", async () => {
  activity = twoMonths;
  splitMonths = true;
  const client = await prepareWithNote("edited");
  const reply = Promise.withResolvers<null>();
  holdActivity = reply.promise;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: copy.saveDraft }));
  });
  await screen.findByText(copy.selectionUpdated);
  const link = screen.getByRole("link", { name: copy.openInvoice });
  await act(async () => link.focus());
  const next = screen.queryByRole("button", { name: copy.continueToDetails });
  await act(async () => reply.resolve(null));
  const field = await screen.findByRole("textbox", { name: noteName });
  expect(next).toBeNull();
  expect(document.activeElement).toBe(link);
  expect(field).toHaveProperty("value", editedNote);
  expectOneAttempt();
  await press(client, messages.common.save);
  expect(await saveRemaining(client)).toHaveProperty("notes", editedNote);
});

test("the person can leave the note off if the activity read keeps failing", async () => {
  activity = twoMonths;
  splitMonths = true;
  activityReadFails = true;
  const client = await sendWithNote("edited");
  await screen.findByRole("button", { name: messages.common.retry });
  expectOneAttempt();
  const toggle = screen.getByRole("switch", { name: noteName });
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    fireEvent.click(toggle);
  });
  expect(await saveRemaining(client)).not.toHaveProperty("notes");
});

test("a failed note read only offers the edited words after a successful retry", async () => {
  activity = twoMonths;
  splitMonths = true;
  activityReadFails = true;
  const client = await sendWithNote("edited");
  expect(screen.queryByText(editedNote)).toBeNull();
  await screen.findByRole("button", { name: messages.common.retry });
  expectOneAttempt();
  activityReadFails = false;
  await press(client, messages.common.retry);
  expect(await screen.findByRole("textbox", { name: noteName })).toHaveProperty(
    "value",
    editedNote,
  );
  await press(client, messages.common.cancel);
  expect(await saveRemaining(client)).not.toHaveProperty("notes");
});

test.each(paymentCases)(
  "the refreshed selection keeps the date and edits on the remaining work (%s)",
  async (method) => {
    paymentCase = method;
    served = 2;
    saveReplies.push({ code: "time_entry_invoiced", remaining: 1 }, "saved");
    const { client, openInvoice } = await openMatter();
    await openInvoice();
    await waitFor(() => expect(includeBoxes()).toEqual(["true", "true"]));
    const hours =
      screen.getAllByRole("textbox", { name: copy.billedHours }).at(0) ??
      panic("Missing hours");
    await act(async () => {
      fireEvent.change(hours, { target: { value: "0.5" } });
      fireEvent.blur(hours);
    });
    await press(client, copy.continueToDetails);
    const field = screen.getByRole("textbox", {
      name: messages.billing.invoices.invoiceDate,
    });
    await act(async () => {
      fireEvent.change(field, { target: { value: "2026-10-29" } });
    });
    await act(async () => {
      fireEvent.blur(field);
    });
    await press(client, copy.continueToIssue);
    const selected = method === "paused" ? "cash" : method;
    const methods = messages.billing.invoices.payments.methods;
    if (selected !== "ordinary") {
      await press(client, methods[selected]);
    }
    await press(client, copy.saveDraft);
    await screen.findByText(copy.selectionUpdated);
    expect(includeBoxes()).toEqual(["true"]);
    expect(
      screen.getByRole("textbox", { name: copy.billedHours }),
    ).toHaveProperty("value", "0.5");
    await press(client, copy.continueToDetails);
    await press(client, copy.continueToIssue);
    const path = `/invoices/${WORKSPACE_ID}`;
    if (selected !== "ordinary") {
      expect(saves.at(0)?.body).toMatchObject({
        paymentInstruction: { method: selected, xml: "unavailable" },
      });
      expect(
        saves.at(0)?.pathname.endsWith(`${path}/payment-instructions`),
      ).toBe(true);
      expect(
        screen
          .getByRole("button", { name: methods[selected] })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      expect(
        screen.queryByRole("button", { name: copy.issueInvoice }),
      ).toBeNull();
      if (method === "paused") {
        await press(client, copy.saveDraft);
        expect(saves).toHaveLength(1);
        await press(client, copy.defaultInstruction);
        expect(
          screen.getByRole("button", { name: copy.issueInvoice }),
        ).toBeDefined();
      }
    }
    await press(client, copy.saveDraft);
    expect(saves).toHaveLength(2);
    expect(saves.at(0)?.body).toMatchObject({ expectedTotalAmount: 30_000 });
    expect(saves.at(0)?.key).toBeTruthy();
    expect(saves.at(1)?.key).toBeTruthy();
    expect(saves.at(1)?.key).not.toBe(saves.at(0)?.key);
    if (method !== "ordinary" && method !== "paused") {
      expect(
        saves.at(1)?.pathname.endsWith(`${path}/payment-instructions`),
      ).toBe(true);
      expect(saves.at(1)?.body).toMatchObject({
        currency: "CZK",
        paymentInstruction: { method, xml: "unavailable" },
      });
    } else {
      expect(saves.at(1)?.pathname.endsWith(path)).toBe(true);
      expect(saves.at(1)?.body).not.toHaveProperty("paymentInstruction");
    }
    expect(saves.at(1)?.body).toMatchObject({
      invoiceDate: "2026-10-29",
      timeEntryIds: ["00000000-0000-4000-8000-000000000050"],
      entryAdjustments: [{ billedMinutes: 30 }],
      expectedTotalAmount: 10_000,
    });
    expect(screen.queryByText(copy.notCreated)).toBeNull();
  },
);
