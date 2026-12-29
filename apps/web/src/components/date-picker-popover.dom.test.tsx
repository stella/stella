import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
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
const { useDayReading } = await import("@/lib/organization/day-reading");
const {
  discardTabDraft,
  dropDraftsOfMissingTabs,
  tabDraft,
  updateTabDraft,
  useTabDrafts,
} = await import("@/components/inspector/tab-drafts");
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

type PickerProps = Parameters<typeof DatePickerPopover>[0];

/** Reads the day of a zone the way a page does. */
const ZonedPicker = ({
  timeZone,
  ...props
}: Omit<Exclude<PickerProps, { variant: "field" }>, "day"> & {
  timeZone: string;
}) => <DatePickerPopover {...props} day={useDayReading(timeZone)} />;

const renderPicker = (
  day: "organization" | "personal" | { timeZone: string },
  timeZone: string | null,
) => {
  const picked: (string | null)[] = [];
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (timeZone !== null) {
    client.setQueryData(
      organizationSettingsKeys.byCaller({
        organizationId: "organization-1",
        userId: "member",
      }),
      { timeZone },
    );
  }
  const props = {
    defaultOpen: true,
    onChange: (value: string | null) => {
      picked.push(value);
    },
    value: null,
  };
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
            {typeof day === "string" ? (
              <DatePickerPopover {...props} day={day} />
            ) : (
              <ZonedPicker {...props} timeZone={day.timeZone} />
            )}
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
  expect(isDisabledControl(screen.getByRole("button"))).toBe(true);
  expect(todayCell()).toBeNull();

  settings.resolve(Response.json({ timeZone: "Pacific/Kiritimati" }));
  await pickToday();
  expect(picked).toEqual(["2026-01-07"]);
});

test("a failed read of the organization's day is named and can be retried", async () => {
  // A minute before the organization's midnight; the browser stays on 5 January.
  setSystemTime(new Date("2026-01-06T09:59:00.000Z"));
  const zone = spyOn(Temporal.Now, "timeZoneId").mockReturnValue(
    "Pacific/Pago_Pago",
  );
  try {
    let answer = () => new Response(null, { status: 503 });
    globalThis.fetch = Object.assign(async () => answer(), {
      preconnect: originalFetch.preconnect,
    });
    const picked = renderPicker("organization", null);
    expect((await screen.findByRole("alert")).textContent).toContain(
      messages.common.somethingWentWrong,
    );
    expect(todayCell()).toBeNull();

    setSystemTime(new Date("2026-01-06T10:01:00.000Z"));
    answer = () => Response.json({ timeZone: "Pacific/Kiritimati" });
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.retry }),
    );
    await pickToday();
    expect(picked).toEqual(["2026-01-07"]);
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    zone.mockRestore();
  }
});

test("an external day supersedes a draft and disabling closes the calendar", async () => {
  const picked: (string | null)[] = [];
  const picker = (value: string, disabled = false) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en-US" timeZone="UTC">
        <DatePickerPopover
          day="personal"
          yearlessDate="nearest"
          variant="field"
          disabled={disabled}
          value={value}
          onChange={(next) => {
            picked.push(next);
          }}
        />
      </FormattingProvider>
    </IntlProvider>
  );
  const first = "2026-03-05";
  const { rerender } = render(picker(first));
  const field = () => screen.getByRole("textbox");
  fireEvent.change(field(), { target: { value: "3/12/2026" } });
  expect(field()).toHaveProperty("value", "3/12/2026");
  rerender(picker("2026-04-07"));
  expect(field()).toHaveProperty("value", "April 7, 2026");
  rerender(picker(first));
  expect(field()).toHaveProperty("value", "March 5, 2026");
  fireEvent.blur(field());
  fireEvent.click(screen.getByRole("button"));
  await screen.findByRole("grid");
  rerender(picker(first, true));
  await waitFor(() => expect(screen.queryByRole("grid") === null).toBe(true));
  expect(isDisabledControl(field())).toBe(true);
  rerender(picker(first));
  expect(screen.queryByRole("grid") === null).toBe(true);
  expect(picked).toEqual([]);
});

