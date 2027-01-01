import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient } = await import("@tanstack/react-query");
const {
  seedTimeEntryForms,
  serveTimeEntries,
  TIME_ENTRY_MATTER,
  TIME_ENTRY_FORMS_CLIENT_CONFIG,
  TimeEntryFormsHost,
} = await import("@/__fixtures__/time-entry-forms");
const { citationCheckSettings } =
  await import("@/__fixtures__/citation-check-settings");
const { localISODate } = await import("@/lib/local-iso-date");
const { roleOptions } = await import("@/lib/auth-queries");
const { createFormatter } = await import("use-intl");
const { MEDIUM_DATE, plainDateEpoch } = await import("./format-plain-date");
const { todayIn } = await import("./work-week.logic");
const { ManualTimeEntryForm } = await import("./manual-time-entry-form");

const originalFetch = globalThis.fetch;

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const daysAgo = (days: number) =>
  Temporal.PlainDate.from(localISODate()).subtract({ days }).toString();

const readableDate = (date: string) =>
  createFormatter({ locale: "en-GB", timeZone: "UTC" })
    .dateTime(plainDateEpoch(date), MEDIUM_DATE)
    .replaceAll(" ", "\u00a0");

const windowLimit = (days: number) =>
  `Time can be recorded up to ${days} days back, from ${readableDate(daysAgo(days))}. For older dates, ask an administrator.`;

type TimePolicy = {
  timeEditWindowDays: number;
  timeLockedThroughMonth?: string;
};

const policySettings = (policy: TimePolicy) => () =>
  Response.json({ ...citationCheckSettings("hidden"), ...policy });

type MountFormOptions = {
  dateWorked: string;
  role: "owner" | "member" | "loading";
  settings: () => Response | Promise<Response>;
  /** The zone of an edited entry; null for a new one. */
  recordedIn?: string | null;
  timezoneId?: string;
};

const mountForm = async ({
  dateWorked,
  role,
  settings,
  recordedIn = null,
  timezoneId = Temporal.Now.timeZoneId(),
}: MountFormOptions) => {
  serveTimeEntries({ entries: [], settings });
  const client = seedTimeEntryForms(
    new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
    role === "loading" ? {} : { role },
  );
  if (role === "loading") {
    client.removeQueries({ queryKey: roleOptions.queryKey });
  }
  const submitted: string[] = [];
  render(
    <TimeEntryFormsHost client={client} messages={messages}>
      <ManualTimeEntryForm
        recordedDay={
          recordedIn === null ? null : { dateWorked, timezoneId: recordedIn }
        }
        timezoneId={timezoneId}
        defaultValues={{
          dateWorked,
          durationMinutes: 30,
          narrative: "Review lease schedule",
          narrativeLanguage: null,
          billable: false,
        }}
        onCancel={() => undefined}
        onSubmit={async (values) => {
          submitted.push(values.dateWorked);
          await Promise.resolve();
        }}
        pending={false}
        userId="user-1"
        workspaceId={TIME_ENTRY_MATTER.id}
      />
    </TimeEntryFormsHost>,
  );
  const save = await screen.findByRole("button", {
    name: messages.common.save,
  });
  return { save, submitted };
};

const saveIt = async (save: HTMLElement) => {
  await act(async () => {
    fireEvent.click(save);
  });
};

