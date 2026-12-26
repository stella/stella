import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { createMemoryHistory, createRouter } from "@tanstack/react-router";
import { plugin } from "bun";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { defaultPresentationPrefs } from "@/lib/account/presentation-prefs/preferences";
import { createAnalyticsValue } from "@/lib/analytics/provider";
import { createRouteErrorLifecycleController } from "@/lib/analytics/route-error-lifecycle";
import { createAppQueryClient } from "@/lib/react-query";
import { parseRouteSearch, stringifyRouteSearch } from "@/route-search-params";
import { WEB_ROUTE_TEMPLATES } from "@/route-templates.gen";
import { MOVED_SETTINGS } from "@/routes/-moved-settings.logic";
import {
  movedSettingsSearchSchema,
  organizationSettingsDestination,
} from "@/routes/-organization-settings-route";

const EMPTY_SEARCH = {};
/** The route fields this test reads or clears before navigating. */
type StrippableRoute = {
  id: string;
  options: { beforeLoad?: unknown; loader?: unknown };
};

GlobalRegistrator.register({ url: "http://localhost:3000" });
afterAll(async () => await unregisterDomEnvironment());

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

// The route objects are module singletons other test files also drive, so
// every option switched off here is put back after each test.
type RouteOptionsSlot = {
  options: { beforeLoad?: unknown; loader?: unknown };
};
const originalRouteOptions = new Map<
  RouteOptionsSlot,
  { beforeLoad: unknown; loader: unknown }
>();
afterEach(() => {
  for (const [route, { beforeLoad, loader }] of originalRouteOptions) {
    route.options.beforeLoad = beforeLoad;
    route.options.loader = loader;
  }
  originalRouteOptions.clear();
});

// The layout answers for every page under it; the others answer themselves.
const REDIRECTING_ROUTE_IDS: ReadonlySet<string> = new Set([
  ...Object.keys(MOVED_SETTINGS).map((address) =>
    // That address is the index page's; its layout only checks the role.
    address === "/settings/organization"
      ? "/_protected/settings/organization/"
      : `/_protected${address}`,
  ),
]);

const createTestRouter = (from: string) => {
  const analyticsValue = createAnalyticsValue(WEB_ROUTE_TEMPLATES);
  const router = createRouter({
    context: {
      analyticsValue,
      queryClient: createAppQueryClient(),
      routeErrorLifecycle: createRouteErrorLifecycleController(
        analyticsValue.analytics,
      ),
      presentationPrefs: defaultPresentationPrefs,
    },
    history: createMemoryHistory({ initialEntries: [from] }),
    parseSearch: parseRouteSearch,
    routeTree,
    stringifySearch: stringifyRouteSearch,
  });

  const routes: StrippableRoute[] = Object.values(router.routesById);
  for (const route of routes) {
    if (!originalRouteOptions.has(route)) {
      const { beforeLoad, loader } = route.options;
      originalRouteOptions.set(route, { beforeLoad, loader });
    }
    if (!REDIRECTING_ROUTE_IDS.has(route.id)) {
      route.options.beforeLoad = undefined;
    }
    route.options.loader = undefined;
  }

  return router;
};

test("the organization and legacy roots resolve to General", () => {
  for (const pathname of [
    "/settings/organization",
    "/settings/organization/",
    "/admin",
    "/admin/",
  ]) {
    expect(organizationSettingsDestination(pathname, EMPTY_SEARCH)).toEqual({
      to: "/settings/organization/general",
      search: EMPTY_SEARCH,
      hash: "",
    });
  }
});

test("the list of moved addresses holds every administration route", () => {
  const adminAddresses = Object.keys(createTestRouter("/admin").routesById)
    .filter((routeId) => routeId.startsWith("/_protected/admin/"))
    .map((routeId) => routeId.replace("/_protected", "").replace(/\/$/u, ""));
  expect(adminAddresses.length).toBeGreaterThan(1);
  expect(Object.keys(MOVED_SETTINGS)).toEqual(
    expect.arrayContaining(adminAddresses),
  );
});

test.each(Object.entries(MOVED_SETTINGS))(
  "%s opens where its page went",
  async (address, moved) => {
    const router = createTestRouter(address);
    await router.load();
    expect(router.state.location.pathname).toBe(moved.to);
    expect(router.state.location.hash).toBe(
      "setting" in moved ? moved.setting : "",
    );
  },
);

// Whatever a page reads from its address, an old address of it hands over.
const CARRIED =
  "?q=alice&slug=krs&kind=mcp&setup=picker&step=2&connection=sso_abcd";

test.each(Object.entries(MOVED_SETTINGS))(
  "%s hands over what its page reads from the address",
  async (address, moved) => {
    const searchOnArrival = async (from: string) => {
      const router = createTestRouter(`${from}${CARRIED}`);
      await router.load();
      expect(router.state.location.pathname).toBe(moved.to);
      return router.state.matches.at(-1)?.search;
    };
    expect(await searchOnArrival(address)).toEqual(
      await searchOnArrival(moved.to),
    );
  },
);

/** The names a route's own search schema reads. */
const searchFieldsOf = (options: unknown): string[] => {
  if (
    typeof options !== "object" ||
    options === null ||
    !("validateSearch" in options)
  ) {
    return [];
  }
  const { validateSearch } = options;
  return typeof validateSearch === "object" &&
    validateSearch !== null &&
    "entries" in validateSearch
    ? Object.keys(validateSearch.entries ?? {})
    : [];
};

test("an old address hands over every field a page it leads to reads", () => {
  const targets = new Set<string>(
    Object.values(MOVED_SETTINGS).map(({ to }) => to),
  );
  const read = Object.values(createTestRouter("/admin").routesById)
    .filter(({ fullPath }) => targets.has(fullPath))
    .flatMap(({ options }) => searchFieldsOf(options));
  expect(read).toContain("slug");
  expect(Object.keys(movedSettingsSearchSchema.entries)).toEqual(
    expect.arrayContaining(read),
  );
});

test("an old address of the tools opens the tool it names", async () => {
  const router = createTestRouter("/settings/organization/catalogue?slug=krs");
  await router.load();
  expect(router.state.location.search).toEqual({ slug: "krs" });
});

test("legacy member search is forwarded with its matching section", () => {
  expect(
    organizationSettingsDestination("/admin/members", { q: "alice" }),
  ).toEqual({
    to: "/settings/organization/members",
    search: { q: "alice" },
    hash: "",
  });
});

test.each([
  ["/settings/organization", "/settings/organization/general", {}],
  ["/settings/organization/", "/settings/organization/general", {}],
  ["/admin", "/settings/organization/general", {}],
  ["/admin/", "/settings/organization/general", {}],
  ["/admin/members?q=alice", "/settings/organization/members", { q: "alice" }],
])(
  "the route tree redirects %s and preserves its search",
  async (from, pathname, search) => {
    const router = createTestRouter(from);

    await router.load();

    expect(router.state.location.pathname).toBe(pathname);
    expect(router.state.location.search).toEqual(search);
  },
);
