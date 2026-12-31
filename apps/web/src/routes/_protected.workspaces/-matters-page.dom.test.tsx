import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import { toSafeId } from "@/lib/safe-id";
import type { WorkspacesData } from "@/lib/workspaces/queries";
import type { Workspace } from "@/lib/workspaces/types";
import type { OrganizationSettings } from "@/queries/organization-settings";

// Wide enough that the toolbar shows its labels.
GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces",
  width: 1280,
});
// A hung test fails instead of holding the run. Assertions compare strings
// and booleans, never DOM nodes: a failing match on a node makes the runner
// print the whole document graph.

const previousFetch = globalThis.fetch;
const testing = await import("@testing-library/react");
const { notifyManager, onlineManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const {
  default: { center, matterImport },
} = await import("@/features/matter-import/i18n/langs/en.json");
const { MIGRATION_PATH } =
  await import("@/features/matter-import/worker-contract");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { roleOptions } = await import("@/lib/auth-queries");
const { dropEndedMatterAnswers } =
  await import("@/lib/workspaces/delete-matter-queries");
const { workspacesKeys } = await import("@/lib/workspaces/queries");
const { useConfigStore } = await import("@/stores/config-store");
const { Route: MattersRoute } = await import("./index");
const { MattersPage } = await import("./-matters.page");

const initialMatters = useConfigStore.getState().matters;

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

const matter = (id: string, name: string, reference: string): Workspace => ({
  client: null,
  clientId: null,
  color: null,
  createdAt: "2026-09-01T09:00:00.000Z",
  entityCount: 0,
  id: toSafeId<"workspace">(id),
  lastActivityAt: "2026-10-01T09:00:00.000Z",
  leadUserId: null,
  members: [],
  name,
  nextDeadline: null,
  openTaskCount: 0,
  reference,
  status: "active",
  visibility: MATTER_VISIBILITY.allMembers,
});

const LEASE = matter(
  "00000000-0000-7000-8000-0000000000a1",
  "Lease renewal Vinohrady",
  "M-2026-001",
);
const DISPUTE = matter(
  "00000000-0000-7000-8000-0000000000a2",
  "Kroupa a Hejl shareholder dispute",
  "M-2026-002",
);
const BOTH = [LEASE, DISPUTE];

const listRequests: URL[] = [];
const unexpected: string[] = [];
const clients: InstanceType<typeof QueryClient>[] = [];

/** Serves the organization's matters; the page searches them itself. */
const serve = (workspaces: readonly Workspace[]) => {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith("/workspaces") && request.method === "GET") {
        listRequests.push(url);
        const body: WorkspacesData = {
          creationCapacity: { canCreate: true, limit: 1000 },
          workspaces: [...workspaces],
        };
        return Response.json(body);
      }
      // Each card asks whether the organization numbers its matters and
      // which day it is there; the page reads nothing else of the settings.
      if (url.pathname.endsWith("/organization-settings")) {
        return Response.json({
          matterNumberingEnabled: false,
          timeZone: parseTimeZoneId("UTC") ?? panic("UTC fixture must exist"),
        } satisfies Pick<
          OrganizationSettings,
          "matterNumberingEnabled" | "timeZone"
        >);
      }
      if (url.pathname.endsWith("/search/hits") && request.method === "POST") {
        return Response.json({ hits: [], nextCursor: null });
      }
      unexpected.push(`${request.method} ${url.pathname}`);
      return Response.json(
        { message: `Unexpected matters test request: ${url.pathname}` },
        { status: 500 },
      );
    },
    { preconnect: previousFetch.preconnect },
  );
};

