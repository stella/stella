import { Suspense } from "react";
import type { ReactElement } from "react";

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  notFound,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import type { RouteComponent } from "@tanstack/react-router";
import { attachRouterServerSsrUtils } from "@tanstack/react-router/ssr/server";
import { panic } from "better-result";
import { plugin } from "bun";
import { expect, test } from "bun:test";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { TimeoutError } from "@stll/concurrency/with-timeout";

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
import {
  FAILED_PAGE_VIEWS_WAIT_MS,
  FailedPageViewsError,
} from "./ssr-failed-page-views";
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

const FRAME = "Frame around the page";
const FRAME_PENDING = "Loading frame";
const FAILED = "This page did not load";
// React sends a page this long after its loading view instead of in its place.
const LONG_TEXT = "Rozhodnutí soudu ".repeat(40);

type PageFailure = {
  page: string;
  status: number;
  text: string;
  fail: () => never;
};

const FAILURES: PageFailure[] = [
  {
    page: "a not-found page",
    status: 404,
    text: NOT_FOUND,
    fail: () => {
      throw notFound();
    },
  },
  {
    page: "an error page",
    status: 500,
    text: FAILED,
    fail: () => panic("The page's read failed"),
  },
];

type RenderFailedPageOptions = {
  failure: PageFailure | null;
  failsAt: "layout" | "page";
  /** How the page's loading view loads. */
  pendingView: "loads" | "fails" | "never loads";
  scheduleTimeout?: ScheduleTimeout;
};

/** One page under a layout, in a new router: the first request of a server. */
const renderFailedPage = async ({
  failure,
  failsAt,
  pendingView,
  scheduleTimeout,
}: RenderFailedPageOptions) => {
  // The document is streamed in three steps: the frame, then the page, then
  // whatever is left. A loading view first asked for while rendering is slower
  // than its page and arrives with the last step.
  const frame = Promise.withResolvers<{ Frame: () => ReactElement }>();
  let isRendering = false;
  const Frame = lazyRouteComponent(async () => {
    // Nothing asks for the frame before the document renders.
    isRendering = true;
    return await frame.promise;
  }, "Frame");
  const body = Promise.withResolvers<{ Body: RouteComponent }>();
  const Body = lazyRouteComponent(async () => await body.promise, "Body");
  const pageSent = Promise.withResolvers<undefined>();
  const loadPendingView = async () => {
    if (pendingView === "never loads") {
      return await Promise.withResolvers<never>().promise;
    }
    if (isRendering) {
      await pageSent.promise;
    }
    if (pendingView === "fails") {
      throw new TypeError("Failed to load the module");
    }
    return {
      pendingComponent: framePendingView(() => <p>{PAGE_PENDING}</p>),
    };
  };
  const root = createRootRoute({
    shellComponent: ({ children }) => (
      <html lang="en">
        <body>{children}</body>
      </html>
    ),
    component: () => (
      <Suspense fallback={<p>{FRAME_PENDING}</p>}>
        <Frame />
        <Outlet />
      </Suspense>
    ),
  });
  const layout = createRoute({
    getParentRoute: () => root,
    path: "/section",
    loader: () => (failsAt === "layout" ? failure?.fail() : undefined),
    component: Outlet,
    pendingComponent: LeafPendingView,
  });
  const page = createRoute({
    getParentRoute: () => layout,
    path: "/page",
    loader: () => (failsAt === "page" ? failure?.fail() : undefined),
    component: () => <Body />,
    pendingComponent: lazyRouteComponent(loadPendingView, "pendingComponent"),
  });
  const router = createRouter({
    routeTree: root.addChildren([layout.addChildren([page])]),
    history: createMemoryHistory({ initialEntries: ["/section/page"] }),
    defaultNotFoundComponent: () => <Body />,
    defaultErrorComponent: () => <Body />,
    isServer: true,
  });
  attachRouterServerSsrUtils({ router, manifest: undefined });
  await router.load();
  await router.serverSsr?.dehydrate({ signal: new AbortController().signal });
  const errors: unknown[] = [];
  const rendered = await renderSsrResponse({
    request: new Request("https://stella.test/section/page"),
    rendererSignal: new AbortController().signal,
    router,
    responseHeaders: new Headers({
      "Content-Type": "text/html; charset=utf-8",
    }),
    children: <RouterProvider router={router} />,
    reportError: (error) => {
      errors.push(error);
    },
    scheduleTimeout,
  });
  if (rendered.isErr()) {
    throw rendered.error;
  }
  const { response } = rendered.value;
  const chunks = response.body ?? panic("The page has no body");
  const reader = chunks.pipeThrough(new TextDecoderStream()).getReader();
  let html = "";
  const readUntil = async (part: string) => {
    while (!html.includes(part)) {
      const { done, value } = await reader.read();
      if (done) {
        return;
      }
      html += value;
    }
  };
  const text = failure?.text ?? CASE_NUMBER;
  frame.resolve({ Frame: () => <nav>{FRAME}</nav> });
  await readUntil(FRAME);
  body.resolve({ Body: () => <main>{text + LONG_TEXT}</main> });
  await readUntil(text);
  pageSent.resolve(undefined);
  await readUntil("</html>");
  // What every other request renders the page with.
  const sharedPendingView = page.options.pendingComponent;
  return { errors, html, sharedPendingView, status: response.status };
};

