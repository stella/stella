import { Suspense } from "react";
import type { ReactElement } from "react";

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import type { RouteComponent } from "@tanstack/react-router";
import { attachRouterServerSsrUtils } from "@tanstack/react-router/ssr/server";
import { plugin } from "bun";
import { expect, test } from "bun:test";

import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { createAnalyticsValue } from "@/lib/analytics/provider";
import { createRouteErrorLifecycleController } from "@/lib/analytics/route-error-lifecycle";
import { createAppQueryClient } from "@/lib/react-query";
import { WEB_ROUTE_TEMPLATES } from "@/route-templates.gen";
import { framePendingView } from "@/routes/-pending-view.logic";
import { LeafPendingView } from "@/routes/-route-pending-view";

import {
  createRouteSplitBehavior,
  delegatedPendingRouteIds,
} from "../route-code-splitting";
import { renderSsrResponse } from "./ssr-renderer";

const CASE_NUMBER = "27 Cdo 59/2022";
const ROUTE_FALLBACK = "Loading route";
const DECISIONS_FALLBACK = "Loading decisions";

test("server rendering finishes when a lazy route and its pending component load together", async () => {
  const module = Promise.withResolvers<{
    Page: () => ReactElement;
    Pending: () => ReactElement;
  }>();
  const Page = lazyRouteComponent(async () => await module.promise, "Page");
  const Pending = lazyRouteComponent(
    async () => await module.promise,
    "Pending",
  );
  const errors: unknown[] = [];
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: true,
  });
  attachRouterServerSsrUtils({ router, manifest: undefined });
  await router.load();
  await router.serverSsr?.dehydrate({ signal: new AbortController().signal });
  const rendered = await renderSsrResponse({
    request: new Request("https://stella.test/"),
    rendererSignal: AbortSignal.timeout(1000),
    router,
    responseHeaders: new Headers({
      "Content-Type": "text/html; charset=utf-8",
    }),
    children: (
      <html lang="en">
        <body>
          <Suspense fallback={<main>{ROUTE_FALLBACK}</main>}>
            <Suspense fallback={<Pending />}>
              <Page />
            </Suspense>
          </Suspense>
        </body>
      </html>
    ),
    reportError: (error) => {
      errors.push(error);
    },
  });
  expect(rendered.isOk()).toBe(true);
  if (rendered.isErr()) {
    throw rendered.error;
  }
  const html = rendered.value.response.text();
  module.resolve({
    Page: () => <main>{CASE_NUMBER}</main>,
    Pending: () => <main>{DECISIONS_FALLBACK}</main>,
  });

  const document = await html;
  expect(document).toContain(CASE_NUMBER);
  expect(document).toContain("</body></html>");
  expect(errors).toEqual([]);
  expect(router.serverSsr).toBeUndefined();
});

const NOT_FOUND = "No such page";
const PAGE_PENDING = "Loading page";

// Production builds load every route's pending view from its own chunk, so the
// router holds a wrapper that hides which component it is.
const splitPending = (pendingComponent: RouteComponent) =>
  lazyRouteComponent(
    async () => await Promise.resolve({ pendingComponent }),
    "pendingComponent",
  );

const delegated = await delegatedPendingRouteIds({ command: "serve" });
const splitBehavior = createRouteSplitBehavior(delegated);
// The layout's pending view as the build hands it to the router.
const builtLayoutPending = (routeId: string) =>
  splitBehavior({ routeId }) === undefined
    ? splitPending(LeafPendingView)
    : LeafPendingView;

