import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/members",
});
const { render, cleanup, screen } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { roleOptions } = await import("@/lib/auth-queries");
const { organizationOptions, organizationGroupsOptions } =
  await import("@/lib/organization/queries");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { loadOrganizationMembers } =
  await import("./-organization.members.loader");
const { MembersPage } = await import("./-organization.members.page");

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("the member directory renders while the group request is still pending", async () => {
  const user = {
    activeOrganizationId: "00000000-0000-7000-8000-00000000ffff",
    id: "00000000-0000-7000-8000-00000000fffe",
    email: "reader@example.test",
    image: null,
    name: "Directory Reader",
    preferredName: null,
    timezoneId: "UTC",
    wordEditShortcut: null,
  };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const viewer = { organizationId: user.activeOrganizationId, userId: user.id };
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData([...workspacesNavigationOptions(viewer).queryKey], {
    features: { timeBilling: false },
  });
  client.setQueryData(
    [...organizationOptions(viewer.organizationId).queryKey],
    {
      members: [
        {
          id: "reader",
          userId: user.id,
          user,
          role: "member",
          billingAccess: false,
          createdAt: new Date("2026-01-01"),
        },
      ],
      invitations: [],
    },
  );
  const groups = Promise.withResolvers<{ groups: [] }>();
  const options = organizationGroupsOptions(viewer);
  const request = client.query({
    ...options,
    queryFn: async () => await groups.promise,
  });
  try {
    const root = router.createRootRoute({ component: router.Outlet });
    const layout = router.createRoute({
      getParentRoute: () => root,
      id: "_protected",
      beforeLoad: () => ({ user }),
      component: router.Outlet,
    });
    const organization = router.createRoute({
      getParentRoute: () => layout,
      path: "/settings/organization",
      component: router.Outlet,
    });
    const members = router.createRoute({
      getParentRoute: () => organization,
      path: "members",
      loader: async () => await loadOrganizationMembers(client, user),
      component: MembersPage,
    });
    const app = router.createRouter({
      routeTree: root.addChildren([
        layout.addChildren([organization.addChildren([members])]),
      ]),
      history: router.createMemoryHistory({
        initialEntries: ["/settings/organization/members"],
      }),
      isServer: false,
    });
    await app.load();
    render(
      <AnalyticsContext value={noopAnalytics}>
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <AuthenticatedUserProvider user={user}>
                <TooltipProvider>
                  <router.RouterProvider router={app} />
                </TooltipProvider>
              </AuthenticatedUserProvider>
            </FormattingProvider>
          </IntlProvider>
        </QueryClientProvider>
      </AnalyticsContext>,
    );
    expect(await screen.findByText(user.name)).toBeDefined();
    expect(client.getQueryState(options.queryKey)?.fetchStatus).toBe(
      "fetching",
    );
  } finally {
    cleanup();
    groups.resolve({ groups: [] });
    await request;
    client.clear();
  }
});
