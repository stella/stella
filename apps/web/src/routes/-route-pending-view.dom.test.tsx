import { renderToStaticMarkup } from "react-dom/server";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { RouteComponent } from "@tanstack/react-router";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import messages from "@/i18n/langs/en.json";
import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import type { PresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";
import type { AppFrameScope } from "@/routes/-app-frame-scope";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const testing = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { AppFrameHost } = await import("@/routes/-app-frame-host");
const { RootPendingComponent } = await import("@/routes/-root-pending");
const { framePendingView } = await import("@/routes/-pending-view.logic");
const {
  LeafPendingView,
  leavesAppFrame,
  redirectRoute: redirectTo,
  redirectRouteComponent,
} = await import("@/routes/-route-pending-view");
const { ProtectedPendingSkeleton } =
  await import("@/routes/-protected-pending-skeleton");
const { PageNotFound } = await import("@/components/route-components");
const { ToolEntryNotFound } =
  await import("@/routes/knowledge/-tool-entry-not-found");
const { ToolEntryPending } =
  await import("@/routes/knowledge/-public/tool-entry.pending");
const { ToolContributePending } =
  await import("@/routes/knowledge/-public/tool-contribute.pending");
const { CatalogueTemplatePending } =
  await import("@/routes/knowledge/-catalogue-template.pending");
const { rememberTimeBillingAccess } =
  await import("@/lib/workspaces/time-billing-access-memory");
const { initializeBrowserPresentationPrefs, PresentationPrefsProvider } =
  await import("@/lib/account/presentation-prefs/provider");
const { createTestPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync.test-fixtures");
const { isPublicLawEnabled } = await import("@/lib/public-law-launch");
const { env } = await import("@/env");
const deployment = createTestState({ file: import.meta.path, config: env });

afterEach(() => {
  testing.cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const PagePending = framePendingView(() => <p data-testid="page-pending" />);
// A pending view outside the contract (it may read app context), which the
// frame must not draw before the providers mount.
const ContextPending = () => <p data-testid="context-pending" />;
const Page = () => <p data-testid="page" />;
// A redirect that runs its own navigation (a target with made-up params, or
// one a read decides), held here so the pending phase can be looked at.
const HeldNavigator = () => <p data-testid="held-navigator" />;

/**
 * A member-frame app whose guard has not put a user in context yet, so the
 * frame host shows its pending skeleton: `/chat` declares its pending view,
 * `/plain` declares one outside the contract, `/go` only redirects to
 * `/chat`, and `/section` is a
 * layout delegating to its page.
 */
const renderAt = async (
  pathname: string,
  RootComponent: RouteComponent = () => (
    <AppFrameHost>
      <router.Outlet />
    </AppFrameHost>
  ),
) => {
  const rootRoute = router.createRootRoute({ component: RootComponent });
  const memberRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    id: "_protected",
    staticData: { appFrame: APP_FRAME_SCOPE.member },
  });
  const chatRoute = router.createRoute({
    getParentRoute: () => memberRoute,
    path: "/chat",
    component: Page,
    pendingComponent: PagePending,
  });
  // A page that opens its own inspector tab on entry, as the document page.
  const documentRoute = router.createRoute({
    getParentRoute: () => memberRoute,
    path: "/document",
    staticData: { inspector: "opens-page-tab" },
    component: Page,
    pendingComponent: PagePending,
  });
  const plainRoute = router.createRoute({
    getParentRoute: () => memberRoute,
    path: "/plain",
    pendingComponent: ContextPending,
    component: Page,
  });
  const redirectRoute = router.createRoute({
    getParentRoute: () => memberRoute,
    path: "/go",
    ...redirectTo("/chat"),
  });
  const navigatorRoute = router.createRoute({
    getParentRoute: () => memberRoute,
    path: "/new",
    staticData: { redirectTarget: "/chat" },
    component: redirectRouteComponent({ navigator: HeldNavigator }),
  });
  // Outside the member frame, as the root route is: it sends a member on
  // into the app once the session is read.
  const framelessRedirectRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/home",
    staticData: { appFrame: APP_FRAME_SCOPE.none, redirectTarget: "/chat" },
    component: redirectRouteComponent({ navigator: HeldNavigator }),
  });
  const standaloneRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    path: "/standalone",
    staticData: { appFrame: APP_FRAME_SCOPE.none },
    component: Page,
    pendingComponent: PagePending,
  });
  const layoutRoute = router.createRoute({
    getParentRoute: () => memberRoute,
    path: "/section",
    component: () => <router.Outlet />,
    pendingComponent: LeafPendingView,
  });
  const sectionPageRoute = router.createRoute({
    getParentRoute: () => layoutRoute,
    path: "/",
    component: Page,
    pendingComponent: PagePending,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: [pathname] }),
    isServer: false,
    routeTree: rootRoute.addChildren([
      framelessRedirectRoute,
      standaloneRoute,
      memberRoute.addChildren([
        chatRoute,
        documentRoute,
        plainRoute,
        redirectRoute,
        navigatorRoute,
        layoutRoute.addChildren([sectionPageRoute]),
      ]),
    ]),
  });
  await appRouter.load();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return testing.render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <router.RouterProvider router={appRouter} />
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test("the frame's pending skeleton shows the page's own pending view", async () => {
  const view = await renderAt("/chat");
  expect(view.queryByTestId("page-pending")).not.toBeNull();
  expect(view.queryByTestId("page")).toBeNull();
});

