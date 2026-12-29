import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import { SHAREPOINT_SYNC_AVAILABILITY } from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/connections",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { SharepointGroup, useSharepointConnectionRow } =
  await import("./sharepoint-group");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ACCOUNT = "lawyer@example.test";
const AUTHORIZE_URL = "https://login.microsoftonline.com/organizations/oauth2";

const SharepointRow = () => {
  const row = useSharepointConnectionRow("");
  return row.visible ? (
    <SharepointGroup access={row.access} state={row.state} />
  ) : null;
};

const mount = ({
  granted,
  enabledCapabilities,
}: {
  /** The member's own grant; null before they connect. */
  granted: Microsoft365Capability[] | null;
  enabledCapabilities: Microsoft365Capability[];
}) => {
  const connects: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/sharepoint/connection")) {
        return Response.json({
          connection:
            granted === null
              ? null
              : {
                  id: "connection",
                  status: "connected",
                  scope: "Files.Read.All",
                  capabilities: granted,
                  accountLabel: ACCOUNT,
                  expiresAt: null,
                  lastUsedAt: null,
                  createdAt: "2026-10-01T09:00:00Z",
                },
          enabledCapabilities,
          sync: SHAREPOINT_SYNC_AVAILABILITY.available,
          accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
        });
      }
      if (
        request.method === "POST" &&
        pathname.endsWith("/sharepoint/connect")
      ) {
        connects.push(await request.json());
        return Response.json({ authorizeUrl: AUTHORIZE_URL });
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization-fixture",
              email: ACCOUNT,
              id: "user",
              image: null,
              name: "Lawyer",
              preferredName: null,
              timezoneId: "Europe/Rome",
              wordEditShortcut: null,
            }}
          >
            <SharepointRow />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { connects };
};

const write = messages.sharepoint.write;
const detail = (text: string) => `${messages.sharepoint.title} · ${text}`;

test("a member who reads only, where the organization allows saving, is asked to allow it", async () => {
  const server = mount({
    granted: ["files.read"],
    enabledCapabilities: ["files.read", "files.readwrite"],
  });

  expect(await screen.findByText(detail(write.notGranted))).toBeDefined();
  expect(screen.getByText("Microsoft 365")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: write.allow }));

  await waitFor(() =>
    expect(server.connects).toEqual([
      { capabilities: ["files.read", "files.readwrite"] },
    ]),
  );
});

test("a member whose organization does not allow saving is not asked", async () => {
  mount({
    granted: ["files.read"],
    enabledCapabilities: ["files.read", "calendar.read"],
  });

  expect(await screen.findByText(detail(ACCOUNT))).toBeDefined();
  expect(screen.queryByText(detail(write.notGranted))).toBeNull();
  expect(screen.queryByRole("button", { name: write.allow })).toBeNull();
});

test("a member who already allowed saving is not asked again", async () => {
  mount({
    granted: ["files.read", "files.readwrite"],
    enabledCapabilities: ["files.read", "files.readwrite"],
  });

  expect(await screen.findByText(detail(ACCOUNT))).toBeDefined();
  expect(screen.queryByRole("button", { name: write.allow })).toBeNull();
});