test("the year is visible while typing and the resolved day must fit both bounds", () => {
  const picked: (string | null)[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en-US" timeZone="UTC">
        <DatePickerPopover
          day="personal"
          variant="field"
          yearlessDate="latest"
          minDate="2025-12-29"
          maxDate="2026-01-02"
          value={null}
          onChange={(value) => {
            picked.push(value);
          }}
        />
      </FormattingProvider>
    </IntlProvider>,
  );
  const input = screen.getByRole("textbox");
  for (const [text, preview] of [
    ["12/28", "December 28, 2025"],
    ["1/3", "January 3, 2026"],
  ] as const) {
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: text } });
    expect(screen.getByText(preview)).toBeTruthy();
    fireEvent.blur(input);
    expect(input.getAttribute("aria-invalid")).toBe("true");
  }
  expect(picked).toEqual([]);
  fireEvent.change(input, { target: { value: "12/29" } });
  fireEvent.blur(input);
  expect(picked).toEqual(["2025-12-29"]);
});

test.each([
  ["cs", "15.1.", "2027-01-15"],
  ["en-GB", "15/1", "2027-01-15"],
  ["en-US", "1/15", "2027-01-15"],
  ["en-GB", "15/10", "2027-10-15"],
  ["en-US", "2025-01-15", "2025-01-15"],
  ["en-GB", "15/01/2025", "2025-01-15"],
  ["en-GB", "nonsense", null],
] as const)(
  "calendar input reads %s %s with the caller's year rule",
  async (locale, typed, expected) => {
    setSystemTime(new Date("2026-12-20T12:00:00Z"));
    const picked: (string | null)[] = [];
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale={locale} timeZone="UTC">
          <DatePickerPopover
            day="personal"
            defaultOpen
            dateInputLabel={messages.tasks.dueDate}
            yearlessDate="next"
            value={null}
            onChange={(next) => {
              picked.push(next);
            }}
          />
        </FormattingProvider>
      </IntlProvider>,
    );
    const field = await screen.findByLabelText(messages.tasks.dueDate, {
      selector: "input",
    });
    fireEvent.change(field, { target: { value: typed } });
    fireEvent.keyDown(field, { key: "Enter" });
    if (expected === null) {
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(
        await screen.findByText(messages.common.datePicker.invalid),
      ).toBeDefined();
      expect(picked).toEqual([]);
    } else {
      expect(picked).toEqual([expected]);
    }
  },
);

const PROPOSED = "2026-01-07";
const TAB = "request-tab";
/** A host that keeps the day and the unaccepted text in its tab's draft. */
const DraftHost = () => {
  const draft = useTabDrafts((drafts) => drafts[TAB]);
  return (
    <DatePickerPopover
      day="personal"
      yearlessDate="nearest"
      variant="field"
      value={draft?.dueDate ?? PROPOSED}
      draftText={draft?.typedDate}
      onDraftTextChange={(text) =>
        text === null
          ? discardTabDraft(TAB, "typedDate")
          : updateTabDraft(TAB, { typedDate: text })
      }
      onChange={(day) => updateTabDraft(TAB, { dueDate: day ?? PROPOSED })}
    />
  );
};

test.each([
  { picked: "another day", date: "2026-01-08", shown: "January 8, 2026" },
  { picked: "the day it had", date: "2026-01-07", shown: "January 7, 2026" },
])(
  "picking $picked replaces the text the host kept",
  async ({ date, shown }) => {
    updateTabDraft(TAB, { typedDate: "the week after" });
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-US" timeZone="UTC">
          <DraftHost />
        </FormattingProvider>
      </IntlProvider>,
    );
    const field = () => screen.getByRole("textbox");
    expect(field()).toHaveProperty("value", "the week after");
    expect(field().getAttribute("aria-invalid")).toBe("true");
    fireEvent.click(screen.getByRole("button"));
    await screen.findByRole("grid");
    fireEvent.click(
      document.querySelector(`button[data-date="${date}"]`) ??
        panic("The calendar does not show the day"),
    );
    expect(field()).toHaveProperty("value", shown);
    expect(field().getAttribute("aria-invalid")).toBeNull();
    expect(tabDraft(TAB)).toEqual({ dueDate: date });
    dropDraftsOfMissingTabs(new Set());
  },
);
