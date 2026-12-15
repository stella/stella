import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import type { WebApiRoutes } from "@/lib/api-contract";
import { toSafeId } from "@/lib/safe-id";

// Wide enough that the toolbar shows its labels.
GlobalRegistrator.register({
  url: "http://localhost:3000/contacts",
  width: 1280,
});
// A hung test fails instead of holding the run. Assertions compare strings
// and booleans, never DOM nodes: a failing match on a node makes the runner
// print the whole document graph.

const previousFetch = globalThis.fetch;
const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { roleOptions } = await import("@/lib/auth-queries");
const { ContactsPage } = await import("./-contacts.page");

type ContactsListPage = WebApiRoutes["contacts"]["get"]["response"][200];
type ContactItem = ContactsListPage["items"][number];

const user = {
  activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
  id: "00000000-0000-7000-8000-00000000fffe",
  email: "reader@example.test",
  image: null,
  name: "Reader",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const contact = (
  id: string,
  type: ContactItem["type"],
  displayName: string,
): ContactItem => ({
  clientMatterCount: 0,
  color: null,
  createdAt: "2026-10-01T09:00:00.000Z",
  displayName,
  emails: null,
  firstName: null,
  id: toSafeId<"contact">(id),
  lastName: null,
  organizationName: type === "organization" ? displayName : null,
  phones: null,
  tags: null,
  type,
});

const KROUPA = contact(
  "00000000-0000-7000-8000-0000000000a1",
  "organization",
  "Kroupa a Hejl",
);
const DVORAK = contact(
  "00000000-0000-7000-8000-0000000000a2",
  "person",
  "Tomas Dvorak",
);
const BOTH = [KROUPA, DVORAK];

const listRequests: URL[] = [];
const exportsRequested: unknown[] = [];
const connectorRequests: URL[] = [];
const unexpected: string[] = [];
const clients: InstanceType<typeof QueryClient>[] = [];

/** Serves the contacts list (search on the display name) and the catalog. */
const serve = (contacts: readonly ContactItem[]) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith("/contacts") && request.method === "GET") {
        listRequests.push(url);
        const term = url.searchParams.get("q")?.toLowerCase() ?? "";
        const type = url.searchParams.get("type");
        const items = contacts
          .filter((item) => item.displayName.toLowerCase().includes(term))
          .filter((item) => type === null || item.type === type);
        return Response.json({ items, nextCursor: null });
      }
      if (
        url.pathname.endsWith("/contacts/selection/export") &&
        request.method === "POST"
      ) {
        exportsRequested.push(await request.json());
        return Response.json({ csv: "displayName\nSample" });
      }
      // The new-contact dialog reads the connector catalog for its registry
      // lookup.
      if (url.pathname.endsWith("/mcp/connectors")) {
        connectorRequests.push(url);
        return Response.json({
          canManageCustomConnectors: false,
          connectors: [],
          nativeTools: [],
        });
      }
      if (url.pathname.endsWith("/search/hits") && request.method === "POST") {
        return Response.json({ hits: [], nextCursor: null });
      }
      unexpected.push(`${request.method} ${url.pathname}`);
      return Response.json(
        { message: `Unexpected contacts test request: ${url.pathname}` },
        { status: 500 },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
};

const withFakeTimers = async (run: () => Promise<void>) => {
  jest.useFakeTimers();
  try {
    await run();
  } finally {
    restoreRealTimers();
  }
};

