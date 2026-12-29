import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/connections",
});
const { cleanup, isInaccessible, render, screen, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { appList } = await import("./app-list.logic");
const { AppsGroup } = await import("./apps-group");

afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

test("a verified shared platform shows the return host beside an app calling itself Claude", () => {
  const host = "vertexaisearch.cloud.google.com";
  const apps = appList(
    [
      {
        id: "shared",
        clientId: "client",
        clientName: "Claude",
        clientIcon: null,
        clientUri: null,
        scopes: ["openid"],
        createdAt: "2026-01-01T00:00:00.000Z",
        referenceId: null,
        organizationName: null,
        verification: "verified",
        brand: null,
        returnTargets: [host],
      },
    ],
    "",
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization-fixture",
              email: "lawyer@example.test",
              id: "user",
              image: null,
              name: "Lawyer",
              preferredName: null,
              timezoneId: "Europe/Rome",
              wordEditShortcut: null,
            }}
          >
            <AppsGroup
              apps={{ ...apps, restricted: false, standard: [] }}
              developerApps={null}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const row = within(screen.getByRole("listitem"));
  expect(row.getByText("Claude")).toBeDefined();
  expect(row.getByText(messages.settings.connections.hasAccess)).toBeDefined();
  expect(isInaccessible(row.getByText(host))).toBe(false);
  expect(screen.queryByText(messages.consent.unverifiedNamed)).toBeNull();
});
