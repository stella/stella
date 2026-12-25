import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { AnyRoute } from "@tanstack/react-router";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import path from "node:path";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { regExpEscape } from "@stll/text-normalize";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

import { webRedirects, webScreens } from "../../e2e/core/screens";

// Every page that only sends its visitor on, from the route files: a new one
// joins by itself. The journey list asks no journey of them (`redirectScreensOf`),
// so this test owes each its start, its target, and that it saves nothing.

GlobalRegistrator.register({ url: "https://app.example.test" });
Object.assign(import.meta.env, { VITE_API_URL: "https://api.example.test" });

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { sessionOptions } = await import("@/lib/auth-query-options");

const PARAMETER = "one";
const redirects = [...webRedirects()].map(([start, file]) => ({ start, file }));
const screens = webScreens();

const requests: string[] = [];

beforeEach(() => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        return Response.json([{ id: "first-view", layout: { type: "table" } }]);
      },
      { preconnect: () => undefined },
    ),
  );
});
afterEach(() => {
  cleanup();
  mock.restore();
  requests.length = 0;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const isRoute = (value: unknown): value is AnyRoute =>
  typeof value === "object" &&
  value !== null &&
  "update" in value &&
  "options" in value;

const redirectRouteOf = async (file: string) => {
  const module: unknown = await import(path.join(import.meta.dirname, file));
  const route =
    typeof module === "object" && module !== null && "Route" in module
      ? module.Route
      : undefined;
  if (!isRoute(route)) {
    throw new TypeError(`${file} exports no route`);
  }
  const target: unknown = Reflect.get(
    route.options.component ?? {},
    "redirectTarget",
  );
  if (typeof target !== "string") {
    throw new TypeError(`${file} names no target`);
  }
  return { route, target };
};

type OpenRedirectOptions = {
  start: string;
  route: AnyRoute;
  session: typeof MEMBER_SESSION | null;
};

/** Opens `start` with only its own route mounted; returns where it ends. */
const openRedirect = async ({ start, route, session }: OpenRedirectOptions) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(sessionOptions.queryKey, session);
  const root = router.createRootRoute();
  // What the generated route tree gives a file route.
  Object.assign(route.options, {
    id: start,
    path: start,
    getParentRoute: () => root,
  });
  const elsewhere = router.createRoute({
    getParentRoute: () => root,
    path: "$",
    component: () => null,
  });
  const from = start.replaceAll(/\$\w+/gu, () => PARAMETER);
  const app = router.createRouter({
    context: { queryClient: client },
    history: router.createMemoryHistory({ initialEntries: [from] }),
    routeTree: root.addChildren([route, elsewhere]),
    isServer: false,
  });
  await act(async () => {
    await app.load();
    render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <router.RouterProvider router={app} />
        </IntlProvider>
      </QueryClientProvider>,
    );
  });
  await waitFor(() => {
    expect(app.state.location.pathname).not.toBe(from);
  });
  return app.state.location.pathname;
};

/** The address a target names, with a made-up value for each new parameter. */
const addressPattern = (start: string, target: string) =>
  new RegExp(
    `^${target
      .split("/")
      .map((segment) => {
        if (!segment.startsWith("$")) {
          return regExpEscape(segment);
        }
        return start.split("/").includes(segment) ? PARAMETER : "[^/]+";
      })
      .join("/")}$`,
    "u",
  );

test("the route files hold the redirects", () => {
  expect(redirects.map(({ start }) => start)).toEqual(
    expect.arrayContaining(["/", "/admin", "/chat/new", "/settings"]),
  );
});

test.each(redirects)(
  "$start sends its visitor to the page it names",
  async ({ start, file }) => {
    const { route, target } = await redirectRouteOf(file);
    expect(screens.has(target)).toBe(true);
    expect(target).not.toBe(start);
    const end = await openRedirect({ start, route, session: MEMBER_SESSION });
    expect(end).toMatch(addressPattern(start, target));
    expect(requests.filter((request) => !request.startsWith("GET "))).toEqual(
      [],
    );
  },
);

test("the root sends a visitor without a session to sign in", async () => {
  const { route } = await redirectRouteOf("index.tsx");
  expect(await openRedirect({ start: "/", route, session: null })).toBe(
    "/auth",
  );
});
