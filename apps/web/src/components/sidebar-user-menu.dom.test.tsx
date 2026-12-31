import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { settledWithin } from "@stll/test-kit";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import type { Role } from "@/lib/auth-client";
import { settingsNavGroups } from "@/routes/_protected.settings/-components/settings-shell/settings-nav";
import { ALL_OPEN } from "@/routes/_protected.settings/-components/settings-shell/settings-nav.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000" });
for (const name of ["__APP_VERSION__", "__APP_COMMIT_SHA__"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: "test",
  });
}

const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { registerOpenWork } = await import("@/hooks/open-work");
const { SidebarProvider } = await import("@/components/sidebar");
const { SidebarUserMenu } = await import("@/components/sidebar-user-menu");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { roleOptions } = await import("@/lib/auth-queries");
const { authCapabilitiesOptions } = await import("@/lib/auth-capabilities");
const { organizationListOptions } =
  await import("@/lib/organization/list-options");

afterEach(cleanup);
afterAll(async () => {
  cleanup();
  Reflect.deleteProperty(globalThis, "__APP_VERSION__");
  Reflect.deleteProperty(globalThis, "__APP_COMMIT_SHA__");
  await unregisterDomEnvironment();
});

const USER = {
  activeOrganizationId: "organization-user-menu",
  email: "user@example.test",
  id: "user-user-menu",
  image: null,
  name: "Menu User",
};

const accessFor = (role: Role) => ({ ...ALL_OPEN, role });

const ACTIVE_ORGANIZATION = {
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  id: USER.activeOrganizationId,
  name: "Example organization",
  slug: "example-organization",
};

const OTHER_ORGANIZATION = {
  createdAt: new Date("2026-02-01T00:00:00.000Z"),
  id: "organization-other",
  name: "Other organization",
  slug: "other-organization",
};

const renderUserMenu = async (
  role: Role,
  organizations: readonly (typeof ACTIVE_ORGANIZATION)[] = [
    ACTIVE_ORGANIZATION,
  ],
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  queryClient.setQueryData(roleOptions.queryKey, role);
  queryClient.setQueryData(authCapabilitiesOptions.queryKey, {
    requestFields: [],
    emailOtp: true,
    localPassword: false,
    reviewPasswordSignIn: false,
    bootstrap: false,
    transactionalEmail: true,
    social: { apple: false, google: false, microsoft: false },
  });
  queryClient.setQueryData(organizationListOptions(USER.id).queryKey, [
    ...organizations,
  ]);

  const root = createRootRoute({
    component: () => (
      <AnalyticsContext value={noopAnalytics}>
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <SidebarProvider defaultOpen>
              <SidebarUserMenu user={USER} />
            </SidebarProvider>
          </IntlProvider>
        </QueryClientProvider>
      </AnalyticsContext>
    ),
  });
  const settings = createRoute({
    getParentRoute: () => root,
    path: "settings",
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: root.addChildren([settings]),
  });
  await router.load();
  render(<RouterProvider router={router} />);

  fireEvent.click(screen.getByRole("button", { name: /Menu User/u }));
  const menu = await screen.findByRole("menu");
  return { menu, router };
};

test("the company menu explains the one open organization and offers another sign-in", async () => {
  const company = { ...ACTIVE_ORGANIZATION, signIn: "company" } as const;
  const { menu } = await renderUserMenu("member", [company]);
  expect(menu.textContent).toContain(
    "sign in with your email or through that organization",
  );
  expect(
    within(menu).getByText(messages.auth.sso.signInAnotherWay),
  ).toBeDefined();
});