const renderSplitLayouts = async (routeId: string, pathname: string) => {
  const chrome = Promise.withResolvers<{ Chrome: () => ReactElement }>();
  const Chrome = lazyRouteComponent(async () => await chrome.promise, "Chrome");
  const errors: unknown[] = [];
  const root = createRootRoute({
    shellComponent: ({ children }) => (
      <html lang="en">
        <body>{children}</body>
      </html>
    ),
  });
  const layout = createRoute({
    getParentRoute: () => root,
    path: "/section",
    component: () => (
      <>
        <Chrome />
        <Outlet />
      </>
    ),
    pendingComponent: builtLayoutPending(routeId),
  });
  const innerLayout = createRoute({
    getParentRoute: () => layout,
    path: "/inner",
    component: Outlet,
    pendingComponent: builtLayoutPending(routeId),
  });
  const page = createRoute({
    getParentRoute: () => innerLayout,
    path: "/",
    component: () => <main>{CASE_NUMBER}</main>,
    pendingComponent: splitPending(
      framePendingView(() => <p>{PAGE_PENDING}</p>),
    ),
  });
  const router = createRouter({
    routeTree: root.addChildren([
      layout.addChildren([innerLayout.addChildren([page])]),
    ]),
    history: createMemoryHistory({ initialEntries: [pathname] }),
    defaultNotFoundComponent: () => <main>{NOT_FOUND}</main>,
    isServer: true,
  });
  attachRouterServerSsrUtils({ router, manifest: undefined });
  await router.load();
  await router.serverSsr?.dehydrate({ signal: new AbortController().signal });
  const rendered = await renderSsrResponse({
    request: new Request(`https://stella.test${pathname}`),
    rendererSignal: AbortSignal.timeout(5000),
    router,
    responseHeaders: new Headers({
      "Content-Type": "text/html; charset=utf-8",
    }),
    children: <RouterProvider router={router} />,
    reportError: (error) => {
      errors.push(error);
    },
  });
  if (rendered.isErr()) {
    throw rendered.error;
  }
  const html = rendered.value.response.text();
  chrome.resolve({ Chrome: () => <nav /> });
  return { errors, html: await html, status: rendered.value.response.status };
};

type NamedRoute = { id: string; options: { pendingComponent?: unknown } };

// Nothing is split here, so the real tree still shows which component each
// route names; the build's decision has to agree with it on every route.
test("the build keeps exactly the layouts' delegated pending views unsplit", async () => {
  Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
  plugin({
    name: "worker-url",
    setup(build) {
      build.onLoad({ filter: /\?worker&url$/u }, () => ({
        contents: 'export default "/worker.js";',
        loader: "js",
      }));
    },
  });
  const { routeTree } = await import("@/routeTree.gen");
  const analyticsValue = createAnalyticsValue(WEB_ROUTE_TEMPLATES);
  const { routesById } = createRouter({
    context: {
      analyticsValue,
      queryClient: createAppQueryClient(),
      routeErrorLifecycle: createRouteErrorLifecycleController(
        analyticsValue.analytics,
      ),
      presentationPrefs: defaultPresentationPrefs,
    },
    routeTree,
    history: createMemoryHistory(),
  });
  const delegating = Object.values(routesById)
    .filter(
      ({ options }: NamedRoute) => options.pendingComponent === LeafPendingView,
    )
    .map(({ id }: NamedRoute) => id);
  expect(delegating).not.toBeEmpty();
  expect([...delegated].toSorted()).toEqual(delegating.toSorted());
});

for (const routeId of delegated) {
  for (const pathname of ["/section/none", "/section/inner/none"]) {
    test(`${pathname} matching no page of ${routeId} is a not-found document`, async () => {
      const { errors, html, status } = await renderSplitLayouts(
        routeId,
        pathname,
      );
      expect(errors).toEqual([]);
      expect(status).toBe(404);
      expect(html).toContain(NOT_FOUND);
      expect(html).toContain("</body></html>");
    });
  }

  test(`${routeId} still shows its page's own pending view`, async () => {
    const { errors, html, status } = await renderSplitLayouts(
      routeId,
      "/section/inner",
    );
    expect(errors).toEqual([]);
    expect(status).toBe(200);
    expect(html).toContain(PAGE_PENDING);
    expect(html).toContain(CASE_NUMBER);
  });
}