/**
 * The parts of loading views that arrive after the page has replaced them:
 * `$RC` puts a page in place of its loading view, `$RS` fills in a part.
 */
const lateLoadingViews = (html: string): string[] =>
  [...html.matchAll(/\$RS\("S:(\w+)","P:\w+"\)/gu)].flatMap(
    ({ 1: part = "", index }) => {
      const upToPart = html.slice(0, html.indexOf(`<template id="P:${part}"`));
      const boundary = upToPart.lastIndexOf('<template id="B:');
      if (boundary < upToPart.lastIndexOf("<!--/$-->")) {
        return [];
      }
      const id =
        /^<template id="(B:\w+)"/u.exec(upToPart.slice(boundary))?.at(1) ??
        panic(`P:${part} stands in no loading view`);
      const replaced = html.indexOf(`$RC("${id}"`);
      return replaced !== -1 && replaced < index ? [`P:${part} in ${id}`] : [];
    },
  );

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

const expectCompleteLoadingView = async (
  failure: PageFailure,
  failsAt: "layout" | "page",
) => {
  const { errors, html, status } = await renderFailedPage({
    failure,
    failsAt,
    pendingView: "loads",
  });
  expect(errors).toEqual([]);
  expect(status).toBe(failure.status);
  expect(html).toContain(failure.text);
  expect(html).toContain(PAGE_PENDING);
  // The frame always arrives as a part of its own.
  expect(html).toContain('$RS("S:');
  expect(lateLoadingViews(html)).toEqual([]);
  expect(html).toContain("</body></html>");
};

for (const failure of FAILURES) {
  test(`${failure.page} is sent with its loading view complete`, async () => {
    await expectCompleteLoadingView(failure, "page");
  });

  test(`${failure.page} of a layout is sent with its page's loading view complete`, async () => {
    await expectCompleteLoadingView(failure, "layout");
  });

  test(`${failure.page} is sent without a loading view that fails to load`, async () => {
    const { errors, html, sharedPendingView, status } = await renderFailedPage({
      failure,
      failsAt: "page",
      pendingView: "fails",
    });
    expect(errors).toEqual([expect.any(FailedPageViewsError)]);
    expect(errors).toMatchObject([{ cause: undefined }]);
    expect(status).toBe(failure.status);
    expect(html).toContain(failure.text);
    expect(lateLoadingViews(html)).toEqual([]);
    expect(html).toContain("</body></html>");
    expect(sharedPendingView).toBeDefined();
  });

  test(`${failure.page} is sent without a loading view that never loads`, async () => {
    const waits: number[] = [];
    const { errors, html, sharedPendingView, status } = await renderFailedPage({
      failure,
      failsAt: "page",
      pendingView: "never loads",
      scheduleTimeout: (callback, delayMs) => {
        waits.push(delayMs);
        queueMicrotask(callback);
        return () => undefined;
      },
    });
    expect(waits).toEqual([FAILED_PAGE_VIEWS_WAIT_MS]);
    expect(errors).toEqual([expect.any(FailedPageViewsError)]);
    expect(errors).toMatchObject([{ cause: expect.any(TimeoutError) }]);
    expect(status).toBe(failure.status);
    expect(html).toContain(failure.text);
    expect(lateLoadingViews(html)).toEqual([]);
    expect(html).toContain("</body></html>");
    expect(sharedPendingView).toBeDefined();
  });
}

test("a page that loads waits for nothing more", async () => {
  const waits: number[] = [];
  const { errors, html, status } = await renderFailedPage({
    failure: null,
    failsAt: "page",
    pendingView: "loads",
    scheduleTimeout: (_callback, delayMs) => {
      waits.push(delayMs);
      return () => undefined;
    },
  });
  expect(waits).toEqual([]);
  expect(errors).toEqual([]);
  expect(status).toBe(200);
  expect(html).toContain(CASE_NUMBER);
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
