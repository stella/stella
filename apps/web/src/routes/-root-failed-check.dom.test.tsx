import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { memberSessionFor } from "@/lib/account/auth-session.test-fixtures";
import { sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";

GlobalRegistrator.register({ url: "http://localhost:3000/first" });
const BUILD_CONSTANTS = {
  __APP_VERSION__: "1.2.0",
  __APP_COMMIT_SHA__: "test",
};
for (const [name, value] of Object.entries(BUILD_CONSTANTS)) {
  Object.defineProperty(globalThis, name, { configurable: true, value });
}

const originalFetch = globalThis.fetch;
const { act, cleanup, render, screen, waitFor } =
  await import("@testing-library/react");
const { defaultScheduler, notifyManager } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { selectLang, useI18nStore } = await import("@/i18n/i18n-store");
const { defaultPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/preferences");
const { initializeBrowserPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/provider");
const { createTestPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync.test-fixtures");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { createRouteErrorLifecycleController } =
  await import("@/lib/analytics/route-error-lifecycle");
const { askAgainAfterWait } = await import("@/lib/account/page-leave-check");
const { createAppQueryClient } = await import("@/lib/react-query");
const { getRouter } = await import("@/router");
const { Route: rootRoute } = await import("@/routes/__root");

initializeBrowserPresentationPrefs(
  defaultPresentationPrefs,
  createTestPresentationPrefsSync(),
);

// Reads tell their observers in the same task, so a flush sees all of it.
notifyManager.setScheduler(queueMicrotask);

const clients: ReturnType<typeof createAppQueryClient>[] = [];
afterEach(() => {
  cleanup();
  mock.restore();
  for (const client of clients.splice(0)) {
    client.clear();
  }
});
afterAll(async () => {
  // Not after each test: a closed page may still ask for its session once.
  globalThis.fetch = originalFetch;
  notifyManager.setScheduler(defaultScheduler);
  for (const name of Object.keys(BUILD_CONSTANTS)) {
    Reflect.deleteProperty(globalThis, name);
  }
  await unregisterDomEnvironment();
});

const TYPED = "Call after the filing deadline";
const staticData = { appFrame: APP_FRAME_SCOPE.none };
/** What stands around the pages: here somebody types. */
const frame = createRoute({
  component: () => (
    <main>
      <textarea aria-label="Note" dir="ltr" />
      <Outlet />
    </main>
  ),
  getParentRoute: () => rootRoute,
  id: "frame",
  staticData,
});
const pages = ["first", "next"].map((name) =>
  createRoute({
    component: () => <p>{`The ${name} page`}</p>,
    getParentRoute: () => frame,
    path: `/${name}`,
    staticData,
  }),
);

type SessionRead = () => Promise<Response>;

const appOptions = getRouter().options;
const appPending = {
  defaultPendingComponent:
    appOptions.defaultPendingComponent ?? panic("The app has no placeholder"),
  defaultPendingMinMs:
    appOptions.defaultPendingMinMs ?? panic("The app sets no shortest time"),
  defaultPendingMs:
    appOptions.defaultPendingMs ?? panic("The app sets no pending time"),
};

const openApp = async () => {
  const member = memberSessionFor({ userId: "user-1", locale: "en" });
  const signedIn: SessionRead = async () =>
    await Promise.resolve(Response.json(member));
  const server = { session: signedIn };
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.origin,
      );
      switch (pathname) {
        case "/api/auth/get-session":
          return await server.session();
        case "/v1/me/professional-use":
          return Response.json({ status: "accepted" });
        default:
          return new Response(null, { status: 404 });
      }
    },
    { preconnect: originalFetch.preconnect },
  );
  const i18n = useI18nStore.getState();
  await i18n.loadMessages(selectLang(i18n));
  const queryClient = createAppQueryClient();
  clients.push(queryClient);
  const router = createRouter({
    context: {
      analyticsValue: { analytics: noopAnalytics },
      presentationPrefs: defaultPresentationPrefs,
      queryClient,
      routeErrorLifecycle: createRouteErrorLifecycleController(noopAnalytics),
    },
    // As the app has them: its placeholder takes a page's place after a while.
    ...appPending,
    history: createMemoryHistory({ initialEntries: ["/first"] }),
    isServer: false,
    routeTree: rootRoute.addChildren([frame.addChildren(pages)]),
  });
  askAgainAfterWait(router, queryClient);
  await act(async () => {
    await router.load();
    render(<RouterProvider router={router} />, { container: document });
  });
  return { queryClient, router, server, signedIn };
};

type App = Awaited<ReturnType<typeof openApp>>;

const openWithTypedText = async () => {
  const app = await openApp();
  await screen.findByText("The first page");
  const note = screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Note",
  });
  note.value = TYPED;
  // The answer of five minutes ago no longer counts.
  app.queryClient
    .getQueryCache()
    .find(sessionOptions)
    ?.setState({ dataUpdatedAt: 0 });
  const expectTypedText = () => {
    expect(document.contains(note)).toBe(true);
    expect(note.value).toBe(TYPED);
  };
  const openNextPage = async (href = "/next") => {
    await act(async () => {
      detached(app.router.navigate({ href }), "test.next-page");
      await Promise.resolve();
    });
  };
  return { ...app, expectTypedText, openNextPage };
};

