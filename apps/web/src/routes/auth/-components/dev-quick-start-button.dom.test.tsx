import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { DevQuickStartAttempt } from "./dev-quick-start.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/auth/organization" });
const originalFetch = globalThis.fetch;
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { ToastProvider } = await import("@stll/ui/toast");
const { PROFESSIONAL_USE_STATEMENT_VERSION } =
  await import("@stll/api-contract/professional-use");
const { DEV_QUICK_START_STORAGE } =
  await import("@stll/api-contract/browser-storage");
const { deviceStorage } = await import("@/lib/account/browser-storage");
const { devQuickStartRuntime } = await import("./dev-quick-start-runtime");
const { DevQuickStartContinuation } = await import("./dev-quick-start-button");

afterEach(() => {
  cleanup();
  mock.restore();
  deviceStorage("session").removeItem(DEV_QUICK_START_STORAGE.key);
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const IDENTITY = {
  email: "dev-quick-start@stella.dev",
  organizationName: "Harvey LAB 89ABCDEF",
  organizationSlug: "dev-quick-start-89abcdef",
  selectionSeed: "seed-1",
};
const SIGNED_IN = {
  completedPhase: "authenticate",
  identity: IDENTITY,
  organizationId: null,
} as const satisfies DevQuickStartAttempt;
const ORGANIZATION_READY = {
  completedPhase: "organization",
  identity: IDENTITY,
  organizationId: "org-1",
} as const satisfies DevQuickStartAttempt;

const STATEMENT = "/v1/me/professional-use";
const IMPORT = "/v1/dev/seed-firm-knowledge";
const ORGANIZATIONS = "/v1/organizations";

/** Continues `attempt` on the organization page against a fake API. */
const continueQuickStart = (
  attempt: DevQuickStartAttempt,
  refusals: Readonly<Record<string, Response>> = {},
) => {
  const pendingRefusals = new Map(Object.entries(refusals));
  const requests: { body: unknown; method: string; path: string }[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      const text = await request.text();
      requests.push({
        body: text === "" ? undefined : JSON.parse(text),
        method: request.method,
        path,
      });
      const refusal = pendingRefusals.get(path);
      if (refusal !== undefined) {
        pendingRefusals.delete(path);
        return refusal;
      }
      if (path === ORGANIZATIONS) {
        return Response.json({ organizationId: "org-1" });
      }
      if (path.endsWith("/organization/list")) {
        return Response.json([]);
      }
      if (path.endsWith("/get-session")) {
        return Response.json(null);
      }
      return Response.json({ status: true });
    },
    { preconnect: originalFetch.preconnect },
  );
  devQuickStartRuntime.setAttempt(attempt);
  const opened = spyOn(window.location, "assign").mockImplementation(
    () => undefined,
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
  });
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <RouterContextProvider router={router}>
        <ToastProvider closeLabel="Close">
          <DevQuickStartContinuation redirectTo="/workspaces" />
        </ToastProvider>
      </RouterContextProvider>
    </QueryClientProvider>,
  );
  return {
    opened,
    requests,
    sent: (path: string) => requests.filter((request) => request.path === path),
    view,
  };
};

test.each([
  { from: "a fresh sign-in", attempt: SIGNED_IN, organizationsCreated: 1 },
  {
    from: "an attempt whose organization exists",
    attempt: ORGANIZATION_READY,
    organizationsCreated: 0,
  },
])(
  "from $from, the statement is accepted before three matters are imported once",
  async ({ attempt, organizationsCreated }) => {
    const { opened, requests, sent } = continueQuickStart(attempt);

    await waitFor(() => expect(opened).toHaveBeenCalledWith("/workspaces"));

    expect(sent(ORGANIZATIONS)).toHaveLength(organizationsCreated);
    expect(
      requests.filter(({ path }) => path === STATEMENT || path === IMPORT),
    ).toEqual([
      {
        body: { statementVersion: PROFESSIONAL_USE_STATEMENT_VERSION },
        method: "POST",
        path: STATEMENT,
      },
      {
        body: {
          incompleteMatterMode: "replace",
          matters: 3,
          organizationId: "org-1",
          selectionSeed: "seed-1",
        },
        method: "POST",
        path: IMPORT,
      },
    ]);
  },
);

test.each([
  {
    refused: STATEMENT,
    status: 403,
    message:
      "The professional-use statement could not be accepted. (403: You do not have permission to do this.)",
    importsSent: 0,
  },
  {
    refused: IMPORT,
    status: 409,
    message:
      "An import is already running. Wait for it to finish and try again. (409: The request conflicts with the current state.)",
    importsSent: 1,
  },
  {
    refused: IMPORT,
    status: 500,
    message:
      "The Harvey LAB import could not start. (500: The server could not complete the request. Please try again.)",
    importsSent: 1,
  },
])(
  "a $status from $refused says what was refused and why, and starting again continues in the same organization",
  async ({ refused, status, message, importsSent }) => {
    const { opened, sent, view } = continueQuickStart(SIGNED_IN, {
      [refused]: Response.json({ message: "Refused" }, { status }),
    });

    await view.findByText(message);
    expect(opened).not.toHaveBeenCalled();
    expect(sent(IMPORT)).toHaveLength(importsSent);

    fireEvent.click(
      await view.findByRole("button", { name: "Dev quick start" }),
    );
    await waitFor(() => expect(opened).toHaveBeenCalledWith("/workspaces"));
    expect(sent(IMPORT)).toHaveLength(importsSent + 1);
    expect(sent(ORGANIZATIONS)).toHaveLength(1);
  },
);
