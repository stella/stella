import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { AnyRoute } from "@tanstack/react-router";
import { panic } from "better-result";
import { plugin } from "bun";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { memberSessionFor } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({
  settings: {
    enableJavaScriptEvaluation: true,
    // Only trusted, locally generated router hydration scripts execute here.
    suppressInsecureJavaScriptEnvironmentWarning: true,
  },
});

const { hydrateRoot } = await import("react-dom/client");
const { act, waitFor } = await import("@testing-library/react");
const { QueryClientProvider, useQuery } = await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} = await import("@tanstack/react-router");
const { setupRouterSsrQueryIntegration } =
  await import("@tanstack/react-router-ssr-query");
const { attachRouterServerSsrUtils, bindSsrResponseToRequest } =
  await import("@tanstack/react-router/ssr/server");
const { hydrate } = await import("@tanstack/react-router/ssr/client");
const { renderSsrResponse } = await import("./ssr-renderer");
const { detached } = await import("@/lib/detached");
const {
  createAppQueryClient,
  CriticalQueryTimeoutError,
  ensureRouteQueryData,
  prefetchRouteQuery,
  shouldDehydrateServerQuery,
} = await import("@/lib/react-query");

afterAll(async () => {
  await unregisterDomEnvironment();
});

type AppQueryClient = ReturnType<typeof createAppQueryClient>;

const DECISIONS_KEY = ["decisions", 1];
const SEARCH_UNAVAILABLE = "unavailable";

const createTree = (queryClient: AppQueryClient) => {
  const root = createRootRoute({
    component: () => (
      <html lang="en">
        <head />
        <body>
          <Outlet />
        </body>
      </html>
    ),
  });
  const cases = createRoute({
    getParentRoute: () => root,
    path: "/cases",
    // The case-law loader's shape: a read slower than its deadline is an
    // outage the loader turns into route state, and the timeout cancels it.
    loader: async () => {
      const read = await ensureRouteQueryData(
        queryClient,
        {
          queryKey: DECISIONS_KEY,
          queryFn: async () => await new Promise<never>(() => {}),
        },
        { timeoutMs: 10 },
      ).catch((error: unknown) => {
        if (CriticalQueryTimeoutError.is(error)) {
          return SEARCH_UNAVAILABLE;
        }
        throw error;
      });
      return { search: read };
    },
    component: () => <main />,
  });
  return root.addChildren([cases]);
};

const createAppRouter = (
  isServer: boolean,
  tree: (queryClient: AppQueryClient) => AnyRoute = createTree,
  path = "/cases",
) => {
  const queryClient = createAppQueryClient();
  const router = createRouter({
    routeTree: tree(queryClient),
    history: createMemoryHistory({ initialEntries: [path] }),
    isServer,
  });
  setupRouterSsrQueryIntegration({
    router,
    queryClient,
    wrapQueryClient: false,
    dehydrateOptions: { shouldDehydrateQuery: shouldDehydrateServerQuery },
  });
  return { queryClient, router };
};

test("a read the server gave up on does not reach the browser as an untyped error", async () => {
  const server = createAppRouter(true);
  attachRouterServerSsrUtils({ router: server.router, manifest: undefined });
  await server.router.load();
  expect(server.queryClient.getQueryState(DECISIONS_KEY)?.status).toBe("error");
  await server.router.serverSsr?.dehydrate({
    signal: new AbortController().signal,
  });
  const request = new Request("https://stella.test/cases");
  const rendered = await renderSsrResponse({
    request,
    rendererSignal: new AbortController().signal,
    router: server.router,
    responseHeaders: new Headers({ "Content-Type": "text/html" }),
    children: <RouterProvider router={server.router} />,
    reportError: (error) => {
      throw error;
    },
  });
  if (rendered.isErr()) {
    throw rendered.error;
  }
  const html = await bindSsrResponseToRequest(
    server.router,
    rendered.value,
    request.signal,
  ).response.text();
  expect(html).not.toContain("new Error(");

  for (const [, source = ""] of html.matchAll(
    /<script[^>]*>([\s\S]*?)<\/script>/gu,
  )) {
    const script = document.createElement("script");
    script.textContent = source;
    document.body.append(script);
  }
  const client = createAppRouter(false);
  await hydrate(client.router);

  const loaderData: unknown = client.router.state.matches.at(-1)?.loaderData;
  expect(loaderData).toEqual({
    search: SEARCH_UNAVAILABLE,
  });
  expect(client.queryClient.getQueryState(DECISIONS_KEY)).toBeUndefined();
});

