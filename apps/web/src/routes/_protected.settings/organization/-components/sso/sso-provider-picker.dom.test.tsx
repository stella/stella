import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/sso",
});
const router = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { createTranslator, IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { SSO_GENERIC_PROVIDERS, SSO_NAMED_PROVIDERS } =
  await import("@/features/sso/sso-providers");
const { SsoProviderPicker } = await import("./sso-provider-picker");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const t = createTranslator({ locale: "en", messages });
const picker = messages.settings.organization.sso.picker;
const genericTitles = SSO_GENERIC_PROVIDERS.map(({ title }) => t(title));
const missLine = (query: string) =>
  picker.noMatch.replace("{query}", () => query);

const mount = async () => {
  const root = router.createRootRoute();
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/settings/organization/sso",
    component: () => <SsoProviderPicker organizationName="Northwind Legal" />,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({
      initialEntries: ["/settings/organization/sso"],
    }),
    routeTree: root.addChildren([page]),
    isServer: false,
  });
  await appRouter.load();
  render(
    <IntlProvider locale="en" messages={messages}>
      <router.RouterProvider router={appRouter} />
    </IntlProvider>,
  );
  return screen.findByRole("searchbox", { name: picker.searchLabel });
};

test("a search that lists no provider names the query and keeps every generic provider", async () => {
  const search = await mount();
  expect(screen.queryByRole("status")).toBeNull();

  fireEvent.change(search, { target: { value: "  Zzyzx Identity  " } });

  // The miss names the query as it was searched, trimmed.
  expect(screen.getByRole("status").textContent).toBe(
    missLine("Zzyzx Identity"),
  );
  for (const title of genericTitles) {
    expect(screen.getByText(title)).toBeTruthy();
  }
  for (const provider of SSO_NAMED_PROVIDERS) {
    expect(screen.queryByText(provider.name)).toBeNull();
  }
});

test("a search that lists a provider says nothing of a miss", async () => {
  const search = await mount();
  const [entra] = SSO_NAMED_PROVIDERS;
  fireEvent.change(search, { target: { value: entra.name } });

  expect(screen.getByText(entra.name)).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});
