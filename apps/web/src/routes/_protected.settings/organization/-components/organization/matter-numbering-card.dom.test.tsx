import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

GlobalRegistrator.register({ url: "http://localhost:3000/settings" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const USER = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const STORED = {
  matterNumberPattern: "A/{SEQ}",
  matterNumberPadding: 3,
  matterNumberingEnabled: true,
  documentNamePattern: null,
};
const server = { settings: STORED, writes: 0, loseReply: false };
let readback = Promise.withResolvers<null>();

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/get-session")) {
      return Response.json({
        session: {
          userId: USER.id,
          activeOrganizationId: USER.activeOrganizationId,
        },
        user: USER,
      });
    }
    if (path === "/v1/organization-settings/preview") {
      return Response.json({ preview: "A/001" });
    }
    if (path === "/v1/organization-settings" && request.method === "POST") {
      server.writes += 1;
      server.settings = { ...server.settings, ...(await request.json()) };
      if (server.loseReply) {
        throw new TypeError("Settings response lost");
      }
      return Response.json(server.settings);
    }
    if (path === "/v1/organization-settings") {
      if (server.writes > 0) {
        await readback.promise;
      }
      return Response.json(server.settings);
    }
    return Response.json(null);
  },
  { preconnect: () => undefined },
);

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MatterNumberingCard } = await import("./matter-numbering-card");

afterEach(() => {
  readback.resolve(null);
  cleanup();
  readback = Promise.withResolvers<null>();
  Object.assign(server, { settings: STORED, writes: 0, loseReply: false });
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test.each([{ loseReply: false }, { loseReply: true }])(
  "an edit made while a save is read back is kept, reply lost $loseReply",
  async ({ loseReply }) => {
    server.loseReply = loseReply;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = render(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              <MatterNumberingCard />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    const pattern = await view.findByPlaceholderText("{YYYY}/{SEQ}");
    fireEvent.change(pattern, { target: { value: "B/{SEQ}" } });
    fireEvent.click(
      view.getByRole("button", { name: messages.common.saveChanges }),
    );
    await waitFor(() => expect(server.writes).toBe(1));
    await waitFor(() => expect(client.isMutating()).toBe(0));

    fireEvent.change(pattern, { target: { value: "C/{SEQ}" } });
    await act(async () => {
      readback.resolve(null);
      await readback.promise;
    });
    await waitFor(() => expect(client.isFetching()).toBe(0));

    expect(server.settings.matterNumberPattern).toBe("B/{SEQ}");
    expect(view.getByPlaceholderText("{YYYY}/{SEQ}")).toHaveProperty(
      "value",
      "C/{SEQ}",
    );
    expect(server.writes).toBe(1);
  },
);
