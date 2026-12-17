import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { SHAREPOINT_SYNC_AVAILABILITY } from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/workspaces/matter-fixture",
});
const originalFetch = globalThis.fetch;
const { Suspense } = await import("react");
const { act, cleanup, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { entitySummariesCountOptions } =
  await import("@/lib/workspaces/queries/entities");
const { AddEntityMenu } = await import("./add-entity-menu");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const WORKSPACE_ID = "matter-fixture";

const mount = async ({
  sharepoint,
  toolbarMode,
}: {
  sharepoint: "enabled" | "absent";
  toolbarMode: "menu" | "files-bar";
}) => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname === "/v1/sharepoint/connection") {
        return sharepoint === "enabled"
          ? Response.json({
              connection: null,
              enabledCapabilities: ["files.read"],
              sync: SHAREPOINT_SYNC_AVAILABILITY.available,
              accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
            })
          : new Response(null, { status: 404 });
      }
      if (pathname === `/v1/properties/${WORKSPACE_ID}`) {
        return Response.json([
          {
            id: "prop-file",
            workspaceId: WORKSPACE_ID,
            name: "File",
            content: { version: 1, type: "file" },
            tool: { type: "manual-input" },
          },
        ]);
      }
      if (pathname.endsWith("/workflow")) {
        return Response.json({ status: "idle" });
      }
      if (pathname.endsWith("/summaries/count")) {
        return Response.json({ count: 3 });
      }
      return Response.json({});
    },
    { preconnect: originalFetch.preconnect },
  );

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  queryClient.setQueryData(roleOptions.queryKey, "member");
  queryClient.setQueryData(
    entitySummariesCountOptions(WORKSPACE_ID).queryKey,
    3,
  );

  const rootRoute = router.createRootRoute({
    component: () => (
      <AddEntityMenu
        showTaskOption={false}
        toolbarMode={toolbarMode}
        workspaceId={WORKSPACE_ID}
      />
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: [`/workspaces/${WORKSPACE_ID}`],
    }),
    isServer: false,
    routeTree: rootRoute,
  });
  await appRouter.load();

  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: "org-fixture",
                email: "ada@example.test",
                id: "member-fixture",
                image: null,
                name: "Ada Member",
                preferredName: null,
                timezoneId: "Europe/Rome",
                wordEditShortcut: null,
              }}
            >
              <Suspense fallback={null}>
                <router.RouterProvider router={appRouter} />
              </Suspense>
            </AuthenticatedUserProvider>
          </TooltipProvider>
        </QueryClientProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};

test("files-bar mode shows Upload files and SharePoint import beside Add when SharePoint is enabled", async () => {
  await mount({ sharepoint: "enabled", toolbarMode: "files-bar" });

  expect(
    await screen.findByRole("button", { name: messages.common.uploadFiles }),
  ).toBeDefined();
  expect(
    await screen.findByRole("button", {
      name: messages.sharepoint.picker.menuItem,
    }),
  ).toBeDefined();
  expect(
    screen.getByRole("button", { name: messages.common.add }),
  ).toBeDefined();
});

test("files-bar mode hides SharePoint import when the integration is unavailable", async () => {
  await mount({ sharepoint: "absent", toolbarMode: "files-bar" });

  expect(
    await screen.findByRole("button", { name: messages.common.uploadFiles }),
  ).toBeDefined();
  await waitFor(() => {
    expect(
      screen.queryByRole("button", {
        name: messages.sharepoint.picker.menuItem,
      }) === null,
    ).toBe(true);
  });
});