afterEach(() => {
  restoreRealTimers();
  testing.cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = previousFetch;
  listRequests.length = 0;
  exportsRequested.length = 0;
  connectorRequests.length = 0;
  unexpected.length = 0;
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const createClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  // The owner may create contacts, so the empty list offers its first-use
  // screen rather than one line.
  client.setQueryData(roleOptions.queryKey, "owner");
  return client;
};

/** The page as its route mounts it, under the member layout. */
const openContacts = async () => {
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const routes = [
    router.createRoute({
      getParentRoute: () => protectedRoute,
      path: "/contacts",
      component: ContactsPage,
    }),
    router.createRoute({
      getParentRoute: () => protectedRoute,
      path: "/contacts/import",
      component: () => null,
    }),
    router.createRoute({
      getParentRoute: () => protectedRoute,
      path: "/contacts/$contactId",
      component: () => null,
    }),
  ];
  const appRouter = router.createRouter({
    routeTree: root.addChildren([protectedRoute.addChildren(routes)]),
    history: router.createMemoryHistory({ initialEntries: ["/contacts"] }),
    isServer: false,
  });
  await appRouter.load();
  return testing.render(
    <AnalyticsContext value={noopAnalytics}>
      <QueryClientProvider client={createClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={user}>
              <router.RouterProvider router={appRouter} />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </AnalyticsContext>,
  );
};

type Ui = Awaited<ReturnType<typeof openContacts>>;

/** The names the table lists, in its order. */
const contactNames = (ui: Ui) =>
  ui
    .queryAllByRole("link")
    .filter((link) =>
      /^\/contacts\/[0-9a-f-]{36}$/u.test(link.getAttribute("href") ?? ""),
    )
    .map((link) => link.textContent);

const searchBox = (ui: Ui) =>
  ui.getByRole("searchbox", { name: messages.contacts.search });

/** A text field's value; an element that is not one reads as null. */
const inputValue = (element: Element) =>
  element instanceof HTMLInputElement ? element.value : null;

const type = async (ui: Ui, value: string) => {
  await testing.act(async () => {
    testing.fireEvent.change(searchBox(ui), { target: { value } });
  });
};

/** Types `value` and lets the search's 300 ms debounce run out. */
const typeAndSettle = async (ui: Ui, value: string) => {
  await withFakeTimers(async () => {
    await type(ui, value);
    await testing.act(async () => {
      jest.advanceTimersByTime(1000);
      await Promise.resolve();
    });
  });
};

/** The miss line up to its query: "No results found for". */
const MISS_PREFIX = messages.search.noResults.split("{query}")[0] ?? "";

const missLine = (query: string) =>
  messages.search.noResults.replace("{query}", () => query);

/** Which empty state shows (`no-matches`, `filtered`), or null for none. */
const emptyStateKind = (ui: Ui) =>
  ui.container.querySelector<HTMLElement>("[data-collection-empty]")?.dataset[
    "collectionEmpty"
  ] ?? null;

const hasText = (ui: Ui, text: string) => ui.queryByText(text) !== null;

const sentQueries = () => listRequests.map((url) => url.searchParams.get("q"));

describe("contacts page empty states", () => {
  test("loads connector availability only while the create dialog is open", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() => expect(contactNames(ui).length).toBe(2));
    expect(connectorRequests.length).toBe(0);

    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.contacts.newContact }),
      );
    });
    await testing.waitFor(() => expect(connectorRequests.length).toBe(1));
    expect(unexpected).toEqual([]);
  });

  test("a search that matches nothing names the query, not the first-use screen", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(contactNames(ui)).toEqual([
        KROUPA.displayName,
        DVORAK.displayName,
      ]),
    );

    await typeAndSettle(ui, "  arbitration  ");

    await testing.waitFor(() =>
      expect(hasText(ui, missLine("arbitration"))).toBe(true),
    );
    expect(emptyStateKind(ui)).toBe("no-matches");
    expect(hasText(ui, messages.contacts.emptyTitle)).toBe(false);
    expect(contactNames(ui)).toEqual([]);
    // The request carries the query as it ran: trimmed.
    expect(sentQueries()).toEqual([null, "arbitration"]);
    expect(unexpected).toEqual([]);
  });

  test("the empty state's clear search brings the contacts back and empties the field", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(contactNames(ui)).toEqual([
        KROUPA.displayName,
        DVORAK.displayName,
      ]),
    );
    await typeAndSettle(ui, "arbitration");
    await testing.waitFor(() =>
      expect(hasText(ui, missLine("arbitration"))).toBe(true),
    );

    // The search field's own clear shares the label; take the empty state's.
    const emptyState = ui.container.querySelector("[data-collection-empty]");
    expect(emptyState === null).toBe(false);
    const clear = testing
      .within(emptyState instanceof HTMLElement ? emptyState : ui.container)
      .getByRole("button", { name: messages.common.clearSearch });
    await testing.act(async () => {
      testing.fireEvent.click(clear);
    });

    await testing.waitFor(() =>
      expect(contactNames(ui)).toEqual([
        KROUPA.displayName,
        DVORAK.displayName,
      ]),
    );
    expect(inputValue(searchBox(ui))).toBe("");
    // Focus is back in the field for the next query.
    expect(document.activeElement === searchBox(ui)).toBe(true);
    expect(emptyStateKind(ui)).toBeNull();
    expect(hasText(ui, missLine("arbitration"))).toBe(false);
    expect(unexpected).toEqual([]);
  });

  test("CSV actions export only the selection and leave it checked", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await ui.findAllByRole("checkbox");
    const downloads: string[] = [];
    const capture = (event: MouseEvent) => {
      if (event.target instanceof HTMLAnchorElement && event.target.download) {
        event.preventDefault();
        downloads.push(event.target.download);
      }
    };
    document.addEventListener("click", capture);
    try {
      for (const [index, item] of BOTH.entries()) {
        const box = ui.getByRole("checkbox", {
          name: messages.contacts.selectContact.replace(
            "{name}",
            () => item.displayName,
          ),
        });
        await testing.act(async () => {
          testing.fireEvent.click(box);
        });
        const buttons = ui.getAllByRole("button", {
          name: messages.workspaces.views.exportCsv,
        });
        expect(buttons).toHaveLength(2);
        await testing.act(async () => {
          const button = buttons.at(index);
          if (!button) {
            return;
          }
          testing.fireEvent.click(button);
        });
        await testing.waitFor(() => expect(downloads).toHaveLength(index + 1));
        expect(ui.queryAllByRole("checkbox", { checked: true })).toHaveLength(
          index + 1,
        );
      }
    } finally {
      document.removeEventListener("click", capture);
    }
    expect(downloads).toEqual([
      "contacts-selected.csv",
      "contacts-selected.csv",
    ]);
    expect(exportsRequested).toEqual([
      { contactIds: [KROUPA.id] },
      { contactIds: [KROUPA.id, DVORAK.id] },
    ]);
    expect(unexpected).toEqual([]);
  });

  test("selection offers Open only for a single contact and clears as a group", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(ui.queryAllByRole("checkbox").length).toBe(BOTH.length),
    );
    const selection = () =>
      ui.container.querySelector('[data-slot="floating-selection-bar"]');
    expect(selection() === null).toBe(true);
    for (const [index, item] of BOTH.entries()) {
      const box = ui.getByRole("checkbox", {
        name: messages.contacts.selectContact.replace(
          "{name}",
          () => item.displayName,
        ),
      });
      await testing.act(async () => {
        testing.fireEvent.click(box);
      });
      expect(selection()?.querySelector("a")?.getAttribute("href")).toBe(
        index === 0 ? `/contacts/${KROUPA.id}` : undefined,
      );
    }
    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.common.clearSelection }),
      );
    });
    expect(selection() === null).toBe(true);
    expect(ui.queryAllByRole("checkbox", { checked: true })).toHaveLength(0);
  });

  test("a blank search sends no query and keeps the contacts listed", async () => {
    serve(BOTH);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(contactNames(ui)).toEqual([
        KROUPA.displayName,
        DVORAK.displayName,
      ]),
    );

    await typeAndSettle(ui, "   ");

    expect(inputValue(searchBox(ui))).toBe("   ");
    expect(contactNames(ui)).toEqual([KROUPA.displayName, DVORAK.displayName]);
    expect(sentQueries()).toEqual([null]);
    expect(emptyStateKind(ui)).toBeNull();
    expect(hasText(ui, messages.contacts.emptyTitle)).toBe(false);
    expect(unexpected).toEqual([]);
  });

  test("a blank search over no contacts shows the first-use screen, not a miss", async () => {
    serve([]);
    const ui = await openContacts();
    await testing.waitFor(() =>
      expect(hasText(ui, messages.contacts.emptyTitle)).toBe(true),
    );

    await typeAndSettle(ui, "   ");

    expect(hasText(ui, messages.contacts.emptyTitle)).toBe(true);
    expect(emptyStateKind(ui)).toBeNull();
    expect(ui.container.textContent.includes(MISS_PREFIX)).toBe(false);
    expect(sentQueries().every((query) => query === null)).toBe(true);
    expect(sentQueries().length > 0).toBe(true);
    expect(unexpected).toEqual([]);
  });
});
