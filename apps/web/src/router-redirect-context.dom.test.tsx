import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  settings: {
    enableJavaScriptEvaluation: true,
    // Only trusted, locally generated router hydration scripts execute here.
    suppressInsecureJavaScriptEnvironmentWarning: true,
  },
});

const { hydrateRoot } = await import("react-dom/client");
const { act, waitFor } = await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  RouterProvider,
  Scripts,
} = await import("@tanstack/react-router");
const { attachRouterServerSsrUtils, bindSsrResponseToRequest } =
  await import("@tanstack/react-router/ssr/server");
const { hydrate } = await import("@tanstack/router-core/ssr/client");
const { renderSsrResponse } = await import("./ssr-renderer");

afterAll(async () => {
  await unregisterDomEnvironment();
});

const ENTRY_PATH = "/";
const REDIRECT_PATH = "/auth";
const ROUTER_THEME = "router";
const LOADED_THEME = "loaded";

type RootContext = { theme: string };

type BrowserGates = {
  /** Holds the entry's beforeLoad until the hydrated page is presented. */
  entry: Promise<undefined>;
  /** Holds the redirect target's beforeLoad, keeping its lane pending. */
  target: Promise<undefined>;
};

const createTree = (
  options:
    | { environment: "server" }
    | {
        environment: "browser";
        gates: BrowserGates;
        shellThemes: unknown[];
      },
) => {
  const root = createRootRouteWithContext<RootContext>()({
    // The app root, like a member page's: the browser alone runs it.
    ssr: () => false,
    beforeLoad: async ({ location }) => {
      if (options.environment === "server") {
        return { theme: LOADED_THEME };
      }
      if (location.pathname === ENTRY_PATH) {
        await options.gates.entry;
        redirect({ to: REDIRECT_PATH, replace: true, throw: true });
      }
      await options.gates.target;
      return { theme: LOADED_THEME };
    },
    shellComponent: function shellComponent({
      children,
    }: {
      children: ReactNode;
    }) {
      const theme = root.useRouteContext({
        select: (context) => context.theme,
      });
      if (options.environment === "browser") {
        options.shellThemes.push(theme);
      }
      return (
        <html lang="en">
          <head />
          <body>
            {children}
            <Scripts />
          </body>
        </html>
      );
    },
    component: () => <Outlet />,
    pendingComponent: () => <main aria-busy="true" />,
  });
  const entry = createRoute({
    getParentRoute: () => root,
    path: ENTRY_PATH,
    component: () => <main />,
  });
  const target = createRoute({
    getParentRoute: () => root,
    path: REDIRECT_PATH,
    component: () => <main />,
  });
  return root.addChildren([entry, target]);
};

test("a root redirect after hydration presents the shell with the router context", async () => {
  const server = createRouter({
    routeTree: createTree({ environment: "server" }),
    history: createMemoryHistory({ initialEntries: [ENTRY_PATH] }),
    isServer: true,
    context: { theme: ROUTER_THEME },
  });
  attachRouterServerSsrUtils({ router: server, manifest: undefined });
  await server.load();
  await server.serverSsr?.dehydrate({ signal: new AbortController().signal });
  const request = new Request(`https://stella.test${ENTRY_PATH}`);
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

  const shellThemes: unknown[] = [];
  const entry = Promise.withResolvers<undefined>();
  const target = Promise.withResolvers<undefined>();
  const browser = createRouter({
    routeTree: createTree({
      environment: "browser",
      gates: { entry: entry.promise, target: target.promise },
      shellThemes,
    }),
    history: createMemoryHistory({ initialEntries: [ENTRY_PATH] }),
    context: { theme: ROUTER_THEME },
  });
  await hydrate(browser);
  const uncaught: unknown[] = [];
  await act(async () => {
    hydrateRoot(document, <RouterProvider router={browser} />, {
      onUncaughtError: (error) => uncaught.push(error),
      // The document holds only the router's scripts, not the server markup,
      // so React re-renders it on the client; that recovery is not under test.
      onRecoverableError: () => undefined,
    });
  });
  const presentedBeforeRedirect = shellThemes.length;
  expect(presentedBeforeRedirect).toBeGreaterThan(0);

  await act(async () => {
    entry.resolve(undefined);
    await waitFor(() => {
      expect(browser.state.location.pathname).toBe(REDIRECT_PATH);
      // The lane renders in a transition, after the location moves.
      expect(shellThemes.length).toBeGreaterThan(presentedBeforeRedirect);
    });
  });
  // The redirect's lane is presented while its root is still pending; it
  // must already extend the router context the root's type promises.
  expect(shellThemes).not.toContain(undefined);

  await act(async () => {
    target.resolve(undefined);
    await waitFor(() => {
      expect(browser.state.status).toBe("idle");
    });
  });
  expect(shellThemes.at(-1)).toBe(LOADED_THEME);
  expect(uncaught).toEqual([]);
});