test.each<Role>(["member", "admin", "owner"])(
  "the %s user menu has one Settings destination and no admin destination",
  async (role) => {
    const { menu, router } = await renderUserMenu(role);
    const menuItems = within(menu).getAllByRole("menuitem");
    const settingsItems = menuItems.filter(
      (item) => item.textContent.trim() === messages.common.settings,
    );

    expect(settingsItems).toHaveLength(1);
    expect(settingsItems[0]?.checkVisibility()).toBe(true);
    expect(
      menuItems.filter((item) => {
        const destination = item.getAttribute("href");
        return (
          destination?.startsWith("/settings") ||
          destination?.startsWith("/admin")
        );
      }),
    ).toHaveLength(0);
    expect(
      menuItems.filter((item) => /admin/iu.test(item.textContent)),
    ).toHaveLength(0);

    fireEvent.click(settingsItems[0]!);
    await waitFor(() =>
      expect(router.state.location.pathname).toBe("/settings"),
    );
  },
);

test.each([
  { count: 1, organizations: [ACTIVE_ORGANIZATION] },
  { count: 2, organizations: [ACTIVE_ORGANIZATION, OTHER_ORGANIZATION] },
])(
  "$count organization(s) are listed in the menu itself, the active one checked with the role",
  async ({ organizations }) => {
    const { menu } = await renderUserMenu("owner", organizations);
    const group = within(menu).getByRole("group", {
      name: messages.common.organizations,
    });
    const rows = within(group).getAllByRole("menuitemradio");

    expect(
      rows.map((row) => ({
        hasName: row.textContent.includes(
          organizations[rows.indexOf(row)]!.name,
        ),
        hasRole: row.textContent.includes(messages.organization.roles.owner),
      })),
    ).toEqual(
      organizations.map(({ id }) => ({
        hasName: true,
        hasRole: id === USER.activeOrganizationId,
      })),
    );
    expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(
      organizations.map(({ id }) => String(id === USER.activeOrganizationId)),
    );
    expect(
      within(menu).queryAllByRole("menuitem", {
        name: new RegExp(ACTIVE_ORGANIZATION.name, "u"),
      }),
    ).toHaveLength(0);
    expect(
      within(menu).getByRole("menuitem", {
        name: messages.organization.newOrganization,
      }),
    ).toBeDefined();
  },
);

test("choosing an organization closes the menu", async () => {
  await renderUserMenu("owner", [ACTIVE_ORGANIZATION, OTHER_ORGANIZATION]);
  fireEvent.click(
    screen.getByRole("menuitemradio", {
      name: new RegExp(ACTIVE_ORGANIZATION.name, "u"),
    }),
  );
  await waitFor(() => expect(screen.queryByRole("menu") === null).toBe(true));
});

test("a pending switch stays disabled when the menu reopens", async () => {
  const decision = Promise.withResolvers<"stay">();
  const asked = Promise.withResolvers<undefined>();
  const unregister = registerOpenWork({
    asks: "itself",
    isUnsaved: () => true,
    ask: async () => {
      asked.resolve(undefined);
      return await decision.promise;
    },
  });
  try {
    await renderUserMenu("owner", [ACTIVE_ORGANIZATION, OTHER_ORGANIZATION]);
    fireEvent.click(
      screen.getByRole("menuitemradio", {
        name: new RegExp(OTHER_ORGANIZATION.name, "u"),
      }),
    );
    await settledWithin(asked.promise, {
      description: "the switch to ask about unsaved work",
    });
    await waitFor(() => expect(screen.queryByRole("menu") === null).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: /Menu User/u }));
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(isDisabledControl(row)).toBe(true);
    }
    decision.resolve("stay");
    await waitFor(() => {
      expect(
        screen.getAllByRole("menuitemradio").map(isDisabledControl),
      ).toEqual([false, false]);
    });
  } finally {
    decision.resolve("stay");
    unregister();
  }
});

test("organization settings are visible to admins", () => {
  expect(settingsNavGroups(accessFor("admin")).map(({ id }) => id)).toContain(
    "organization",
  );
});

test("organization settings are visible to owners", () => {
  expect(settingsNavGroups(accessFor("owner")).map(({ id }) => id)).toContain(
    "organization",
  );
});

test("organization settings are hidden from members", () => {
  expect(settingsNavGroups(accessFor("member")).map(({ id }) => id)).toEqual([
    "you",
  ]);
});