afterEach(() => {
  testing.cleanup();
  onlineManager.setOnline(true);
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = previousFetch;
  listRequests.length = 0;
  unexpected.length = 0;
  useConfigStore.setState({ matters: initialMatters });
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const createClient = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  clients.push(client);
  // The owner may create matters, so the empty list offers its first-use
  // screen.
  client.setQueryData(roleOptions.queryKey, "owner");
  return client;
};

/** The page as its route mounts it: the index route under /workspaces. */
const openMatters = async (layout: "grid" | "default" = "grid") => {
  // The card tests use the flat grid. The list test takes the actual default.
  useConfigStore.setState({
    matters:
      layout === "default"
        ? initialMatters
        : { ...initialMatters, groupBy: "none", viewMode: "grid" },
  });
  const root = router.createRootRoute({ component: router.Outlet });
  const protectedRoute = router.createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user }),
    component: router.Outlet,
  });
  const workspacesRoute = router.createRoute({
    getParentRoute: () => protectedRoute,
    path: "/workspaces",
    component: router.Outlet,
  });
  const mattersRoute = router.createRoute({
    getParentRoute: () => workspacesRoute,
    path: "/",
    validateSearch: MattersRoute.options.validateSearch,
    component: MattersPage,
  });
  const routes = [
    router.createRoute({
      getParentRoute: () => workspacesRoute,
      path: "/$workspaceId",
      component: () => null,
    }),
    router.createRoute({
      getParentRoute: () => protectedRoute,
      path: "/contacts/$contactId",
      component: () => null,
    }),
  ];
  const appRouter = router.createRouter({
    routeTree: root.addChildren([
      protectedRoute.addChildren([
        workspacesRoute.addChildren([mattersRoute, ...routes.slice(0, 1)]),
        ...routes.slice(1),
      ]),
    ]),
    history: router.createMemoryHistory({ initialEntries: ["/workspaces"] }),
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

type Ui = Awaited<ReturnType<typeof openMatters>>;

const shows = (ui: Ui, text: string) => ui.queryAllByText(text).length > 0;

/** Which of the given matters the page lists. */
const listed = (ui: Ui, matters: readonly Workspace[] = BOTH) =>
  matters.filter(({ name }) => shows(ui, name)).map(({ name }) => name);

const searchBox = (ui: Ui) =>
  ui.getByRole("searchbox", { name: messages.common.search });

/** A text field's value; an element that is not one reads as null. */
const inputValue = (element: Element) =>
  element instanceof HTMLInputElement ? element.value : null;

const type = async (ui: Ui, value: string) => {
  await testing.act(async () => {
    testing.fireEvent.change(searchBox(ui), { target: { value } });
  });
};

const missLine = (query: string) =>
  messages.search.noResults.replace("{query}", () => query);

/** The miss line up to its query: "No results found for". */
const MISS_PREFIX = messages.search.noResults.split("{query}")[0] ?? "";

/** Which empty state shows (`no-matches`, `filtered`), or null for none. */
const emptyStateKind = (ui: Ui) =>
  ui.container.querySelector<HTMLElement>("[data-collection-empty]")?.dataset[
    "collectionEmpty"
  ] ?? null;

test("the default list shows active count, latest activity first and a menu on each row", async () => {
  serve([LEASE, { ...DISPUTE, lastActivityAt: "2026-10-02T09:00:00.000Z" }]);
  const ui = await openMatters("default");
  const table = await ui.findByRole("table");
  await testing.waitFor(() =>
    expect(listed(ui)).toEqual([LEASE.name, DISPUTE.name]),
  );
  expect(
    ui.getByRole("button", { name: `${messages.common.active} 2` }),
  ).toBeDefined();
  expect(
    ui.getByRole("button", { name: messages.workspaces.noGrouping }),
  ).toBeDefined();
  expect(table.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(table.querySelector("tbody tr")?.textContent).toContain(DISPUTE.name);
  expect(table.textContent).not.toContain(LEASE.reference);
  for (const entry of BOTH) {
    const link = testing.within(table).getByRole("link", { name: entry.name });
    expect(link.getAttribute("href")).toBe(`/workspaces/${entry.id}`);
  }
  expect(
    testing
      .within(table)
      .getAllByRole("button", { name: messages.common.actions }),
  ).toHaveLength(2);
  expect(table.querySelectorAll("tbody td:nth-child(3)")[0]?.textContent).toBe(
    "0",
  );
  expect(shows(ui, messages.workspaces.parties.personalLabel)).toBe(true);
  await testing.act(async () => {
    useConfigStore.getState().toggleMattersColumn("client");
  });
  expect(shows(ui, messages.workspaces.parties.personalLabel)).toBe(false);
  expect(unexpected).toEqual([]);
});

test("grouped rows name the unit because the group has no visible column labels", async () => {
  serve([{ ...LEASE, entityCount: 12 }]);
  const ui = await openMatters("default");
  await testing.waitFor(() => expect(shows(ui, LEASE.name)).toBe(true));
  await testing.act(async () => {
    useConfigStore.getState().updateMatters({ groupBy: "client" });
  });
  const table = ui.getByRole("table");
  expect(table.querySelector("tbody td:nth-child(2)")?.textContent).toBe(
    "12 items",
  );
  expect(table.querySelector("tbody td:first-child")?.textContent).toContain(
    "12 items",
  );
});

describe("matters page empty states", () => {
  test("a search that matches nothing names the query, not the first-use screen", async () => {
    serve(BOTH);
    const ui = await openMatters();
    await testing.waitFor(() =>
      expect(listed(ui)).toEqual([LEASE.name, DISPUTE.name]),
    );

    await type(ui, "  arbitration  ");

    expect(shows(ui, missLine("arbitration"))).toBe(true);
    expect(emptyStateKind(ui)).toBe("no-matches");
    expect(shows(ui, messages.workspaces.emptyMatters.title)).toBe(false);
    expect(listed(ui)).toEqual([]);
    // The page searches the active list it holds (no read per keystroke),
    // and only reads the other status once the active list misses.
    expect(
      listRequests.filter(
        (url) => url.searchParams.get("status") !== "archived",
      ).length,
    ).toBe(1);
    expect(unexpected).toEqual([]);
  });

  test("the empty state's clear search brings the matters back and refocuses the field", async () => {
    serve(BOTH);
    const ui = await openMatters();
    await testing.waitFor(() =>
      expect(listed(ui)).toEqual([LEASE.name, DISPUTE.name]),
    );
    await type(ui, "arbitration");
    expect(shows(ui, missLine("arbitration"))).toBe(true);
    await testing.act(async () => {
      searchBox(ui).blur();
    });
    expect(document.activeElement === searchBox(ui)).toBe(false);

    // The search field's own clear shares the label; take the empty state's.
    const emptyState = ui.container.querySelector("[data-collection-empty]");
    expect(emptyState === null).toBe(false);
    const clear = testing
      .within(emptyState instanceof HTMLElement ? emptyState : ui.container)
      .getByRole("button", { name: messages.common.clearSearch });
    await testing.act(async () => {
      testing.fireEvent.click(clear);
    });

    expect(listed(ui)).toEqual([LEASE.name, DISPUTE.name]);
    expect(inputValue(searchBox(ui))).toBe("");
    expect(document.activeElement === searchBox(ui)).toBe(true);
    expect(emptyStateKind(ui)).toBeNull();
    expect(shows(ui, missLine("arbitration"))).toBe(false);
    expect(unexpected).toEqual([]);
  });

  test("an import previews the mapped reference before creating a first matter", async () => {
    serve([]);
    const base = globalThis.fetch;
    const writes: unknown[] = [];
    let workerProbes = 0;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        if (path.endsWith("/contacts")) {
          return Response.json({ items: [], nextCursor: null });
        }
        // This deployment runs no import worker.
        if (path === MIGRATION_PATH && request.method === "HEAD") {
          workerProbes += 1;
          return new Response(null, { status: 404 });
        }
        if (path.endsWith("/workspaces") && request.method === "PUT") {
          writes.push(await request.json());
          return Response.json({ id: LEASE.id });
        }
        return await base(input, init);
      },
      { preconnect: base.preconnect },
    );
    const ui = await openMatters();
    testing.fireEvent.click(
      await ui.findByRole("button", { name: matterImport.trigger }),
    );
    testing.fireEvent.click(
      await ui.findByRole("button", { name: matterImport.choose }),
    );
    await testing.waitFor(() => expect(workerProbes).toBe(1));
    expect(ui.queryAllByRole("button", { name: center.title }).length).toBe(0);
    const input =
      document.querySelector('input[type="file"]') ?? panic("Expected picker");
    testing.fireEvent.change(input, {
      target: {
        files: [new File(["Case name,Reference\nRenewal,0012"], "cases.csv")],
      },
    });
    await ui.findByText("0012");
    expect(writes).toEqual([]);
    testing.fireEvent.click(
      await ui.findByRole("button", { name: "Import 1" }),
    );
    await ui.findByText(matterImport.created);
    expect(writes).toEqual([{ name: "Renewal", reference: "0012" }]);
    expect(unexpected).toEqual([]);
  });

  test("a blank search keeps the matters listed", async () => {
    serve(BOTH);
    const ui = await openMatters();
    await testing.waitFor(() =>
      expect(listed(ui)).toEqual([LEASE.name, DISPUTE.name]),
    );

    await type(ui, "   ");

    expect(inputValue(searchBox(ui))).toBe("   ");
    expect(listed(ui)).toEqual([LEASE.name, DISPUTE.name]);
    expect(emptyStateKind(ui)).toBeNull();
    expect(shows(ui, messages.workspaces.emptyMatters.title)).toBe(false);
    expect(unexpected).toEqual([]);
  });

  test("before the first matter there is nothing to search, sort or create twice", async () => {
    serve([]);
    const ui = await openMatters();
    await testing.waitFor(() =>
      expect(shows(ui, messages.workspaces.emptyMatters.title)).toBe(true),
    );

    await testing.waitFor(() =>
      expect(ui.queryAllByRole("searchbox").length).toBe(0),
    );
    expect(
      ui.queryAllByRole("button", { name: messages.common.newMatter }).length,
    ).toBe(0);
    expect(shows(ui, messages.workspaces.emptyMatters.description)).toBe(false);
    expect(
      ui.container.querySelector('[data-slot="empty-screen"] [role="group"]'),
    ).not.toBeNull();
    expect(emptyStateKind(ui)).toBeNull();
    expect(unexpected).toEqual([]);
  });

  test("reading the empty list again leaves the first action in place, focus included", async () => {
    serve([]);
    const ui = await openMatters();
    const firstAction = await ui.findByRole("button", {
      name: messages.workspaces.emptyMatters.title,
    });
    await testing.waitFor(() =>
      expect(ui.queryAllByRole("searchbox").length).toBe(0),
    );
    firstAction.focus();

    const client = clients.at(0) ?? panic("The page has a query client");
    const answer = Promise.withResolvers<undefined>();
    const served = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        await answer.promise;
        return await served(input, init);
      },
      { preconnect: previousFetch.preconnect },
    );
    const inPlace = () =>
      firstAction.isConnected && document.activeElement === firstAction;
    let read: Promise<void> | undefined;
    await testing.act(async () => {
      read = client.invalidateQueries({
        queryKey: workspacesKeys.list(user.activeOrganizationId),
      });
      // Behind the read's own notice to the page in the same queue.
      const told = Promise.withResolvers<undefined>();
      notifyManager.schedule(() => told.resolve(undefined));
      await told.promise;
    });
    expect(client.isFetching()).toBeGreaterThan(0);
    expect(inPlace()).toBe(true);

    await testing.act(async () => {
      answer.resolve(undefined);
      await read;
    });
    expect(inPlace()).toBe(true);
    expect(unexpected).toEqual([]);
  });

  test("with only archived matters the toolbar stays, as the way to them", async () => {
    serve([{ ...LEASE, status: "archived" }]);
    const ui = await openMatters();
    await testing.waitFor(() =>
      expect(shows(ui, messages.workspaces.emptyMatters.title)).toBe(true),
    );
    await testing.waitFor(() =>
      expect(
        listRequests.some(
          (url) => url.searchParams.get("status") === "archived",
        ),
      ).toBe(true),
    );
    await testing.act(async () => {
      await Promise.resolve();
    });

    expect(inputValue(searchBox(ui))).toBe("");
    // A blank search is no search: still the first-use screen, not a miss.
    await type(ui, "   ");
    expect(shows(ui, messages.workspaces.emptyMatters.title)).toBe(true);
    expect(emptyStateKind(ui)).toBeNull();
    expect(ui.container.textContent.includes(MISS_PREFIX)).toBe(false);
    expect(unexpected).toEqual([]);
  });
});

