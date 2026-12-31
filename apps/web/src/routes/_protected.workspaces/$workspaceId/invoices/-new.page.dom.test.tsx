import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { cents } from "@stll/money";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { RouteErrorLifecycleController } from "@/lib/analytics/route-error-lifecycle";
import type { InvoicePrefill } from "@/lib/workspaces/queries/invoices";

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
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { INVOICE_PREFILL_PERMISSION } =
  await import("@/lib/organization/permissions/permission-grant");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { toSafeId } = await import("@/lib/safe-id");
const { invoicePrefillOptions } =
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

/** A matter with this many unbilled hours, one entry each. */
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
    timeEntries: Array.from({ length: entryCount }, (_, index) => ({
      id: toSafeId<"timeEntry">(`00000000-0000-4000-8000-00000000005${index}`),
      userId: null,
      dateWorked: "2026-10-28",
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
    })),
    expenses: [],
  }) satisfies InvoicePrefill;

let served = 1;
let reads = 0;
let readFails = false;
/** Holds the reply to a read until the test lets it go. */
let holdRead: Promise<null> | undefined;
/** How the next saves are answered, in order; each bills all the work. */
const saveReplies: ("lost" | "refused" | "saved")[] = [];
const saves: { key: string | null; body: unknown }[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname.endsWith(`/invoices/${WORKSPACE_ID}/ai-activity`)) {
      return Response.json([]);
    }
    if (pathname.endsWith(`/invoices/${WORKSPACE_ID}/prefill`)) {
      reads += 1;
      await holdRead;
      return readFails
        ? Response.json({ message: "Unavailable" }, { status: 500 })
        : Response.json(prefillOf(served));
    }
    if (
      request.method === "PUT" &&
      pathname.endsWith(`/invoices/${WORKSPACE_ID}`)
    ) {
      saves.push({
        key: request.headers.get("Idempotency-Key"),
        body: await request.json(),
      });
      served = 0;
      const reply = saveReplies.shift();
      switch (reply) {
        case "lost":
          throw new TypeError("Failed to fetch");
        case "refused":
          return Response.json({ message: "Already billed" }, { status: 400 });
        case "saved":
          return Response.json({ id: INVOICE_ID, totalAmount: 20_000 });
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
        totalAmount: 20_000,
        currency: "EUR",
        dueDate: null,
      });
    }
    if (
      pathname.includes("/time-entries/") ||
      pathname.includes("/expenses/")
    ) {
      return Response.json({ items: [], nextCursor: null });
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

const openMatter = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(rootKeys.role, "owner");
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
  const router = createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([home, newInvoice]),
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
