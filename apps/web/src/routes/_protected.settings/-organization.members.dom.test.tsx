import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/members",
});
const { render, cleanup, screen, within } =
  await import("@testing-library/react");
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
const { organizationAiClientAccessOptions } =
  await import("@/lib/organization/ai-client-access");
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

test.each(ORGANIZATION_ROLE_NAMES)(
  "the member directory shows only permitted actions for %s while the group request is pending",
  async (actor) => {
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
    const viewer = {
      organizationId: user.activeOrganizationId,
      userId: user.id,
    };
    client.setQueryData(roleOptions.queryKey, actor);
    client.setQueryData(
      [...organizationAiClientAccessOptions(viewer).queryKey],
      {
        mode: "all_members",
        membersToDisconnect: 0,
        allowedMemberIds: [],
      },
    );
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
            role: actor,
            billingAccess: false,
            createdAt: new Date("2026-01-01"),
          },
          ...ORGANIZATION_ROLE_NAMES.map((role) => ({
            id: role,
            userId: role,
            user: {
              ...user,
              id: role,
              email: `${role}@example.test`,
              name: `Directory ${role}`,
            },
            role,
            billingAccess: false,
            createdAt: new Date("2026-01-01"),
          })),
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
      for (const [name, canManage] of [
        [user.name, false],
        ...ORGANIZATION_ROLE_NAMES.map(
          (role) =>
            [
              `Directory ${role}`,
              actor === "owner" || (actor === "admin" && role !== "owner"),
            ] as const,
        ),
      ] as const) {
        const row = (await screen.findByText(name)).closest("tr");
        if (!row) {
          throw new TypeError("Directory member must render in a table row");
        }
        const actions = within(row).queryByRole("button", {
          name: messages.common.actions,
        });
        expect(actions !== null).toBe(canManage);
      }
      expect(client.getQueryState(options.queryKey)?.fetchStatus).toBe(
        "fetching",
      );
    } finally {
      cleanup();
      groups.resolve({ groups: [] });
      await request;
      client.clear();
    }
  },
);
