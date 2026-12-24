import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import { IDEMPOTENCY_IN_PROGRESS_CODE } from "@stll/api-contract";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
const nativeSetImmediate = globalThis.setImmediate;

type Answer = () => Response;
const lostReply: Answer = () => {
  throw new TypeError("Copy reply lost");
};
const stillRunning: Answer = () =>
  Response.json(
    {
      code: IDEMPOTENCY_IN_PROGRESS_CODE,
      message: "This request is still in progress.",
    },
    { status: 409 },
  );
const copied: Answer = () => Response.json({ workspaceId: "matter-copy" });
const answers: Answer[] = [lostReply, stillRunning, copied];
const keys: (string | null)[] = [];
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).pathname.endsWith("/matter-one/duplicate")) {
      keys.push(request.headers.get("Idempotency-Key"));
      return (answers.shift() ?? copied)();
    }
    return Response.json({ message: "No session" }, { status: 401 });
  },
  { preconnect: () => undefined },
);

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { workspacesKeys } = await import("@/lib/workspaces/queries");
const { MatterMetadataPanel } = await import("./matter-metadata-sheet");

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
  },
});
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  cleanup();
  restoreRealTimers();
  mock.restore();
});
afterAll(async () => {
  queryClient.clear();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

/** Lets the page take in what has arrived, then moves the clock on. */
const settle = async (waitMs = 0) => {
  await act(async () => {
    for (const passMs of [0, waitMs, 0, 0]) {
      await new Promise<void>((resolve) => {
        nativeSetImmediate(resolve);
      });
      jest.advanceTimersByTime(passMs);
    }
  });
};

test("a matter copy that outlasts its request is awaited under one key and opens the first copy", async () => {
  queryClient.setQueryData(roleOptions.queryKey, "owner");
  queryClient.setQueryData(workspacesKeys.byId("matter-one"), {
    client: null,
    leadUserId: null,
    name: "Lease",
    reference: "L-1",
    stampedVersionCount: 0,
    visibility: "all_members",
  });
  const rootRoute = router.createRootRoute();
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: rootRoute.addChildren([
      router.createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        component: () => <MatterMetadataPanel workspaceId="matter-one" />,
      }),
      router.createRoute({
        getParentRoute: () => rootRoute,
        path: "/workspaces/$workspaceId",
        component: () => null,
      }),
    ]),
  });
  const added = spyOn(stellaToast, "add");
  const updated = spyOn(stellaToast, "update");
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: "test-org",
          email: "member@example.test",
          id: "member",
          image: null,
          name: "Member",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TooltipProvider>
            <router.RouterProvider router={appRouter} />
          </TooltipProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );

  await settle();
  fireEvent.click(screen.getByText(messages.workspaces.duplicateWithContent));
  await settle();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.duplicate }),
  );
  await settle(1000);
  await settle(2000);
  expect(added).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "loading",
      description: messages.workspaces.duplicatingWorkspaceDescription,
    }),
  );
  expect(appRouter.state.location.pathname).toBe("/workspaces/matter-copy");

  expect(keys).toHaveLength(3);
  expect(keys.at(0)).toBeString();
  expect(new Set(keys).size).toBe(1);
  // One notice from start to finish, and none of them a failure.
  expect(added).toHaveBeenCalledTimes(1);
  expect(updated).toHaveBeenCalledTimes(1);
  expect(updated.mock.calls.at(0)?.[1]).toMatchObject({ type: "success" });
});