test.each([
  {
    how: "answers with a server error",
    session: async () =>
      await Promise.resolve(new Response("{}", { status: 503 })),
  },
  {
    how: "cannot be reached",
    session: async () => await Promise.reject(new TypeError("Failed to fetch")),
  },
  {
    how: "gets no answer in time",
    session: async () =>
      await Promise.reject(new DOMException("Fetch timed out", "TimeoutError")),
  },
])(
  "a page keeps what was typed when the sign-in check $how, and the next one opens on Try again",
  async ({ session }) => {
    const { expectTypedText, openNextPage, server, signedIn } =
      await openWithTypedText();
    server.session = session;
    await openNextPage();
    const again = await screen.findByRole("button", { name: "Try again" });
    expectTypedText();
    expect(screen.queryByText("The first page")).not.toBeNull();
    expect(screen.queryByText("The next page")).toBeNull();

    server.session = signedIn;
    await act(async () => {
      again.click();
      await Promise.resolve();
    });
    await screen.findByText("The next page");
    expectTypedText();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  },
);

test("a sign-in the server refuses is not waited out", async () => {
  const { openNextPage, server } = await openWithTypedText();
  server.session = async () =>
    await Promise.resolve(new Response("{}", { status: 401 }));
  await openNextPage();
  await waitFor(() =>
    expect(screen.queryByText("The first page") === null).toBe(true),
  );
  expect(screen.queryByRole("textbox", { name: "Note" })).toBeNull();
});

const unavailable: SessionRead = async () =>
  await Promise.resolve(new Response("{}", { status: 503 }));
const refused: SessionRead = async () =>
  await Promise.resolve(new Response("{}", { status: 401 }));
const press = async (name: string) => {
  const button = await screen.findByRole("button", { name });
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
};
const isShown = (text: string) => screen.queryByText(text) !== null;

test("a refusal after two failed checks takes the page away like a first one", async () => {
  const { openNextPage, server } = await openWithTypedText();
  let reads = 0;
  server.session = async () => {
    reads += 1;
    return await (reads <= 2 ? unavailable() : refused());
  };
  await openNextPage();
  await press("Try again");
  await waitFor(() => expect(reads).toBe(2));
  await press("Try again");
  await waitFor(() => expect(isShown("The first page")).toBe(false));
  expect(screen.queryByRole("textbox", { name: "Note" }) === null).toBe(true);
});

test.each([
  { how: "Back", back: (router: App["router"]) => router.history.back() },
  {
    how: "the old place in the menu",
    back: (router: App["router"]) => {
      detached(router.navigate({ href: "/first" }), "test.first-page");
    },
  },
])(
  "$how takes a waiting step back, and its late answer opens nothing",
  async ({ back }) => {
    const { expectTypedText, openNextPage, router, server, signedIn } =
      await openWithTypedText();
    const late = Promise.withResolvers<undefined>();
    let reads = 0;
    server.session = async () => {
      reads += 1;
      if (reads === 1) {
        return await unavailable();
      }
      await late.promise;
      return await signedIn();
    };
    await openNextPage();
    await press("Try again");
    await waitFor(() => expect(reads).toBe(2));
    await act(async () => {
      back(router);
      await Promise.resolve();
    });
    await act(async () => {
      late.resolve(undefined);
      await Promise.resolve();
    });
    await waitFor(() => expect(router.state.isLoading).toBe(false));
    expect(router.state.location.pathname).toBe("/first");
    expect(isShown("The first page")).toBe(true);
    expect(isShown("The next page")).toBe(false);
    expectTypedText();
  },
);

test.each([
  { leads: "to another page", href: "/next", opened: "The next page" },
  {
    leads: "to another part of the same page",
    href: "/first?pane=review",
    opened: "The first page",
  },
])(
  "what is typed while a step $leads waits is asked about first",
  async ({ href, opened }) => {
    const { expectTypedText, openNextPage, router, server, signedIn } =
      await openWithTypedText();
    server.session = unavailable;
    await openNextPage(href);
    await screen.findByRole("button", { name: "Try again" });
    let asked = 0;
    let isKept = true;
    const unblock = router.history.block({
      blockerFn: () => {
        asked += 1;
        return isKept;
      },
    });
    try {
      act(() => {
        screen
          .getByRole("textbox", { name: "Note" })
          .dispatchEvent(new Event("input", { bubbles: true }));
      });
      server.session = signedIn;
      await press("Try again");

      await press("Open");
      await waitFor(() => expect(asked).toBe(1));
      await screen.findByRole("button", { name: "Open" });
      expect(isShown("The first page")).toBe(true);
      expectTypedText();

      isKept = false;
      await press("Open");
      await waitFor(() =>
        expect(router.state.resolvedLocation?.href).toBe(href),
      );
      expect(isShown(opened)).toBe(true);
      expect(asked).toBe(2);
    } finally {
      unblock();
    }
  },
);

test("the placeholder never takes the open page's place while the check hangs", async () => {
  const { expectTypedText, openNextPage, server } = await openWithTypedText();
  expect(appPending.defaultPendingMs).toBeGreaterThan(0);
  server.session = async () => await Promise.withResolvers<Response>().promise;
  jest.useFakeTimers();
  try {
    await openNextPage();
    for (const seconds of [5, 7]) {
      await act(async () => {
        jest.advanceTimersByTime(seconds * 1000);
        await Promise.resolve();
      });
      expectTypedText();
      expect(isShown("The first page")).toBe(true);
      expect(isShown("The next page")).toBe(false);
    }
  } finally {
    restoreRealTimers();
  }
});
