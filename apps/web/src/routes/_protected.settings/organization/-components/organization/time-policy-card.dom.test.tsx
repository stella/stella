import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import type { TimePolicySettings } from "./time-policy.logic";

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

const SETTINGS = {
  timeMinimumUnitMinutes: 6,
  timeEditWindowDays: 7,
  timeLockedThroughMonth: "2020-01-31",
  timeNarrativeRequired: true,
  timeZone: parseTimeZoneId("Europe/Prague") ?? panic("Prague is unknown"),
} satisfies TimePolicySettings;

const originalFetch = globalThis.fetch;
const held = Promise.withResolvers<Response>();
let writes = 0;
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
    if (path === "/v1/organization-settings" && request.method === "POST") {
      writes += 1;
      return await held.promise;
    }
    return Response.json(null);
  },
  { preconnect: () => undefined },
);

const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { TimePolicyForm } = await import("./time-policy-card");

afterAll(async () => {
  held.resolve(Response.json(null, { status: 400 }));
  cleanup();
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("a policy refresh during a refused save retains the draft until explicit reload", async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const editor = (settings: TimePolicySettings) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={USER}>
            <TimePolicyForm settings={settings} canEdit />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(editor(SETTINGS));
  const days = view.getByRole("spinbutton", {
    name: messages.settings.organization.timePolicy.editWindow,
    value: { now: 7 },
  });
  fireEvent.keyDown(days, { key: "ArrowUp" });
  await waitFor(() =>
    expect(
      view.getByRole("spinbutton", {
        name: messages.settings.organization.timePolicy.editWindow,
        value: { now: 8 },
      }) === days,
    ).toBe(true),
  );
  fireEvent.click(
    view.getByRole("button", { name: messages.common.saveChanges }),
  );
  await waitFor(() => expect(writes).toBe(1));
  view.rerender(editor({ ...SETTINGS, timeEditWindowDays: 12 }));
  expect(
    view.getByRole("spinbutton", {
      name: messages.settings.organization.timePolicy.editWindow,
      value: { now: 8 },
    }),
  ).toBe(days);
  expect(days.closest("fieldset")).toHaveProperty("disabled", true);
  held.resolve(Response.json({ message: "Policy refused" }, { status: 400 }));
  const reload = await view.findByRole("button", {
    name: messages.common.reload,
  });
  expect(
    view.getByRole("spinbutton", {
      name: messages.settings.organization.timePolicy.editWindow,
      value: { now: 8 },
    }),
  ).toBe(days);
  fireEvent.click(reload);
  expect(view.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  expect(
    view.getByRole("spinbutton", {
      name: messages.settings.organization.timePolicy.editWindow,
      value: { now: 12 },
    }),
  ).toBeDefined();
  expect(writes).toBe(1);
});
