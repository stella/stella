import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";

GlobalRegistrator.register({
  settings: {
    enableJavaScriptEvaluation: true,
    // Only trusted, locally generated router hydration scripts execute here.
    suppressInsecureJavaScriptEnvironmentWarning: true,
  },
  url: "https://stella.test/",
});

const { hydrateRoot } = await import("react-dom/client");
const { waitFor } = await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  RouterProvider,
  Scripts,
} = await import("@tanstack/react-router");
const { attachRouterServerSsrUtils, bindSsrResponseToRequest } =
  await import("@tanstack/react-router/ssr/server");
const { hydrate } = await import("@tanstack/react-router/ssr/client");
const { renderSsrResponse } = await import("@/ssr-renderer");
const { HydrationMatchesProvider } =
  await import("@/routes/-hydration-matches");
const { framePendingView } = await import("@/routes/-pending-view.logic");
const { RootPendingComponent } = await import("@/routes/-root-pending");

afterAll(async () => {
  await unregisterDomEnvironment();
});

const MEMBER_PATH = "/member";
const AUTH_PATH = "/auth";

const MemberPending = framePendingView(() => (
  <p data-testid="member-pending" />
));
const AuthPending = framePendingView(() => <p data-testid="auth-pending" />);

/** Whether the page shows the element; React hides a replaced one in place. */
const shows = (testId: string): boolean => {
  const element = document.querySelector(`[data-testid="${testId}"]`);
  return (
    element !== null && element.closest('[style*="display: none"]') === null
  );
};

const leaveActEnvironment = () => {
  const previous: unknown = Reflect.get(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", false);
  return () => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previous);
  };
};

/** `guard` stands for the app root's: the browser alone runs it. */
const createTree = (guard: (pathname: string) => Promise<void>) => {
  const root = createRootRoute({
    ssr: () => false,
    beforeLoad: async ({ location }) => await guard(location.pathname),
    shellComponent: ({ children }) => (
      <html lang="en">
        <head />
        <body>
          <HydrationMatchesProvider>{children}</HydrationMatchesProvider>
          <Scripts />
        </body>
      </html>
    ),
    component: () => <Outlet />,
    pendingComponent: RootPendingComponent,
  });
  const member = createRoute({
    getParentRoute: () => root,
    path: MEMBER_PATH,
    staticData: { appFrame: APP_FRAME_SCOPE.member },
    component: () => <main />,
    pendingComponent: MemberPending,
  });
  const auth = createRoute({
    getParentRoute: () => root,
    path: AUTH_PATH,
    staticData: { appFrame: APP_FRAME_SCOPE.auth },
    component: () => <main />,
    pendingComponent: AuthPending,
  });
  return root.addChildren([member, auth]);
};

const renderOnServer = async () => {
  const server = createRouter({
    routeTree: createTree(async () => await Promise.resolve()),
    history: createMemoryHistory({ initialEntries: [MEMBER_PATH] }),
    isServer: true,
  });
  attachRouterServerSsrUtils({ router: server, manifest: undefined });
  await server.load();
  await server.serverSsr?.dehydrate({ signal: new AbortController().signal });
  const request = new Request(`https://stella.test${MEMBER_PATH}`);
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
  return await bindSsrResponseToRequest(
    server,
    rendered.value,
    request.signal,
  ).response.text();
};

test("a page that hydrates after a root redirect first draws what the server drew", async () => {
  const html = await renderOnServer();
  const parsed = new DOMParser().parseFromString(html, "text/html");
  // safe-html: markup this test rendered above from its own route tree.
  document.documentElement.innerHTML = parsed.documentElement.innerHTML;
  document.documentElement.lang = "en";
  expect(shows("member-pending")).toBe(true);
  // Markup set as HTML runs no scripts; run the router's hand-over apart.
  for (const [, source = ""] of html.matchAll(
    /<script[^>]*>([\s\S]*?)<\/script>/gu,
  )) {
    const script = document.createElement("script");
    script.textContent = source;
    document.head.append(script);
    script.remove();
  }

  const authGuard = Promise.withResolvers<undefined>();
  const browser = createRouter({
    routeTree: createTree(async (pathname) => {
      if (pathname === MEMBER_PATH) {
        redirect({ to: AUTH_PATH, replace: true, throw: true });
      }
      await authGuard.promise;
    }),
    history: createMemoryHistory({ initialEntries: [MEMBER_PATH] }),
  });
  await hydrate(browser);
  const errors: unknown[] = [];
  // Outside `act`, which would hydrate the page together with the document:
  // the guard has to redirect between the two.
  const restoreActEnvironment = leaveActEnvironment();
  const mounted = hydrateRoot(document, <RouterProvider router={browser} />, {
    onUncaughtError: (error) => {
      errors.push(error);
    },
    onRecoverableError: (error) => {
      errors.push(error);
    },
  });
  try {
    await waitFor(() => {
      expect(shows("auth-pending")).toBe(true);
    });
    expect(errors).toEqual([]);
    // React keeps the replaced page hidden until the new one is ready.
    expect(shows("member-pending")).toBe(false);

    authGuard.resolve(undefined);
    await waitFor(() => {
      expect(document.querySelector("main") === null).toBe(false);
      expect(document.querySelector('[role="status"]') === null).toBe(true);
    });
    expect(errors).toEqual([]);
  } finally {
    authGuard.resolve(undefined);
    mounted.unmount();
    restoreActEnvironment();
  }
});