describe("a listed matter that ends", () => {
  test.each([
    { list: "at rest", reading: false, online: true },
    { list: "being read", reading: true, online: true },
    { list: "waiting for a connection", reading: true, online: false },
  ])(
    "leaves the page in view for a closing dialog to return to, the list $list",
    async ({ online, reading }) => {
      serve(BOTH);
      const ui = await openMatters();
      const opener = await ui.findByRole("button", {
        name: messages.common.newMatter,
      });
      opener.focus();
      const client = clients.at(0) ?? panic("The page has a query client");
      // React shows the list before the page subscribes to it; until then the
      // cache takes it for one nobody looks at.
      const held = client
        .getQueryCache()
        .find({ queryKey: workspacesKeys.list(user.activeOrganizationId) });
      await testing.waitFor(() =>
        expect(held?.getObserversCount()).toBeGreaterThan(0),
      );

      const answer = Promise.withResolvers<undefined>();
      serve([LEASE]);
      const served = globalThis.fetch;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          await answer.promise;
          return await served(input, init);
        },
        { preconnect: previousFetch.preconnect },
      );
      // React hides a suspended page with an inline style; a browser then
      // refuses to focus anything in it.
      const inView = () => {
        for (
          let element: HTMLElement | null = opener;
          element !== null;
          element = element.parentElement
        ) {
          if (element.style.display === "none") {
            return false;
          }
        }
        return opener.isConnected && document.activeElement === opener;
      };
      const seen: boolean[] = [];
      const watch = new MutationObserver(() => {
        seen.push(inView());
      });
      watch.observe(document.body, {
        attributes: true,
        childList: true,
        subtree: true,
      });

      let read: Promise<void> | undefined;
      onlineManager.setOnline(online);
      await testing.act(async () => {
        if (reading) {
          read = client.invalidateQueries({
            queryKey: workspacesKeys.list(user.activeOrganizationId),
          });
        }
        dropEndedMatterAnswers(client, DISPUTE.id);
        const left = client.getQueryData(
          workspacesKeys.list(user.activeOrganizationId),
        );
        expect(JSON.stringify(left)).toContain(LEASE.id);
        expect(JSON.stringify(left)).not.toContain(DISPUTE.id);
        const told = Promise.withResolvers<undefined>();
        notifyManager.schedule(() => told.resolve(undefined));
        await told.promise;
      });
      const list = client.getQueryState(
        workspacesKeys.list(user.activeOrganizationId),
      );
      expect(list?.fetchStatus).toBe(online ? "fetching" : "paused");
      expect(listed(ui)).toEqual([LEASE.name]);
      expect(inView()).toBe(true);

      await testing.act(async () => {
        onlineManager.setOnline(true);
        answer.resolve(undefined);
        await read;
      });
      await testing.waitFor(() => expect(client.isFetching()).toBe(0));
      expect(listed(ui)).toEqual([LEASE.name]);
      watch.disconnect();
      expect(seen).not.toContain(false);
      expect(inView()).toBe(true);
      expect(unexpected).toEqual([]);
    },
  );
});