test("a pending view outside the contract leaves the frame its generic body", async () => {
  const view = await renderAt("/plain");
  expect(view.queryByTestId("context-pending")).toBeNull();
  expect(view.queryByTestId("page")).toBeNull();
  // The frame still stands: its sidebar's primary nav renders for real.
  expect(
    view.container.querySelector('[data-slot="inspector-pending-dock"]'),
  ).not.toBeNull();
});

test("a redirect shows its target's pending view", async () => {
  const view = await renderAt("/go");
  expect(view.queryByTestId("page-pending")).not.toBeNull();
});

test("a layout's pending view is its page's", async () => {
  const view = await renderAt("/section", () => <LeafPendingView />);
  expect(view.queryByTestId("page-pending")).not.toBeNull();
});

test("the root pending paints the member frame around the page's view", async () => {
  const view = await renderAt("/chat", RootPendingComponent);
  expect(view.queryByTestId("page-pending")).not.toBeNull();
  expect(
    view.container.querySelector('[data-slot="inspector-pending-dock"]'),
  ).not.toBeNull();
  expect(view.getByRole("status").getAttribute("aria-busy")).toBe("true");
  // No text in a locale: the client hydrates this paint before it restores
  // the account's locale, so the frame's labels are bars here.
  expect(
    view.container.querySelector('[data-slot="pending-sidebar"]')?.textContent,
  ).toBe("");
});

// The page opens the pane when it mounts, so every frame painted before it
// reserves the pane's width rather than the bare rail, cold paint included.
test("a page that opens the inspector on entry has the pane reserved before it", async () => {
  const dockWidth = (view: { container: HTMLElement }) =>
    view.container.querySelector<HTMLElement>(
      '[data-slot="inspector-pending-dock"]',
    )?.style.width;
  for (const root of [RootPendingComponent, undefined]) {
    const opening = await renderAt("/document", root);
    expect(opening.queryByTestId("page-pending")).not.toBeNull();
    expect(dockWidth(opening)).toMatch(/^\d+px$/u);
    testing.cleanup();
    const other = await renderAt("/chat", root);
    expect(dockWidth(other)).toBe("");
    testing.cleanup();
  }
});

test("the root paints a standalone page in its own pending view", async () => {
  const view = await renderAt("/standalone", RootPendingComponent);
  expect(
    view.getByRole("status").contains(view.getByTestId("page-pending")),
  ).toBe(true);
  expect(
    view.container.querySelector('[data-slot="pending-sidebar"]'),
  ).toBeNull();
});

test("a redirect that runs its own navigation shows its target's pending view meanwhile", async () => {
  // The redirect's own component, as it renders once the frame is up.
  const view = await renderAt("/new", () => <router.Outlet />);
  expect(view.queryByTestId("held-navigator")).not.toBeNull();
  expect(view.queryByTestId("page-pending")).not.toBeNull();
});

test("a frameless redirect into the app shows its target in the member frame", async () => {
  const view = await renderAt("/home");
  expect(view.queryByTestId("page-pending")).not.toBeNull();
  expect(
    view.container.querySelector('[data-slot="inspector-pending-dock"]'),
  ).not.toBeNull();
  // The cold-load paint of it too.
  testing.cleanup();
  const root = await renderAt("/home", RootPendingComponent);
  expect(root.queryByTestId("page-pending")).not.toBeNull();
  expect(
    root.container.querySelector('[data-slot="inspector-pending-dock"]'),
  ).not.toBeNull();
});

const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000abcd";

// The presentation cookie as this browser holds it: what the skeleton reads,
// and where remembering an answer writes.
const prefsSync = createTestPresentationPrefsSync();
initializeBrowserPresentationPrefs(prefsSync.getSnapshot(), prefsSync);

const pendingNavIds = (scope?: { userId: string; organizationId: string }) => {
  const view = testing.render(
    <PresentationPrefsProvider
      initialPrefs={prefsSync.getSnapshot()}
      sync={prefsSync}
    >
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {scope === undefined ? (
          <ProtectedPendingSkeleton />
        ) : (
          <ProtectedPendingSkeleton inspectorScope={scope} />
        )}
      </IntlProvider>
    </PresentationPrefsProvider>,
  );
  const ids = [
    ...view.container.querySelectorAll<HTMLElement>("[data-nav-item]"),
  ].map((row) => row.dataset["navItem"]);
  testing.cleanup();
  return ids;
};