describe("the days a time entry form allows", () => {
  test("an approver saves a day outside the window and sees no limit", async () => {
    const dateWorked = daysAgo(120);
    const { save, submitted } = await mountForm({
      dateWorked,
      role: "owner",
      settings: policySettings({ timeEditWindowDays: 90 }),
    });
    await saveIt(save);
    await waitFor(() => expect(submitted).toEqual([dateWorked]));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.queryByText(windowLimit(90), { normalizer: (value) => value }),
    ).toBeNull();
  });

  test("a 30-day organization refuses the 31st day and says the limit", async () => {
    const { save, submitted } = await mountForm({
      dateWorked: daysAgo(31),
      role: "member",
      settings: policySettings({ timeEditWindowDays: 30 }),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      windowLimit(30),
    );
    expect(save.getAttribute("aria-disabled")).toBe("true");
    await saveIt(save);
    expect(submitted).toEqual([]);
  });

  test("a 30-day organization accepts the 30th day and still names the limit", async () => {
    const dateWorked = daysAgo(30);
    const { save, submitted } = await mountForm({
      dateWorked,
      role: "member",
      settings: policySettings({ timeEditWindowDays: 30 }),
    });
    expect(
      await screen.findByText(windowLimit(30), {
        normalizer: (value) => value,
      }),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await saveIt(save);
    await waitFor(() => expect(submitted).toEqual([dateWorked]));
  });

  test("a closed month is refused for an approver too, with its last day", async () => {
    const lockedThrough = daysAgo(40);
    const { save } = await mountForm({
      dateWorked: lockedThrough,
      role: "owner",
      settings: policySettings({
        timeEditWindowDays: 90,
        timeLockedThroughMonth: lockedThrough,
      }),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      `Time is locked through ${readableDate(lockedThrough)}. Choose a later date.`,
    );
    expect(save.getAttribute("aria-disabled")).toBe("true");
  });

  const unread = [
    {
      reads: "the policy is loading",
      role: "member",
      settings: async () => await Promise.withResolvers<Response>().promise,
    },
    {
      reads: "the policy failed to load",
      role: "member",
      settings: () => new Response(null, { status: 503 }),
    },
    {
      reads: "the role is unknown",
      role: "loading",
      settings: policySettings({ timeEditWindowDays: 30 }),
    },
  ] as const;
  for (const { reads, role, settings } of unread) {
    test(`claims no limit while ${reads}`, async () => {
      const dateWorked = daysAgo(400);
      const { save, submitted } = await mountForm({
        dateWorked,
        role,
        settings,
      });
      await saveIt(save);
      await waitFor(() => expect(submitted).toEqual([dateWorked]));
      expect(screen.queryByRole("alert")).toBeNull();
    });
  }
});

const DATE_PICKER = messages.common.date;

describe("editing an entry stored on a closed day", () => {
  test("an entry past the window locks its date and says who can help", async () => {
    const { save, submitted } = await mountForm({
      dateWorked: daysAgo(31),
      role: "member",
      settings: policySettings({ timeEditWindowDays: 30 }),
      recordedIn: Temporal.Now.timeZoneId(),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This entry is more than 30 days old, so you cannot change it or move it to another day. Ask an administrator to do it.",
    );
    expect(screen.getByLabelText(DATE_PICKER).tagName).toBe("OUTPUT");
    expect(save.getAttribute("aria-disabled")).toBe("true");
    await saveIt(save);
    expect(submitted).toEqual([]);
  });

  test("an entry in a closed month is locked for an approver too", async () => {
    const { save } = await mountForm({
      dateWorked: daysAgo(10),
      role: "owner",
      settings: policySettings({
        timeEditWindowDays: 30,
        timeLockedThroughMonth: daysAgo(10),
      }),
      recordedIn: Temporal.Now.timeZoneId(),
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      messages.billing.quickEntry.recordedInLockedPeriod,
    );
    expect(screen.getByLabelText(DATE_PICKER).tagName).toBe("OUTPUT");
    expect(save.getAttribute("aria-disabled")).toBe("true");
  });

  test("an approver still edits an entry past the window", async () => {
    const dateWorked = daysAgo(31);
    const { save, submitted } = await mountForm({
      dateWorked,
      role: "owner",
      settings: policySettings({ timeEditWindowDays: 30 }),
      recordedIn: Temporal.Now.timeZoneId(),
    });
    expect(screen.getByRole("textbox", { name: DATE_PICKER }).tagName).toBe(
      "INPUT",
    );
    await saveIt(save);
    await waitFor(() => expect(submitted).toEqual([dateWorked]));
  });
});

// 25 hours apart: the two are never on the same calendar day.
const AHEAD = "Pacific/Kiritimati";
const BEHIND = "Pacific/Pago_Pago";

describe("a browser on another calendar day than the zone sent", () => {
  for (const [browser, sent] of [
    [AHEAD, BEHIND],
    [BEHIND, AHEAD],
  ] as const) {
    test(`${sent} decides today and the window, not ${browser}`, async () => {
      const zone = spyOn(Temporal.Now, "timeZoneId").mockReturnValue(browser);
      try {
        const today = Temporal.PlainDate.from(todayIn(sent));
        expect(localISODate()).not.toBe(today.toString());
        for (const { days, allowed } of [
          { days: -1, allowed: false },
          { days: 0, allowed: true },
          { days: 30, allowed: true },
          { days: 31, allowed: false },
        ]) {
          const { save } = await mountForm({
            dateWorked: today.subtract({ days }).toString(),
            role: "member",
            settings: policySettings({ timeEditWindowDays: 30 }),
            timezoneId: sent,
          });
          await screen.findAllByText(/30 days back|today or an earlier/u);
          expect({
            days,
            allowed: !isDisabledControl(save),
          }).toEqual({ days, allowed });
          await act(async () => {
            cleanup();
          });
        }
      } finally {
        zone.mockRestore();
      }
    });

    test(`the date picker marks today in ${sent}, not in ${browser}`, async () => {
      // At a month's end, so the browser's today is in another month.
      setSystemTime(new Date("2026-06-30T10:30:00.000Z"));
      const zone = spyOn(Temporal.Now, "timeZoneId").mockReturnValue(browser);
      try {
        const today = todayIn(sent);
        expect(localISODate().slice(0, 7)).not.toBe(today.slice(0, 7));
        const { save, submitted } = await mountForm({
          dateWorked: Temporal.PlainDate.from(today)
            .subtract({ days: 3 })
            .toString(),
          role: "member",
          settings: policySettings({ timeEditWindowDays: 30 }),
          timezoneId: sent,
        });
        await screen.findByText(/30 days back/u);
        await act(async () => {
          fireEvent.click(
            screen.getByRole("button", {
              name: (label) => label.startsWith(DATE_PICKER),
            }),
          );
        });
        await act(async () => {
          fireEvent.click(
            await screen.findByRole("button", { name: messages.common.today }),
          );
        });
        const marked = await screen.findByRole("gridcell", { current: "date" });
        expect(marked.dataset["date"]).toBe(today);
        expect(isDisabledControl(marked)).toBe(false);
        await act(async () => {
          fireEvent.click(marked);
        });
        await saveIt(save);
        await waitFor(() => expect(submitted).toEqual([today]));
      } finally {
        zone.mockRestore();
        setSystemTime();
      }
    });

    test(`an entry logged in ${sent} is judged there, not in ${browser}`, async () => {
      const { save, submitted } = await mountForm({
        dateWorked: todayIn(sent),
        role: "member",
        settings: policySettings({ timeEditWindowDays: 0 }),
        recordedIn: sent,
        timezoneId: browser,
      });
      await screen.findByText(/0 days back/u);
      await saveIt(save);
      await waitFor(() => expect(submitted).toEqual([todayIn(sent)]));
    });
  }
});

test("the day that begins while the calendar is open is today and can be picked", async () => {
  // A minute before midnight in the zone sent; the browser stays on 5 January.
  setSystemTime(new Date("2026-01-06T09:59:00.000Z"));
  const zone = spyOn(Temporal.Now, "timeZoneId").mockReturnValue(BEHIND);
  try {
    const { save, submitted } = await mountForm({
      dateWorked: "2026-01-06",
      role: "member",
      settings: policySettings({ timeEditWindowDays: 30 }),
      timezoneId: AHEAD,
    });
    await screen.findByText(/30 days back/u);
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: (label) => label.startsWith(DATE_PICKER),
        }),
      );
    });
    const marked = async () =>
      await screen.findByRole("gridcell", { current: "date" });
    expect((await marked()).dataset["date"]).toBe("2026-01-06");

    setSystemTime(new Date("2026-01-06T10:01:00.000Z"));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    const today = await marked();
    expect(today.dataset["date"]).toBe("2026-01-07");
    expect(isDisabledControl(today)).toBe(false);
    await act(async () => {
      fireEvent.click(today);
    });
    await saveIt(save);
    await waitFor(() => expect(submitted).toEqual(["2026-01-07"]));
  } finally {
    zone.mockRestore();
    setSystemTime();
  }
});