test("router hydration keeps the server catalogue until client presentation applies the account and legacy cleanup", async () => {
  const { loadClientDocumentPresentation } =
    await import("@/i18n/document-presentation");
  const { selectLoadedLang, selectRenderedMessages, useI18nStore } =
    await import("@/i18n/i18n-store");
  const { seedLegacyBrowserStorage } =
    await import("@/lib/account/browser-storage.test-fixtures");
  const { legacyBrowserStorage } =
    await import("@/lib/account/browser-storage");
  const { defaultPresentationPrefs } =
    await import("@/lib/account/presentation-prefs/preferences");
  const { sessionOptions } = await import("@/lib/auth-query-options");
  const initialI18n = useI18nStore.getState();
  const legacyKey = "stella-i18n";
  const createPresentationTree = () => {
    const root = createRootRoute({
      component: () => (
        <html lang="en">
          <head />
          <body>
            <Outlet />
          </body>
        </html>
      ),
    });
    const index = createRoute({
      getParentRoute: () => root,
      path: "/",
      component: () => <main />,
    });
    return root.addChildren([index]);
  };
  const hydrationLocale = "en";
  const painted = {
    ...defaultPresentationPrefs,
    theme: "dark" as const,
    audienceHint: "member" as const,
  };
  const server = createRouter({
    routeTree: createPresentationTree(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: true,
    dehydrate: async () => ({
      locale: hydrationLocale,
      prefs: painted,
    }),
  });
  const queryClient = createAppQueryClient();
  setupRouterSsrQueryIntegration({
    router: server,
    queryClient,
    wrapQueryClient: false,
  });
  attachRouterServerSsrUtils({ router: server, manifest: undefined });
  try {
    await server.load();
    await server.serverSsr?.dehydrate({
      signal: new AbortController().signal,
    });
    const request = new Request("https://stella.test/");
    const rendered = await renderSsrResponse({
      request,
      rendererSignal: new AbortController().signal,
      router: server,
      responseHeaders: new Headers({ "Content-Type": "text/html" }),
      children: <RouterProvider router={server} />,
      reportError: (error) => {
        throw error;
      },
    });
    if (rendered.isErr()) {
      throw rendered.error;
    }
    const html = await bindSsrResponseToRequest(
      server,
      rendered.value,
      request.signal,
    ).response.text();
    for (const [, source = ""] of html.matchAll(
      /<script[^>]*>([\s\S]*?)<\/script>/gu,
    )) {
      const script = document.createElement("script");
      script.textContent = source;
      document.body.append(script);
    }
    seedLegacyBrowserStorage(
      legacyKey,
      JSON.stringify({ state: { lang: "cs" } }),
    );
    plugin({
      name: "vite-worker-url",
      setup(build) {
        build.onLoad({ filter: /\?worker&url$/u }, () => ({
          contents: 'export default "/worker.js";',
          loader: "js",
        }));
      },
    });
    const { getRouter } = await import("./router");
    const app = getRouter();
    const client = createRouter({
      routeTree: createPresentationTree(),
      history: createMemoryHistory({ initialEntries: ["/"] }),
      isServer: false,
      hydrate:
        app.options.hydrate ??
        panic("The application must hydrate its server snapshot"),
    });
    await hydrate(client);
    expect(app.options.context.presentationPrefs).toEqual(painted);
    const { initializeBrowserPresentationPrefs } =
      await import("@/lib/account/presentation-prefs/provider");
    const { createTestPresentationPrefsSync } =
      await import("@/lib/account/presentation-prefs/sync.test-fixtures");
    initializeBrowserPresentationPrefs(
      defaultPresentationPrefs,
      createTestPresentationPrefsSync(),
    );
    expect(selectLoadedLang(useI18nStore.getState())).toBe("en");
    expect(legacyBrowserStorage.getItem(legacyKey).unwrap()).not.toBeNull();

    queryClient.setQueryData(
      sessionOptions.queryKey,
      memberSessionFor({
        userId: "hydrated-member",
        locale: "de",
        sessionId: "hydrated-session",
      }),
    );
    await loadClientDocumentPresentation(queryClient);
    expect(selectLoadedLang(useI18nStore.getState())).toBe("de");
    expect(
      selectRenderedMessages(useI18nStore.getState()).common.legalDatabase,
    ).toBe("Rechtsdatenbank");
    expect(legacyBrowserStorage.getItem(legacyKey).unwrap()).toBeNull();
  } finally {
    legacyBrowserStorage.removeItem(legacyKey);
    queryClient.clear();
    await useI18nStore.getState().loadMessages(selectLoadedLang(initialI18n));
    useI18nStore.setState(initialI18n);
  }
});

const SHELF_KEY = ["statutes", "shelf", { country: "CZE" }];
const SHELF_TITLE = "Civil Code";
let inBrowser = false;
const shelfOptions = {
  queryKey: SHELF_KEY,
  // The server read never answers on its own: the server cancels it after
  // the payload has left, as a loader deadline or the render teardown does.
  queryFn: async () =>
    inBrowser ? [SHELF_TITLE] : await new Promise<never>(() => {}),
};

const Shelf = () => {
  const { data } = useQuery(shelfOptions);
  return <main>{data?.join(", ") ?? "Loading"}</main>;
};

const createShelfTree = (queryClient: AppQueryClient) => {
  const root = createRootRoute({
    component: () => (
      <html lang="en">
        <head />
        <body>
          <QueryClientProvider client={queryClient}>
            <Outlet />
          </QueryClientProvider>
        </body>
      </html>
    ),
  });
  const law = createRoute({
    getParentRoute: () => root,
    path: "/law",
    // A read that does not hold the page back: it starts on the server and
    // is still in flight when the payload is built.
    loader: () => {
      detached(
        prefetchRouteQuery(queryClient, shelfOptions, () => {}),
        "test.shelf-prefetch",
      );
      return null;
    },
    component: Shelf,
  });
  return root.addChildren([law]);
};

test("a read the server cancels after its payload left is fetched again by the browser", async () => {
  const server = createAppRouter(true, createShelfTree, "/law");
  attachRouterServerSsrUtils({ router: server.router, manifest: undefined });
  await server.router.load();
  expect(server.queryClient.getQueryState(SHELF_KEY)?.status).toBe("pending");
  await server.router.serverSsr?.dehydrate({
    signal: new AbortController().signal,
  });
  const request = new Request("https://stella.test/law");
  const rendered = await renderSsrResponse({
    request,
    rendererSignal: new AbortController().signal,
    router: server.router,
    responseHeaders: new Headers({ "Content-Type": "text/html" }),
    children: <RouterProvider router={server.router} />,
    reportError: (error) => {
      throw error;
    },
  });
  if (rendered.isErr()) {
    throw rendered.error;
  }
  const body = bindSsrResponseToRequest(
    server.router,
    rendered.value,
    request.signal,
  ).response.text();
  await server.queryClient.cancelQueries(
    { queryKey: SHELF_KEY },
    { revert: false },
  );
  const html = await body;
  expect(html).toContain("Loading");

  const parsed = new DOMParser().parseFromString(html, "text/html");
  // safe-html: Generated by React from the trusted JSX fixture above; no external input.
  document.documentElement.innerHTML = parsed.documentElement.innerHTML;
  document.documentElement.lang = parsed.documentElement.lang;
  // Parsed scripts are inert; reconnect fresh ones to run the router payload.
  for (const inert of document.querySelectorAll("script")) {
    const script = document.createElement("script");
    script.textContent = inert.textContent;
    inert.replaceWith(script);
  }
  inBrowser = true;
  const client = createAppRouter(false, createShelfTree, "/law");
  const browserErrors: unknown[] = [];
  const unsubscribe = client.queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "error") {
      browserErrors.push(event.action.error);
    }
  });
  await hydrate(client.router);
  const root = hydrateRoot(document, <RouterProvider router={client.router} />);
  try {
    await waitFor(() => {
      expect(document.querySelector("main")?.textContent).toBe(SHELF_TITLE);
    });
    expect(browserErrors).toEqual([]);
  } finally {
    unsubscribe();
    act(() => root.unmount());
  }
});