test("the frame's nav has the entries the build gives the sidebar", () => {
  const ids = pendingNavIds();
  expect(ids).toContain("chat");
  expect(ids.includes("caseLaw")).toBe(isPublicLawEnabled());
});

test("the frame's nav keeps the timesheets entry this browser last had", async () => {
  const scope = { userId: "user-1", organizationId: ORGANIZATION_ID };
  // The cookie write is detached; it lands in the browser's prefs.
  const remember = async (enabled: boolean) => {
    rememberTimeBillingAccess(ORGANIZATION_ID, enabled);
    await testing.waitFor(() => {
      expect(prefsSync.getSnapshot().timeBillingHint).toBe(enabled);
    });
  };
  await remember(false);
  expect(pendingNavIds(scope)).not.toContain("timesheets");
  expect(pendingNavIds()).not.toContain("timesheets");
  await remember(true);
  expect(pendingNavIds(scope)).toContain("timesheets");
  // Before the frame knows the member's organization (the server's paint and
  // its hydration), the answer kept in the presentation cookie stands in.
  expect(prefsSync.getSnapshot().timeBillingHint).toBe(true);
  expect(pendingNavIds()).toContain("timesheets");
  expect(pendingNavIds(scope)).toContain("timesheets");
  await remember(false);
  expect(pendingNavIds()).not.toContain("timesheets");
});

// The jump this guards is in the server's paint, which renders with the
// stores' server snapshots: the frame must take the cookie's answer there.
test("the server's paint of the frame's nav follows the presentation cookie", () => {
  const serverNav = (timeBillingHint: boolean) => {
    const prefs = { ...prefsSync.getSnapshot(), timeBillingHint };
    return renderToStaticMarkup(
      <PresentationPrefsProvider
        initialPrefs={prefs}
        sync={createTestPresentationPrefsSync(prefs)}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ProtectedPendingSkeleton />
        </IntlProvider>
      </PresentationPrefsProvider>,
    );
  };
  expect(serverNav(true)).toContain('data-nav-item="timesheets"');
  expect(serverNav(false)).not.toContain('data-nav-item="timesheets"');
});

test("the server's paint of the frame stands as the cookie says it last stood", () => {
  const serverFrame = (hints: Partial<PresentationPrefs>) => {
    const prefs = { ...defaultPresentationPrefs, ...hints };
    const frame = document.createElement("div");
    // safe-html: React's own static markup of the component under test.
    frame.innerHTML = renderToStaticMarkup(
      <PresentationPrefsProvider
        initialPrefs={prefs}
        sync={createTestPresentationPrefsSync(prefs)}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <ProtectedPendingSkeleton />
        </IntlProvider>
      </PresentationPrefsProvider>,
    );
    const dock = frame.querySelector<HTMLElement>(
      '[data-slot="inspector-pending-dock"]',
    );
    return {
      hasPaneWidth: (dock?.getAttribute("style") ?? "").includes("width"),
      coversPhone:
        frame.querySelector('[data-slot="inspector-pending-sheet"]') !== null,
      phoneHead: frame.querySelectorAll(
        '[data-slot="inspector-pending-sheet"] [data-slot="skeleton"]',
      ).length,
      strip: frame.querySelectorAll("[data-strip-row]").length,
      matters: frame.querySelectorAll('[data-pending-place="matter"]').length,
      unfolded: frame.innerHTML.includes("margin-bottom:132px"),
      sidebar: frame.querySelector<HTMLElement>('[data-slot="pending-sidebar"]')
        ?.dataset["state"],
    };
  };
  expect(serverFrame({})).toEqual({
    hasPaneWidth: false,
    coversPhone: false,
    phoneHead: 0,
    strip: 0,
    matters: 3,
    unfolded: false,
    sidebar: "expanded",
  });
  const kept = {
    paneOpen: true,
    paneStrip: "gtt",
    matterRows: "pPrrrr",
    matterRoom: 132,
  };
  const stands = {
    hasPaneWidth: true,
    coversPhone: true,
    // The button for the tabs, the file's mark and its name.
    phoneHead: 3,
    strip: 3,
    matters: 6,
    unfolded: true,
    sidebar: "expanded",
  };
  expect(serverFrame(kept)).toEqual(stands);
  expect(serverFrame({ ...kept, paneStrip: "gt" })).toEqual({
    ...stands,
    phoneHead: 2,
    strip: 2,
  });
  // Folded for want of room beside the pane, whatever the member chose.
  expect(serverFrame({ ...kept, sideRail: true })).toEqual({
    ...stands,
    unfolded: false,
    sidebar: "collapsed",
  });
});

