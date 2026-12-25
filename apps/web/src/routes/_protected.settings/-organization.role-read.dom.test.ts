import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { nextMacrotask } from "@stll/concurrency/event-loop";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

const GENERAL_PATH = "/settings/organization/general";
const MEMBERS_PATH = "/settings/organization/members";
const ROLE_REQUEST_PATH = "/api/auth/organization/get-active-member-role";

GlobalRegistrator.register({ url: `http://localhost:3000${GENERAL_PATH}` });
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

const { onlineManager } = await import("@tanstack/react-query");
const { createMemoryHistory, createRouter } =
  await import("@tanstack/react-router");
const { waitFor } = await import("@testing-library/dom");
const { defaultPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/preferences");
const { twoFactorRequirementOptions } =
  await import("@/lib/account/two-factor-requirement");
const { createAnalyticsValue } = await import("@/lib/analytics/provider");
const { createRouteErrorLifecycleController } =
  await import("@/lib/analytics/route-error-lifecycle");
// The role read imports the client lazily; load it before the read's deadline.
await import("@/lib/auth-client");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { createAppQueryClient } = await import("@/lib/react-query");
const { parseRouteSearch, stringifyRouteSearch } =
  await import("@/route-search-params");
const { WEB_ROUTE_TEMPLATES } = await import("@/route-templates.gen");
const { routeTree } = await import("@/routeTree.gen");

/** The routes that read the role on the way to an organization page. */
const ROLE_READING_ROUTE_IDS = new Set([
  "/_protected",
  "/_protected/settings/organization",
]);

type RouteOptionsSlot = {
  id: string;
  options: { beforeLoad?: unknown; loader?: unknown };
};

// The route objects are module singletons other test files also drive.
const originalRouteOptions = new Map<
  RouteOptionsSlot,
  RouteOptionsSlot["options"]
>();

afterEach(() => {
  for (const [route, { beforeLoad, loader }] of originalRouteOptions) {
    route.options.beforeLoad = beforeLoad;
    route.options.loader = loader;
  }
  originalRouteOptions.clear();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const createSignedInClient = () => {
  const queryClient = createAppQueryClient();
  queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  return queryClient;
};

/** The generated tree with only the role-reading guards left running. */
const createSettingsRouter = (
  queryClient: ReturnType<typeof createAppQueryClient>,
) => {
  const analyticsValue = createAnalyticsValue(WEB_ROUTE_TEMPLATES);
  const router = createRouter({
    context: {
      analyticsValue,
      presentationPrefs: defaultPresentationPrefs,
      queryClient,
      routeErrorLifecycle: createRouteErrorLifecycleController(
        analyticsValue.analytics,
      ),
    },
    history: createMemoryHistory({ initialEntries: [GENERAL_PATH] }),
    isServer: false,
    parseSearch: parseRouteSearch,
    routeTree,
    stringifySearch: stringifyRouteSearch,
  });
  const routes: RouteOptionsSlot[] = Object.values(router.routesById);
  for (const route of routes) {
    if (ROLE_READING_ROUTE_IDS.has(route.id)) {
      continue;
    }
    const { beforeLoad, loader } = route.options;
    originalRouteOptions.set(route, { beforeLoad, loader });
    route.options.beforeLoad = undefined;
    route.options.loader = undefined;
  }
  return router;
};

test.each([true, false])(
  "a role read (initially online=%s) interrupted by a dropped connection fails the settings navigation, and the next navigation reads it again",
  async (initiallyOnline) => {
    const startsAs = initiallyOnline ? "fetching" : "paused";
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    const wasOnline = onlineManager.isOnline();
    const firstRoleRequest = Promise.withResolvers<undefined>();
    const droppedConnection = Promise.withResolvers<Response>();
    let answerRole = async () => await droppedConnection.promise;
    let roleRequests = 0;
    const fetch = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async (input: Parameters<typeof globalThis.fetch>[0]) => {
          const { pathname } = new URL(
            input instanceof Request ? input.url : String(input),
          );
          if (pathname !== ROLE_REQUEST_PATH) {
            return Response.json({});
          }
          roleRequests += 1;
          firstRoleRequest.resolve(undefined);
          return await answerRole();
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
    );
    const queryClient = createSignedInClient();
    // Admitted without the role the endpoint can carry, so the role is cold.
    queryClient.setQueryData(
      twoFactorRequirementOptions({
        userId: MEMBER_SESSION.session.userId,
        organizationId: MEMBER_SESSION.session.activeOrganizationId,
      }).queryKey,
      {
        status: "not_required",
        professionalUse: {
          status: "accepted",
          statementVersion: "fixture",
          termsVersion: "fixture",
          acceptedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    );
    const router = createSettingsRouter(queryClient);
    const roleState = () => queryClient.getQueryState(roleOptions.queryKey);

    process.on("unhandledRejection", onUnhandled);
    // Mounted as its provider does, so a reconnect resumes paused reads.
    queryClient.mount();
    try {
      expect(roleState()).toBeUndefined();
      onlineManager.setOnline(initiallyOnline);

      // The guard's detached prefetch and the organization admission share this
      // read; the preload of a second settings page joins it in flight.
      const navigation = router.load();
      await waitFor(() => expect(roleState()?.fetchStatus).toBe(startsAs));
      const preload = Promise.allSettled([
        router.preloadRoute({ to: MEMBERS_PATH }),
      ]);
      await nextMacrotask();
      if (!initiallyOnline) {
        expect(roleRequests).toBe(0);
        onlineManager.setOnline(true);
      }
      await firstRoleRequest.promise;
      expect(roleRequests).toBe(1);

      droppedConnection.reject(new TypeError("Failed to fetch"));
      await Promise.all([navigation, preload]);
      // Unhandled rejections are reported once the microtasks have drained.
      await nextMacrotask();
      await nextMacrotask();

      expect(unhandled).toEqual([]);
      expect(roleState()).toMatchObject({
        data: undefined,
        fetchStatus: "idle",
        status: "error",
      });
      expect(router.state.location.pathname).toBe(GENERAL_PATH);
      expect(
        router.state.matches.some(({ status }) => status === "error"),
      ).toBe(true);

      answerRole = async () => Response.json({ role: "owner" });
      const requestsBeforeRecovery = roleRequests;
      await router.navigate({ to: MEMBERS_PATH });
      await router.load();

      expect(roleRequests).toBe(requestsBeforeRecovery + 1);
      expect(router.state.location.pathname).toBe(MEMBERS_PATH);
      expect(router.state.matches.map(({ status }) => status)).not.toContain(
        "error",
      );
      expect(queryClient.getQueryData(roleOptions.queryKey)).toBe("owner");

      // A second client shares no cache with the one that recovered.
      const independentClient = createSignedInClient();
      try {
        expect(await independentClient.query(roleOptions)).toBe("owner");
        expect(roleRequests).toBe(requestsBeforeRecovery + 2);
      } finally {
        independentClient.clear();
      }
      await nextMacrotask();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      onlineManager.setOnline(wasOnline);
      queryClient.unmount();
      queryClient.clear();
      fetch.mockRestore();
    }
  },
);
