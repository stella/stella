import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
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
let held = Promise.withResolvers<Response>();
const writes: unknown[] = [];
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
      writes.push(await request.json());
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
const { TimePolicySession } = await import("./time-policy-card");

afterEach(() => {
  held.resolve(Response.json(null, { status: 400 }));
  cleanup();
  held = Promise.withResolvers<Response>();
  writes.length = 0;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mountPolicy = () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const editor = (settings: TimePolicySettings, updatedAt = 1) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={USER}>
            <TimePolicySession
              settings={settings}
              updatedAt={updatedAt}
              canEdit
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(editor(SETTINGS));
  const days = (now: number) =>
    view.getByRole("spinbutton", {
      name: messages.settings.organization.timePolicy.editWindow,
      value: { now },
    });
  const save = () =>
    view.getByRole("button", { name: messages.common.saveChanges });
  /** The save stands there only while something waits to be saved. */
  const offersSave = () =>
    view.queryByRole("button", { name: messages.common.saveChanges }) !== null;
  return { view, editor, days, save, offersSave };
};

test("the next policy edit starts from the acknowledged value before the settings read catches up", async () => {
  const { view, editor, days, save, offersSave } = mountPolicy();
  fireEvent.keyDown(days(7), { key: "ArrowUp" });
  await waitFor(() => expect(days(8)).toBeDefined());
  fireEvent.click(save());
  await waitFor(() => expect(writes).toEqual([{ timeEditWindowDays: 8 }]));
  held.resolve(Response.json({ timeEditWindowDays: 8 }));
  await waitFor(() => {
    expect(days(8).closest("fieldset")?.disabled).toBe(false);
    expect(offersSave()).toBe(false);
  });

  fireEvent.keyDown(days(8), { key: "ArrowUp" });
  await waitFor(() => expect(days(9)).toBeDefined());
  view.rerender(editor({ ...SETTINGS, timeEditWindowDays: 8 }, 2));
  expect(days(9)).toBeDefined();
  expect(isDisabledControl(save())).toBe(false);
  expect(
    view.queryByRole("button", { name: messages.common.reload }),
  ).toBeNull();

  // A later read of the original policy is a real remote change.
  view.rerender(editor(SETTINGS, 3));
  expect(days(9)).toBeDefined();
  expect(
    view.getByRole("button", { name: messages.common.reload }),
  ).toBeDefined();
});

test("reverting all policy edits releases the original settings snapshot", async () => {
  const { view, editor, days, offersSave } = mountPolicy();
  fireEvent.keyDown(days(7), { key: "ArrowUp" });
  await waitFor(() => expect(days(8)).toBeDefined());
  fireEvent.keyDown(days(8), { key: "ArrowDown" });
  await waitFor(() => {
    expect(days(7)).toBeDefined();
    expect(offersSave()).toBe(false);
  });
  view.rerender(editor({ ...SETTINGS, timeEditWindowDays: 12 }, 2));
  expect(days(12)).toBeDefined();
  expect(
    view.queryByRole("button", { name: messages.common.reload }),
  ).toBeNull();
  expect(writes).toHaveLength(0);
});

test("a policy refresh during a refused save retains the draft until explicit reload", async () => {
  const { view, editor } = mountPolicy();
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
  await waitFor(() => expect(writes).toHaveLength(1));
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
  expect(writes).toHaveLength(1);
});

test("reading back a save whose reply was lost settles its draft", async () => {
  const { view, editor, days, save, offersSave } = mountPolicy();
  fireEvent.keyDown(days(7), { key: "ArrowUp" });
  await waitFor(() => expect(days(8)).toBeDefined());
  fireEvent.click(save());
  await waitFor(() => expect(writes).toHaveLength(1));
  held.reject(new TypeError("Policy response lost"));
  await waitFor(() =>
    expect(days(8).closest("fieldset")?.disabled).toBe(false),
  );

  view.rerender(editor({ ...SETTINGS, timeEditWindowDays: 8 }, 2));
  expect(days(8)).toBeDefined();
  expect(offersSave()).toBe(false);
  expect(
    view.queryByRole("button", { name: messages.common.reload }),
  ).toBeNull();
  expect(writes).toHaveLength(1);
});

test("an edit made after a lost reply survives reading the save back", async () => {
  const { view, editor, days, save } = mountPolicy();
  fireEvent.keyDown(days(7), { key: "ArrowUp" });
  await waitFor(() => expect(days(8)).toBeDefined());
  fireEvent.click(save());
  await waitFor(() => expect(writes).toHaveLength(1));
  held.reject(new TypeError("Policy response lost"));
  await waitFor(() =>
    expect(days(8).closest("fieldset")?.disabled).toBe(false),
  );
  fireEvent.keyDown(days(8), { key: "ArrowUp" });
  await waitFor(() => expect(days(9)).toBeDefined());

  view.rerender(editor({ ...SETTINGS, timeEditWindowDays: 8 }, 2));
  expect(days(9)).toBeDefined();
  expect(
    view.getByRole("button", { name: messages.common.reload }),
  ).toBeDefined();
});
