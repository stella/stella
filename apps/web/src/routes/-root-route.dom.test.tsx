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
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { notifyManager } = await import("@tanstack/react-query");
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
const { createAppQueryClient } = await import("@/lib/react-query");
const { Route: rootRoute } = await import("@/routes/__root");
const { Route: protectedRoute } = await import("@/routes/_protected");

initializeBrowserPresentationPrefs(
  defaultPresentationPrefs,
  createTestPresentationPrefsSync(),
);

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
  const versionAnswer = Promise.withResolvers<undefined>();
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
        window.location.origin,
      );
      if (pathname === "/health") {
        healthReads += 1;
        await versionAnswer.promise;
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
    healthReads: () => healthReads,
    /** The server answers, and the page has taken its version in. */
    answerVersion: async () => {
      await act(async () => {
        versionAnswer.resolve(undefined);
        await queryClient.query({
          queryKey: ["api-version-check"],
          staleTime: Number.POSITIVE_INFINITY,
        });
        // The page hears of an answer in the query client's next round.
        const heard = Promise.withResolvers<undefined>();
        notifyManager.schedule(() => heard.resolve(undefined));
        await heard.promise;
      });
    },
    openNextPage: async () => {
      await act(async () => {
        await router.navigate({ href: "/next" });
      });
      await screen.findByText(NEXT_PAGE);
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
    await waitFor(() => expect(app.healthReads()).toBe(1));
    await app.answerVersion();
    expect(reload).not.toHaveBeenCalled();

    // The next page has no reporter of its own: the root remembers.
    await app.openNextPage();

    expect(reload).toHaveBeenCalledTimes(reloads);
  },
);

test("an address no page answers says it was not found", async () => {
  await openApp("/no-such-page");

  await screen.findByText("We could not find what you requested.");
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