test("a page in the server's frame stands in its one main landmark", () => {
  const root = router.createRootRoute();
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: true,
    routeTree: root,
  });
  for (const Content of [
    ToolEntryPending,
    ToolEntryNotFound,
    ToolContributePending,
    CatalogueTemplatePending,
    PageNotFound,
  ]) {
    const markup = renderToStaticMarkup(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <router.RouterContextProvider router={appRouter}>
          <ProtectedPendingSkeleton
            content={
              <>
                <Page />
                <Content />
              </>
            }
          />
        </router.RouterContextProvider>
      </IntlProvider>,
    );
    expect(markup.match(/<main\b/gu)).toHaveLength(1);
    expect(markup).toMatch(/<main\b[^>]*><p data-testid="page"><\/p>/u);
  }
});

test("code-split lazyRouteComponent pending views still render inside the cold-load frame", async () => {
  const LazyPagePending = router.lazyRouteComponent(
    async () => await Promise.resolve({ pendingComponent: PagePending }),
    "pendingComponent",
  );
  const rootRoute = router.createRootRoute({
    component: () => (
      <AppFrameHost>
        <router.Outlet />
      </AppFrameHost>
    ),
  });
  const memberRoute = router.createRoute({
    getParentRoute: () => rootRoute,
    id: "_protected",
    staticData: { appFrame: APP_FRAME_SCOPE.member },
  });
  const splitRoute = router.createRoute({
    getParentRoute: () => memberRoute,
    path: "/split",
    component: Page,
    pendingComponent: LazyPagePending,
  });
  const instance = router.createRouter({
    routeTree: rootRoute.addChildren([memberRoute.addChildren([splitRoute])]),
    history: router.createMemoryHistory({ initialEntries: ["/split"] }),
  });
  await LazyPagePending.preload?.();
  await instance.load();
  const queryClient = new QueryClient();
  const view = testing.render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <router.RouterProvider router={instance} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  await testing.waitFor(() => {
    expect(view.queryByTestId("page-pending") !== null).toBe(true);
  });
});

test.each([
  { access: "with an account only", isPublic: false },
  { access: "without an account", isPublic: true },
])(
  "a navigation leaves the frame only where another one is drawn: Knowledge $access",
  ({ isPublic }) => {
    deployment.setConfig("VITE_PUBLIC_KNOWLEDGE_ENABLED", isPublic);
    const rootRoute = router.createRootRoute();
    const layout = (path: string, appFrame: AppFrameScope) =>
      router.createRoute({
        getParentRoute: () => rootRoute,
        path,
        staticData: { appFrame },
      });
    const page = (parent: ReturnType<typeof layout>, path: string) =>
      router.createRoute({ getParentRoute: () => parent, path });
    const matters = layout("/matters", APP_FRAME_SCOPE.member);
    const knowledge = layout("/knowledge", APP_FRAME_SCOPE.knowledge);
    const published = layout("/published", APP_FRAME_SCOPE.published);
    const law = layout("/law", APP_FRAME_SCOPE.shell);
    const tools = layout("/tools", APP_FRAME_SCOPE.shell);
    const { routesById } = router.createRouter({
      routeTree: rootRoute.addChildren([
        matters.addChildren([page(matters, "/document")]),
        knowledge.addChildren([page(knowledge, "/clauses")]),
        published.addChildren([page(published, "/$entry")]),
        law.addChildren([page(law, "/statutes")]),
        tools,
      ]),
    });
    const leaves = (
      current: string,
      next: string,
      [from, to] = [current, next],
    ) =>
      leavesAppFrame(routesById, {
        current: { pathname: from, routeId: current },
        next: { pathname: to, routeId: next },
      });

    expect(leaves("/matters/document", "/matters")).toBe(false);
    expect(leaves("/matters/document", "/knowledge/clauses")).toBe(isPublic);
    expect(leaves("/knowledge/clauses", "/matters/document")).toBe(false);
    expect(leaves("/knowledge/clauses", "/published/$entry")).toBe(false);
    expect(leaves("/matters/document", "/published/$entry")).toBe(isPublic);
    expect(leaves("/published/$entry", "/knowledge/clauses")).toBe(isPublic);
    expect(leaves("/published/$entry", "/published/$entry")).toBe(false);
    expect(
      leaves("/published/$entry", "/published/$entry", [
        "/published/first",
        "/published/second",
      ]),
    ).toBe(isPublic);
    expect(leaves("/law", "/law/statutes")).toBe(false);
    expect(leaves("/matters/document", "/law/statutes")).toBe(true);
    expect(leaves("/law/statutes", "/matters/document")).toBe(true);
    expect(leaves("/law/statutes", "/tools")).toBe(true);
    expect(leaves("/matters/document", "/nowhere")).toBe(true);
  },
);
