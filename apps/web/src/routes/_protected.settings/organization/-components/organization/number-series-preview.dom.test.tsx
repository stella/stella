import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type {
  NumberSeriesDraft,
  NumberSeriesDraftPreviewData,
} from "@/lib/organization/number-series";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const originalFetch = globalThis.fetch;
const { act, cleanup, render, screen } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { NumberSeriesDraftPreview } =
  await import("@/routes/_protected.settings/organization/-components/organization/number-series-preview");

afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  setSystemTime();
});
afterAll(async () => await unregisterDomEnvironment());

const ORGANIZATION_ID = "organization-1";

const DRAFT = {
  documentType: "invoice",
  pattern: "{YYYY}/{SEQ}",
  padding: 3,
} satisfies NumberSeriesDraft;

test("a form left open over the organization's midnight asks for the next number again", async () => {
  // 31 December in Prague, a minute before its midnight.
  setSystemTime(new Date("2026-12-31T22:59:00.000Z"));
  let year = "2026";
  let asked = 0;
  globalThis.fetch = Object.assign(
    async () => {
      asked += 1;
      return Response.json({
        number: `${year}/001`,
        availability: "available",
        variesBySeller: false,
        skipped: null,
      } satisfies NumberSeriesDraftPreviewData);
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: ORGANIZATION_ID,
      userId: "member",
    }),
    { timeZone: "Europe/Prague" },
  );
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            id: "member",
            activeOrganizationId: ORGANIZATION_ID,
            email: "member@example.test",
            image: null,
            name: "Member",
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <NumberSeriesDraftPreview
            draft={DRAFT}
            organizationId={ORGANIZATION_ID}
          />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await screen.findByText("2026/001");
  expect(asked).toBe(1);

  year = "2027";
  setSystemTime(new Date("2026-12-31T23:00:00.000Z"));
  await act(async () => {
    globalThis.dispatchEvent(new Event("focus"));
  });
  await screen.findByText("2027/001");
  expect(asked).toBe(2);
});
