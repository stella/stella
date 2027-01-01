import type { ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { RouteComponent } from "@tanstack/react-router";
import { panic, TaggedError } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import type { AppFrameScope } from "@/routes/-app-frame-scope";

GlobalRegistrator.register({ url: "http://localhost:3000/law/cases" });
// The build defines these.
Object.assign(globalThis, {
  __APP_VERSION__: "test",
  __APP_COMMIT_SHA__: "0000000000000000000000000000000000000000",
});

// The session stays unread, so each shell shows what every visitor sees.
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return await new Promise<Response>((_resolve, reject) => {
      request.signal.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  notFound,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { DOCUMENT_OCR_AVAILABILITY } =
  await import("@stll/api-contract/document-ocr-availability");
const { env } = await import("@/env");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: messages } = await import("@/i18n/langs/en.json");
const { PresentationPrefsProvider } =
  await import("@/lib/account/presentation-prefs/provider");
const { defaultPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/preferences");
const { createPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync");
const { ActionCapabilitiesProvider } =
  await import("@/lib/organization/feature-access/capability-actions");
const { resolveActionCapabilities } =
  await import("@/lib/organization/feature-access/action-capabilities.logic");
const { KnowledgePublicFrame } =
  await import("@/routes/-knowledge-public-frame");
const { PublicLawShell } =
  await import("@/routes/law/-components/public-law-shell");
const { AppFrameHost } = await import("@/routes/-app-frame-host");
const { APP_FRAME_SCOPE } = await import("@/routes/-app-frame-scope");
const { AuthFrameShell } = await import("@/routes/-auth-frame.pending");
const { InvoiceLinkShell } = await import("@/routes/-invoice-link.pending");
const { framePendingView } = await import("@/routes/-pending-view.logic");
const { ProtectedPendingSkeleton } =
  await import("@/routes/-protected-pending-skeleton");
const { RootPendingComponent } = await import("@/routes/-root-pending");
const { LeafPendingView } = await import("@/routes/-route-pending-view");
const { DevShell } = await import("@/routes/dev/-dev.pending");
const { OutcomeScreenPlayground } =
  await import("@/routes/dev/-components/outcome-screen-playground");
const { JoinedPending } = await import("@/routes/auth/-joined.pending");
const { DefaultErrorComponent, DefaultNotFoundComponent, PageNotFound } =
  await import("@/components/route-components");
const { pageNotices } = await import("@/lib/account/page-notices");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { createRouteErrorLifecycleController } =
  await import("@/lib/analytics/route-error-lifecycle");
const { RouteErrorLifecycleProvider } =
  await import("@/lib/analytics/route-error-lifecycle-context");

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

const deployment = createTestState({ file: import.meta.path, config: env });

afterEach(async () => {
  await act(async () => cleanup());
  mock.restore();
  client.clear();
  pageNotices.setState(pageNotices.getInitialState(), true);
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const PAGE_TEST_ID = "page";

class TestRouteError extends TaggedError("TestRouteError")<{
  message: string;
}> {}

type Frame = (page: ReactElement) => ReactElement;

/** Renders `page` with what the app root provides around every route. */
const renderInApp = (page: ReactElement) =>
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <TooltipProvider>
            <PresentationPrefsProvider
              initialPrefs={defaultPresentationPrefs}
              sync={createPresentationPrefsSync({
                initialPrefs: defaultPresentationPrefs,
                read: async () =>
                  await Promise.resolve(defaultPresentationPrefs),
                write: async (patch) =>
                  await Promise.resolve({
                    ...defaultPresentationPrefs,
                    ...patch,
                  }),
              })}
            >
              <ActionCapabilitiesProvider
                value={resolveActionCapabilities({
                  role: "member",
                  ai: true,
                  deepl: false,
                  ocr: DOCUMENT_OCR_AVAILABILITY.unconfigured,
                  desktop: "none",
                  settings: undefined,
                })}
              >
                <RouteErrorLifecycleProvider
                  controller={createRouteErrorLifecycleController(
                    noopAnalytics,
                  )}
                >
                  {page}
                </RouteErrorLifecycleProvider>
              </ActionCapabilitiesProvider>
            </PresentationPrefsProvider>
          </TooltipProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

const marked = (Page: RouteComponent) => (
  <div className="contents" data-testid={PAGE_TEST_ID}>
    <Page />
  </div>
);

const expectOneMain = async (container: HTMLElement, testId = PAGE_TEST_ID) => {
  await waitFor(() => {
    const mains = container.querySelectorAll('main, [role="main"]');
    const page = container.querySelector(`[data-testid="${testId}"]`);
    expect(page).not.toBeNull();
    expect(mains).toHaveLength(1);
    expect(mains.item(0).contains(page)).toBe(true);
  });
};

/** A page with something in it to find. */
const Plain = () => <p />;

const frames: [string, Frame, RouteComponent][] = [
  ["law", (page) => <PublicLawShell content={page} />, Plain],
  [
    "public Knowledge",
    (page) => <KnowledgePublicFrame>{page}</KnowledgePublicFrame>,
    Plain,
  ],
  ["sign-in", (page) => <AuthFrameShell>{page}</AuthFrameShell>, Plain],
  [
    "loading around a page",
    (page) => <ProtectedPendingSkeleton content={page} />,
    Plain,
  ],
  [
    "invoice link",
    (page) => <InvoiceLinkShell>{page}</InvoiceLinkShell>,
    Plain,
  ],
  [
    "playground",
    (page) => <DevShell visual="outcome-screen">{page}</DevShell>,
    OutcomeScreenPlayground,
  ],
];

const openFrame = async (frame: Frame, Page: RouteComponent, entry = "/") => {
  const rootRoute = createRootRoute({ component: () => frame(marked(Page)) });
  // The sidebar navigates from this route.
  const protectedRoute = createRoute({
    getParentRoute: () => rootRoute,
    id: "_protected",
  });
  const cases = createRoute({
    getParentRoute: () => rootRoute,
    path: "/law/cases/",
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [entry] }),
    isServer: false,
    routeTree: rootRoute.addChildren([protectedRoute, cases]),
  });
  await router.load();
  return renderInApp(<RouterProvider router={router} />);
};

test("the public case list has one jurisdiction switch in its shell", async () => {
  const page = await openFrame(
    (content) => <PublicLawShell content={content} />,
    Plain,
    "/law/cases?country=cze",
  );
  await expectOneMain(page.container);
  expect(
    page.getAllByRole("button", { name: messages.common.country }),
  ).toHaveLength(1);
});

test.each(frames)(
  "the %s frame gives the page its one main landmark",
  async (_name, frame, Page) => {
    const { container } = await openFrame(frame, Page);
    await expectOneMain(container);
  },
);

test.each<[string, () => ReactElement]>([
  ["joined", () => <JoinedPending />],
  ["member", () => <ProtectedPendingSkeleton />],
])(
  "the %s page has its one main landmark while it loads",
  async (_name, view) => {
    const { container } = await openFrame((page) => page, view);
    expect(container.querySelectorAll("main")).toHaveLength(1);
  },
);

test.each<[string, Frame]>(
  frames.flatMap(([name, frame]) =>
    ["law", "public Knowledge"].includes(name) ? [[name, frame]] : [],
  ),
)("the %s frame lets the keyboard skip to the page", async (_name, frame) => {
  const { getByRole } = await openFrame(frame, Plain);
  const link = getByRole("link", { name: messages.common.skipToContent });
  await act(async () => link.click());
  expect(document.activeElement).toBe(getByRole("main"));
});

const LOADING_TEST_ID = "loading";
const FAILED_TITLE = messages.routeError.title;
const Loading = () => <p data-testid={LOADING_TEST_ID} />;

/** The part a layout draws around its pages, by the frame its scope names. */
const layoutOf = (scope: AppFrameScope): RouteComponent => {
  switch (scope) {
    case APP_FRAME_SCOPE.shell:
      return () => <PublicLawShell content={<Outlet />} />;
    case APP_FRAME_SCOPE.auth:
    case APP_FRAME_SCOPE.knowledge:
    case APP_FRAME_SCOPE.member:
    case APP_FRAME_SCOPE.none:
    case APP_FRAME_SCOPE.published:
      return () => <Outlet />;
    default: {
      scope satisfies never;
      return panic(`Unhandled frame scope: ${String(scope)}`);
    }
  }
};

const bringsItsMain = (scope: AppFrameScope, Page: RouteComponent) =>
  scope === APP_FRAME_SCOPE.none
    ? () => (
        <main>
          <Page />
        </main>
      )
    : Page;

const never = async () => {
  await Promise.withResolvers<never>().promise;
};
const settled = async () => {
  await Promise.resolve();
};
const fail = (): never => {
  throw new TestRouteError({ message: "It failed" });
};

/** What a route may show, by what its guard, its page and the address do;
 *  `enter` is the guard of the page itself. */
const pageStates = {
  page: {
    enter: settled,
    guard: settled,
    path: "/layout/page",
    visit: () => undefined,
  },
  loading: {
    enter: settled,
    guard: never,
    path: "/layout/page",
    visit: () => undefined,
  },
  refused: {
    enter: settled,
    guard: async () => {
      await settled();
      fail();
    },
    path: "/layout/page",
    visit: () => undefined,
  },
  failed: {
    enter: settled,
    guard: settled,
    path: "/layout/page",
    visit: fail,
  },
  missing: {
    enter: settled,
    guard: settled,
    path: "/layout/other",
    visit: () => undefined,
  },
  absent: {
    enter: async () => {
      await settled();
      notFound({ throw: true });
    },
    guard: settled,
    path: "/layout/page",
    visit: () => undefined,
  },
};
type PageState = keyof typeof pageStates;

type OpenRouteOptions = {
  /** The page's own frame where it leaves its layout's. */
  pageScope?: AppFrameScope;
  root?: "mounted" | "pending";
  /** Opened by its address, or from another page of the running app. */
  via?: "address" | "app";
};

const openRoute = async (
  scope: AppFrameScope,
  state: PageState,
  {
    pageScope = scope,
    root = "mounted",
    via = "address",
  }: OpenRouteOptions = {},
) => {
  const { enter, guard, path, visit } = pageStates[state];
  const Page = bringsItsMain(pageScope, () => marked(Plain));
  const loading = framePendingView(bringsItsMain(pageScope, Loading));
  const rootRoute = createRootRoute({
    beforeLoad: root === "pending" ? never : settled,
    component: () => (
      <AppFrameHost>
        <Outlet />
      </AppFrameHost>
    ),
    notFoundComponent: DefaultNotFoundComponent,
    pendingComponent: RootPendingComponent,
  });
  const layout = createRoute({
    beforeLoad: guard,
    component: layoutOf(scope),
    getParentRoute: () => rootRoute,
    ...(scope === APP_FRAME_SCOPE.none
      ? {}
      : { notFoundComponent: PageNotFound }),
    path: "/layout",
    pendingComponent: LeafPendingView,
    staticData: { appFrame: scope },
  });
  const leaf = createRoute({
    beforeLoad: enter,
    component: () => {
      visit();
      return <Page />;
    },
    getParentRoute: () => layout,
    path: "/page",
    pendingComponent: loading,
    // A page of its own names that itself, as its route file does.
    staticData:
      pageScope === APP_FRAME_SCOPE.none ? { appFrame: pageScope } : {},
  });
  const router = createRouter({
    defaultErrorComponent: DefaultErrorComponent,
    defaultNotFoundComponent: DefaultNotFoundComponent,
    defaultPendingMs: 0,
    history: createMemoryHistory({
      initialEntries: [via === "app" ? "/law/cases" : path],
    }),
    isServer: false,
    routeTree: rootRoute.addChildren([
      layout.addChildren([leaf]),
      // The law shell's sidebar and top bar read these.
      createRoute({ getParentRoute: () => rootRoute, id: "_protected" }),
      createRoute({ getParentRoute: () => rootRoute, path: "/law/cases/" }),
    ]),
  });
  if (via === "app") {
    await router.load();
  }
  const view = await act(async () =>
    renderInApp(<RouterProvider router={router} />),
  );
  if (via === "app") {
    await act(async () => router.history.push(path));
  }
  return view;
};

/** What stands in the landmark then: an element, or words. */
const shownBy = (
  scope: AppFrameScope,
  state: PageState,
  isKnowledgePublic = false,
): { selector: string } | { text: string } => {
  if (state === "refused") {
    return { text: FAILED_TITLE };
  }
  // No session is read here, so a signed-in frame keeps its loading picture. A
  // published page is one of them until Knowledge is open to visitors.
  if (
    state === "loading" ||
    scope === APP_FRAME_SCOPE.member ||
    scope === APP_FRAME_SCOPE.knowledge ||
    (scope === APP_FRAME_SCOPE.published && !isKnowledgePublic)
  ) {
    return state === "missing"
      ? { selector: '[data-slot="pending-main"]' }
      : { selector: `[data-testid="${LOADING_TEST_ID}"]` };
  }
  switch (state) {
    case "page":
      return { selector: `[data-testid="${PAGE_TEST_ID}"]` };
    case "failed":
      return { text: FAILED_TITLE };
    case "absent":
    case "missing":
      return { text: messages.routeError.notAvailable };
    default: {
      state satisfies never;
      return panic(`Unhandled state: ${String(state)}`);
    }
  }
};

const statesBut = (left: PageState) =>
  Object.keys(pageStates).filter(
    (state): state is PageState => state in pageStates && state !== left,
  );

type OpenedRoute = Awaited<ReturnType<typeof openRoute>>;

const expectShownInOneMain = async (
  view: OpenedRoute,
  shown: ReturnType<typeof shownBy>,
) => {
  await waitFor(() => {
    const mains = view.container.querySelectorAll('main, [role="main"]');
    expect(mains).toHaveLength(1);
    const found =
      "text" in shown
        ? view.getByText(shown.text)
        : view.container.querySelector(shown.selector);
    expect(found).not.toBeNull();
    expect(mains.item(0).contains(found)).toBe(true);
  });
};

test.each(
  Object.values(APP_FRAME_SCOPE).flatMap((scope) =>
    statesBut("absent").map((state) => [scope, state] as const),
  ),
)("a route in the %s frame has one main landmark: %s", async (scope, state) => {
  spyOn(console, "error").mockImplementation(() => undefined);
  spyOn(console, "warn").mockImplementation(() => undefined);
  await expectShownInOneMain(
    await openRoute(scope, state),
    shownBy(scope, state),
  );
});

// A layout that draws its own frame draws the notice in it, and may itself be
// loading, have failed, or never be drawn because a guard below it answered.
test.each([...statesBut("absent"), "absent" as const])(
  "a layout with a frame of its own shows a notice once: %s",
  async (state) => {
    spyOn(console, "error").mockImplementation(() => undefined);
    spyOn(console, "warn").mockImplementation(() => undefined);
    pageNotices.setState({
      expired: { title: "Sign in to continue", description: undefined },
    });
    const scope = APP_FRAME_SCOPE.shell;
    const view = await openRoute(scope, state, { via: "app" });
    await expectShownInOneMain(view, shownBy(scope, state));
    expect(view.getAllByText("Sign in to continue")).toHaveLength(1);
  },
);

test.each(statesBut("absent"))(
  "a published page open to visitors has one main landmark: %s",
  async (state) => {
    deployment.setConfig("VITE_PUBLIC_KNOWLEDGE_ENABLED", true);
    spyOn(console, "error").mockImplementation(() => undefined);
    spyOn(console, "warn").mockImplementation(() => undefined);
    const scope = APP_FRAME_SCOPE.published;
    await expectShownInOneMain(
      await openRoute(scope, state),
      // Until the visitor is known, neither frame's loading picture fits.
      state === "loading"
        ? { selector: '[role="status"]' }
        : shownBy(scope, state, true),
    );
  },
);

// The public frame stands around what takes the page's place. While the page
// loads there is only its picture, as in the member frame.
test.each(statesBut("loading"))(
  "a published page open to visitors shows a notice once: %s",
  async (state) => {
    deployment.setConfig("VITE_PUBLIC_KNOWLEDGE_ENABLED", true);
    spyOn(console, "error").mockImplementation(() => undefined);
    spyOn(console, "warn").mockImplementation(() => undefined);
    pageNotices.setState({
      expired: { title: "Sign in to continue", description: undefined },
    });
    const scope = APP_FRAME_SCOPE.published;
    const view = await openRoute(scope, state, { via: "app" });
    await expectShownInOneMain(view, shownBy(scope, state, true));
    expect(view.getAllByText("Sign in to continue")).toHaveLength(1);
  },
);

// The frame follows the page, so the layout it leaves has none around what it
// shows in the page's place.
test.each(
  [
    APP_FRAME_SCOPE.auth,
    APP_FRAME_SCOPE.knowledge,
    APP_FRAME_SCOPE.member,
  ].flatMap((scope) =>
    statesBut("missing").map((state) => [scope, state] as const),
  ),
)(
  "a page of its own in the %s layout has one main landmark: %s",
  async (scope, state) => {
    spyOn(console, "error").mockImplementation(() => undefined);
    spyOn(console, "warn").mockImplementation(() => undefined);
    const pageScope = APP_FRAME_SCOPE.none;
    await expectShownInOneMain(
      await openRoute(scope, state, { pageScope }),
      shownBy(pageScope, state),
    );
  },
);

test.each(Object.values(APP_FRAME_SCOPE))(
  "the first paint of a page in the %s frame has one main landmark",
  async (scope) => {
    const { container } = await openRoute(scope, "page", {
      root: "pending",
    });
    await expectOneMain(container, LOADING_TEST_ID);
  },
);
