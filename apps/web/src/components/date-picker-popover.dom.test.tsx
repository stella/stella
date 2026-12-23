import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { DatePickerPopover, getPickerToday } =
  await import("./date-picker-popover");

// 5 January in Pago Pago, 6 January in Prague and 7 January in Kiritimati.
const NOW = new Date("2026-01-06T10:30:00.000Z");

beforeEach(() => {
  setSystemTime(NOW);
});
afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  setSystemTime();
});
afterAll(async () => await unregisterDomEnvironment());

const renderPicker = (
  day: Parameters<typeof DatePickerPopover>[0]["day"],
  timeZone: string | null,
) => {
  const picked: (string | null)[] = [];
  const client = new QueryClient();
  if (timeZone !== null) {
    client.setQueryData(
      organizationSettingsKeys.byCaller({
        organizationId: "organization-1",
        userId: "member",
      }),
      { timeZone },
    );
  }
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: "member",
              activeOrganizationId: "organization-1",
              email: "member@example.test",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <DatePickerPopover
              day={day}
              defaultOpen
              onChange={(value) => {
                picked.push(value);
              }}
              value={null}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return picked;
};

/** The floating calendar is not laid out here, so it has no visible roles. */
const todayCell = () =>
  document.querySelector('button[data-date][aria-current="date"]');
const pickToday = async () => {
  await waitFor(() => expect(todayCell()).not.toBeNull());
  fireEvent.click(todayCell() ?? panic("The calendar marks no day as today"));
};

test("today is the day the caller chose", async () => {
  const organization = renderPicker("organization", "Pacific/Kiritimati");
  await pickToday();
  expect(organization).toEqual(["2026-01-07"]);
  await act(async () => cleanup());

  const personal = renderPicker("personal", "Pacific/Kiritimati");
  await pickToday();
  expect(personal).toEqual([getPickerToday()]);
  await act(async () => cleanup());

  const zoned = renderPicker(
    { timeZone: "Pacific/Pago_Pago" },
    "Pacific/Kiritimati",
  );
  await pickToday();
  expect(zoned).toEqual(["2026-01-05"]);
});

test("no day is offered before the organization's day is known", async () => {
  const settings = Promise.withResolvers<Response>();
  globalThis.fetch = Object.assign(async () => await settings.promise, {
    preconnect: originalFetch.preconnect,
  });
  const picked = renderPicker("organization", null);
  expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
  expect(todayCell()).toBeNull();

  settings.resolve(Response.json({ timeZone: "Pacific/Kiritimati" }));
  await pickToday();
  expect(picked).toEqual(["2026-01-07"]);
});
