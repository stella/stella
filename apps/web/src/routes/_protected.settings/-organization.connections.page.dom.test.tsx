import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { SHAREPOINT_SYNC_AVAILABILITY } from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/connections",
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const originalFetch = globalThis.fetch;
const { act, cleanup, render, screen } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { OrganizationConnectionsPage } =
  await import("./-organization.connections.page");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const USER = {
  activeOrganizationId: "019a0000-0000-7000-8000-000000000001",
  id: "019a0000-0000-7000-8000-000000000002",
  email: "katharina.berger@kanzlei-berger.at",
  image: null,
  name: "Katharina Berger",
  preferredName: null,
  timezoneId: "Europe/Vienna",
  wordEditShortcut: null,
};

/** The page, against a deployment that offers SharePoint or answers 404. */
const mount = (deployment: "offers" | "withholds") => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(
        input instanceof Request
          ? input
          : new URL(String(input), "http://localhost:3000"),
        init,
      );
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/sharepoint/connection")) {
        return deployment === "offers"
          ? Response.json({
              connection: null,
              enabledCapabilities: ["files.read"],
              sync: SHAREPOINT_SYNC_AVAILABILITY.available,
              accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
            })
          : Response.json({ message: "Not found" }, { status: 404 });
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: () => undefined },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(roleOptions.queryKey, "owner");
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider user={USER}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <OrganizationConnectionsPage />
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
};

test("the organization's Connections page holds the SharePoint switch", async () => {
  mount("offers");

  expect(
    await screen.findByRole("switch", {
      name: messages.sharepoint.admin.toggleLabel,
    }),
  ).toBeDefined();
  expect(
    screen.queryByText(messages.settings.organization.connections.noneOffered),
  ).toBeNull();
});

test("the organization's Connections page says so where the deployment offers no SharePoint", async () => {
  mount("withholds");

  expect(
    await screen.findByText(
      messages.settings.organization.connections.noneOffered,
    ),
  ).toBeDefined();
  expect(
    screen.queryByRole("switch", {
      name: messages.sharepoint.admin.toggleLabel,
    }),
  ).toBeNull();
});
