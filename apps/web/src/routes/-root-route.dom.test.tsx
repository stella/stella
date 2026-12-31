import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";

GlobalRegistrator.register({ url: "http://localhost:3000/first" });
const INSTALLED_VERSION = "1.2.0";
const BUILD_CONSTANTS = {
  __APP_VERSION__: INSTALLED_VERSION,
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
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { ApiVersionMismatchReporter } =
  await import("@/components/api-version-mismatch-refresh");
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
const { installPreloadErrorRecovery } =
  await import("@/lib/preload-error-recovery");
const { registerUnsavedWork } = await import("@/hooks/unsaved-work-registry");
const { createAppQueryClient } = await import("@/lib/react-query");
const { Route: rootRoute } = await import("@/routes/__root");
const { Route: protectedRoute } = await import("@/routes/_protected");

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

const FIRST_PAGE = "First page";
const NEXT_PAGE = "Next page";
const staticData = { appFrame: APP_FRAME_SCOPE.none };
const first = createRoute({
  component: () => (
    <main>
      {FIRST_PAGE}
      <ApiVersionMismatchReporter />
    </main>
  ),
  getParentRoute: () => rootRoute,
  path: "/first",
  staticData,
});
const next = createRoute({
  component: () => <main>{NEXT_PAGE}</main>,
  getParentRoute: () => rootRoute,
  path: "/next",
  staticData,
});

/** Opens `path` in the real app root, for a visitor, against `serverVersion`. */
const openApp = async (path: string, serverVersion = INSTALLED_VERSION) => {
  let healthReads = 0;
  const healthAnswer = Promise.withResolvers<undefined>();
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.origin,
      );
      if (pathname === "/health") {
        healthReads += 1;
        await healthAnswer.promise;
        return Response.json({ status: "ok", version: serverVersion });
      }
      if (pathname === "/api/auth/get-session") {
        return Response.json(null);
      }
      throw new TypeError(`Unexpected request: ${pathname}`);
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
    history: createMemoryHistory({ initialEntries: [path] }),
    isServer: false,
    routeTree: rootRoute.addChildren([first, next]),
  });
  await act(async () => {
    await router.load();
    render(<RouterProvider router={router} />, { container: document });
  });
  return {
    /** The server names its version, and React runs what follows from it. */
    readServerVersion: async () => {
      await waitFor(() => expect(healthReads).toBe(1));
      await act(async () => {
        healthAnswer.resolve(undefined);
        await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      });
    },
    openNextPage: async () => {
      await act(async () => {
        await router.navigate({ href: "/next" });
      });
      await screen.findByText(NEXT_PAGE);
    },
    goBackToFirstPage: async () => {
      await act(async () => {
        await router.navigate({ href: "/first" });
      });
      await screen.findByText(FIRST_PAGE);
    },
  };
};

test.each([
  { path: "/law", onServer: true },
  { path: "/law/cases", onServer: true },
  { path: "/law/cze/cases/court/2026-01-01/slug", onServer: true },
  { path: "/auth", onServer: false },
  { path: "/workspaces/workspace-id", onServer: false },
  { path: "/", onServer: false },
])(
  "the content of $path is drawn on the server: $onServer",
  async ({ path, onServer }) => {
    const { ssr } = rootRoute.options;
    if (typeof ssr !== "function") {
      throw new TypeError("The root decides per address.");
    }
    const { latestLocation } = createRouter({
      history: createMemoryHistory({ initialEntries: [path] }),
      routeTree: createRootRoute(),
    });
    const drawn = await ssr({
      location: latestLocation,
      matches: [],
      params: { status: "success", value: {} },
      search: { status: "success", value: {} },
    });
    expect(drawn).toBe(onServer);
  },
);

test("a member's pages are never drawn on the server", () => {
  expect(protectedRoute.options.ssr).toBe(false);
});

test.each([
  { server: "a newer server", serverVersion: "1.3.0", reloads: 1 },
  { server: "the same server", serverVersion: INSTALLED_VERSION, reloads: 0 },
])(
  "after $server version was seen, opening the next page reloads the app $reloads times",
  async ({ serverVersion, reloads }) => {
    const reload = spyOn(window.location, "reload").mockImplementation(
      () => undefined,
    );
    const app = await openApp("/first", serverVersion);
    await screen.findByText(FIRST_PAGE);
    await app.readServerVersion();
    expect(reload).not.toHaveBeenCalled();

    // The next page has no reporter of its own: the root remembers.
    await app.openNextPage();

    await waitFor(() => expect(reload).toHaveBeenCalledTimes(reloads));
  },
);

test("a page change held while a save runs leaves the next one to reload, also back to the page the version was seen on", async () => {
  const reload = spyOn(window.location, "reload").mockImplementation(
    () => undefined,
  );
  const app = await openApp("/first", "1.3.0");
  await screen.findByText(FIRST_PAGE);
  await app.readServerVersion();

  const release = registerUnsavedWork();
  await app.openNextPage();
  expect(reload).not.toHaveBeenCalled();

  release();
  await app.goBackToFirstPage();
  await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
});

test("after a newer server version was seen, a hidden page somebody typed on reloads only once they went on", async () => {
  const reload = spyOn(window.location, "reload").mockImplementation(
    () => undefined,
  );
  let visibility: DocumentVisibilityState = "visible";
  spyOn(document, "visibilityState", "get").mockImplementation(
    () => visibility,
  );
  const showPage = (state: DocumentVisibilityState) => {
    visibility = state;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  installPreloadErrorRecovery();
  const app = await openApp("/first", "1.3.0");
  await screen.findByText(FIRST_PAGE);
  await app.readServerVersion();
  window.history.replaceState(null, "", "/typed-on");
  window.dispatchEvent(
    Object.defineProperty(new Event("input"), "isTrusted", { value: true }),
  );

  showPage("hidden");
  showPage("visible");
  expect(reload).not.toHaveBeenCalled();

  window.history.replaceState(null, "", "/next");
  showPage("hidden");
  expect(reload).toHaveBeenCalledTimes(1);
  window.history.replaceState(null, "", "/first");
});

test("after a newer server version was seen, the page reloads only with a connection", async () => {
  const reload = spyOn(window.location, "reload").mockImplementation(
    () => undefined,
  );
  let isOnline = false;
  spyOn(navigator, "onLine", "get").mockImplementation(() => isOnline);
  const app = await openApp("/first", "1.3.0");
  await screen.findByText(FIRST_PAGE);
  await app.readServerVersion();

  spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await app.openNextPage();
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reload).not.toHaveBeenCalled();

  isOnline = true;
  document.dispatchEvent(new Event("visibilitychange"));
  expect(reload).toHaveBeenCalledTimes(1);
});

test("an address no page answers says it was not found", async () => {
  await openApp("/no-such-page");

  await screen.findByText("This page is not available");
});

test("a root that fails to load shows the recovery view with a way to try again", async () => {
  spyOn(console, "error").mockImplementation(() => undefined);
  spyOn(rootRoute.options, "beforeLoad").mockImplementation(async () => {
    throw new TypeError("The root could not load");
  });
  await openApp("/first");

  await screen.findByText("This page couldn’t be opened");
  screen.getByRole("button", { name: "Try again" });
});
