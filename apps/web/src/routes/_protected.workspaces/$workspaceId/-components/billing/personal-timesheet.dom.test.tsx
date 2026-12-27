import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";

import type {
  TimeEntry,
  TimeEntrySuggestion,
} from "@stll/api-contract/time-entry-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const { useState } = await import("react");
const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient } = await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const {
  draftTimeEntry,
  seedTimeEntryForms,
  serveTimeEntries,
  TIME_ENTRY_MATTER,
  TIME_ENTRY_FORMS_CLIENT_CONFIG,
  TimeEntryFormsHost,
} = await import("@/__fixtures__/time-entry-forms");
const { citationCheckSettings } =
  await import("@/__fixtures__/citation-check-settings");
const { localISODate } = await import("@/lib/local-iso-date");
const { monthOf, shiftMonths } =
  await import("@/components/billing/month.logic");
const { useDayReading } = await import("@/lib/organization/day-reading");
const { LogTimeDialog } = await import("./log-time");
const { PersonalTimesheet } = await import("./personal-timesheet");
const { usePersonalTimesheet } = await import("./use-personal-timesheet");

const originalFetch = globalThis.fetch;

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const today = localISODate();
const lastMonth = shiftMonths(today, -1);

type TimesheetProps = { canLog: boolean; date: string };

const Timesheet = ({ canLog, date: opened }: TimesheetProps) => {
  const [date, setDate] = useState(opened);
  const [logDate, setLogDate] = useState<string | null>(null);
  const day = useDayReading(Temporal.Now.timeZoneId());
  const timesheet = usePersonalTimesheet({
    canLog,
    enabled: true,
    month: monthOf(date),
    today: day.today,
    workspaceId: TIME_ENTRY_MATTER.id,
  });
  return (
    <>
      <PersonalTimesheet
        onLogTime={canLog ? setLogDate : null}
        onShowDate={setDate}
        refusalOf={() => null}
        timesheet={timesheet}
        day={day}
        workspaceId={TIME_ENTRY_MATTER.id}
      />
      <LogTimeDialog
        date={logDate ?? today}
        onLogged={setDate}
        onOpenChange={() => setLogDate(null)}
        open={logDate !== null}
        workspaceId={TIME_ENTRY_MATTER.id}
      />
    </>
  );
};

type MountOptions = Partial<Parameters<typeof serveTimeEntries>[0]> & {
  canLog?: boolean;
  date?: string;
  role?: "owner" | "member";
};

const mountWithClient = (
  entries: TimeEntry[],
  { canLog = true, date = today, role = "owner", ...serve }: MountOptions = {},
) => {
  const writes = serveTimeEntries({ entries, ...serve });
  const client = seedTimeEntryForms(
    new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
    { role },
  );
  render(
    <TimeEntryFormsHost client={client} messages={messages}>
      <Timesheet canLog={canLog} date={date} />
    </TimeEntryFormsHost>,
  );
  return { client, writes };
};

const mountTimesheet = (...args: Parameters<typeof mountWithClient>) =>
  mountWithClient(...args).writes;

const press = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
  });
};

const openDialog = async (name: string | RegExp) => {
  await press(await screen.findByRole("button", { name }));
  return within(await screen.findByRole("dialog"));
};

const chooseAction = async (name: string, narrative: string) => {
  await press(
    await screen.findByRole("button", {
      name: `${messages.common.actions}: ${narrative}`,
    }),
  );
  await press(await screen.findByRole("menuitem", { name }));
};

const openEditor = async (narrative: string) => {
  await chooseAction(messages.common.edit, narrative);
  return within(await screen.findByRole("dialog"));
};

type FormQueries = Awaited<ReturnType<typeof openDialog>>;

const billable = (form: FormQueries) =>
  form
    .getByRole("checkbox", { name: messages.billing.billable })
    .getAttribute("aria-checked");

const save = async (form: FormQueries) => {
  const button = form.getByRole("button", { name: messages.common.save });
  await waitFor(() => expect(isDisabledControl(button)).toBe(false));
  await act(async () => {
    fireEvent.click(button);
  });
};

describe("the billable flag on the matter's time", () => {
  test("a new entry opens and saves billable", async () => {
    const writes = mountTimesheet([]);
    const form = await openDialog(messages.common.logTime);
    expect(billable(form)).toBe("true");
    await act(async () => {
      fireEvent.change(form.getByLabelText(messages.billing.duration), {
        target: { value: "45" },
      });
      fireEvent.change(form.getByLabelText(messages.common.description), {
        target: { value: "Draft notice" },
      });
    });
    await save(form);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes.at(0)).toMatchObject({
      method: "PUT",
      body: { billable: true, durationMinutes: 45 },
    });
  });

  test("editing a non-billable entry keeps it non-billable", async () => {
    const entries = [
      draftTimeEntry({ billable: false, dateWorked: localISODate() }),
    ];
    const writes = mountTimesheet(entries);
    const form = await openEditor("Review lease schedule");
    expect(billable(form)).toBe("false");
    await act(async () => {
      fireEvent.change(form.getByLabelText(messages.billing.duration), {
        target: { value: "45" },
      });
    });
    await save(form);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes.at(0)?.body).not.toHaveProperty("billable");
    expect(entries.at(0)).toMatchObject({
      billable: false,
      durationMinutes: 45,
    });
  });
});

test("saving an entry deleted or moved to another matter says so once and keeps what was typed", async () => {
  const entries = [draftTimeEntry({ dateWorked: localISODate() })];
  const writes = mountTimesheet(entries);
  const form = await openEditor("Review lease schedule");
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.duration), {
      target: { value: "45" },
    });
  });
  entries.length = 0;
  const toasts = spyOn(stellaToast, "add");
  try {
    await save(form);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This entry was deleted or moved elsewhere. What you typed is still here to copy.",
    );
    expect(toasts).toHaveBeenCalledTimes(1);
    expect(form.getByLabelText(messages.billing.duration)).toHaveProperty(
      "value",
      "45",
    );
  } finally {
    toasts.mockRestore();
  }
});

const CHANGED_AT = "2026-10-09T10:00:00.000Z";

test("an entry changed under the form comes back with its new values and what was typed", async () => {
  const entries = [draftTimeEntry({ dateWorked: localISODate() })];
  const writes = mountTimesheet(entries);
  const form = await openEditor("Review lease schedule");
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.duration), {
      target: { value: "45" },
    });
  });
  entries[0] = draftTimeEntry({
    dateWorked: localISODate(),
    narrative: "Review lease schedule and annex",
    updatedAt: CHANGED_AT,
  });
  const toasts = spyOn(stellaToast, "add");
  try {
    await save(form);
    await waitFor(() =>
      expect(
        within(screen.getByRole("dialog")).getByDisplayValue(
          "Review lease schedule and annex",
        ),
      ).toBeTruthy(),
    );
    expect(toasts.mock.calls).toMatchObject([
      [{ title: messages.billing.quickEntry.changed }],
    ]);
  } finally {
    toasts.mockRestore();
  }
  expect(entries.at(0)?.durationMinutes).toBe(30);
  const reopened = within(screen.getByRole("dialog"));
  expect(reopened.getByLabelText(messages.billing.duration)).toHaveProperty(
    "value",
    "0:45",
  );

  await save(reopened);
  await waitFor(() => expect(entries.at(0)?.durationMinutes).toBe(45));
  expect(writes.map(({ body }) => body)).toMatchObject([
    { expectedUpdatedAt: null, durationMinutes: 45 },
    { expectedUpdatedAt: CHANGED_AT, durationMinutes: 45 },
  ]);
  expect(writes.at(1)?.body).not.toHaveProperty("narrative");
});

/** Opens the entry, types 45 minutes and saves over what `meanwhile` stored. */
const saveOver = async (meanwhile: Partial<TimeEntry>) => {
  const entries = [draftTimeEntry({ dateWorked: localISODate() })];
  const writes = mountTimesheet(entries);
  const form = await openEditor("Review lease schedule");
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.duration), {
      target: { value: "45" },
    });
  });
  entries[0] = draftTimeEntry({
    dateWorked: localISODate(),
    updatedAt: CHANGED_AT,
    ...meanwhile,
  });
  await save(form);
  await waitFor(() => expect(writes).toHaveLength(1));
  return { entries, writes };
};

const minutesTyped = () =>
  within(screen.getByRole("dialog")).getByLabelText(messages.billing.duration);

const TAKE_TWO_HOURS = {
  name: messages.billing.quickEntry.useStored,
  description: "Changed meanwhile to: 2 hr",
};

test("the value someone else stored can be taken over, and is said no more", async () => {
  const { entries, writes } = await saveOver({ durationMinutes: 120 });
  const take = await screen.findByRole("button", TAKE_TWO_HOURS);
  await act(async () => {
    fireEvent.click(take);
  });

  const form = within(screen.getByRole("dialog"));
  expect(form.getByLabelText(messages.billing.duration)).toHaveProperty(
    "value",
    "2:00",
  );
  expect(screen.queryByRole("button", TAKE_TWO_HOURS) === null).toBe(true);
  // Typed over once more, it is said again.
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.duration), {
      target: { value: "3" },
    });
  });
  expect(screen.getByRole("button", TAKE_TWO_HOURS)).toBeTruthy();
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.duration), {
      target: { value: "2" },
    });
  });
  await save(form);
  await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
  expect(writes).toHaveLength(1);
  expect(entries.at(0)?.durationMinutes).toBe(120);
});

test("a field changed by both says what is stored before it is replaced", async () => {
  const { entries, writes } = await saveOver({ durationMinutes: 120 });

  expect(await screen.findByRole("button", TAKE_TWO_HOURS)).toBeTruthy();
  expect(minutesTyped()).toHaveProperty("value", "0:45");
  expect(entries.at(0)?.durationMinutes).toBe(120);

  await save(within(screen.getByRole("dialog")));
  await waitFor(() => expect(entries.at(0)?.durationMinutes).toBe(45));
  expect(writes.at(1)?.body).toMatchObject({ expectedUpdatedAt: CHANGED_AT });
});

test("an entry moved to another month keeps what was typed and is saved there", async () => {
  const { entries } = await saveOver({ dateWorked: lastMonth });

  await waitFor(() =>
    expect(
      screen.queryByRole("button", {
        name: `${messages.common.actions}: Review lease schedule`,
        hidden: true,
      }) === null,
    ).toBe(true),
  );
  expect(minutesTyped()).toHaveProperty("value", "0:45");
  await save(within(screen.getByRole("dialog")));
  await waitFor(() =>
    expect(entries.at(0)).toMatchObject({
      dateWorked: lastMonth,
      durationMinutes: 45,
    }),
  );
});

test("a form cannot be closed while the entry is read again", async () => {
  const held = Promise.withResolvers<undefined>();
  const read = Promise.withResolvers<undefined>();
  const entries = [draftTimeEntry({ dateWorked: today })];
  mountTimesheet(entries);
  const serve = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (
        request.method === "GET" &&
        new URL(request.url).pathname.endsWith("/entry-1")
      ) {
        read.resolve(undefined);
        await held.promise;
      }
      return await serve(request);
    },
    { preconnect: () => undefined },
  );
  const form = await openEditor("Review lease schedule");
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.duration), {
      target: { value: "45" },
    });
  });
  entries[0] = draftTimeEntry({
    dateWorked: today,
    updatedAt: CHANGED_AT,
  });
  await save(form);
  await read.promise;
  await act(async () => {
    fireEvent.click(form.getByRole("button", { name: messages.common.cancel }));
  });
  expect(screen.queryByRole("dialog") === null).toBe(false);
  await act(async () => {
    held.resolve(undefined);
  });
  await waitFor(() =>
    expect(
      within(screen.getByRole("dialog"))
        .getByLabelText(messages.billing.duration)
        .closest("[inert]") === null,
    ).toBe(true),
  );
  expect(
    within(screen.getByRole("dialog")).getByLabelText(
      messages.billing.duration,
    ),
  ).toHaveProperty("value", "0:45");
});

test("an entry handed in under the form keeps what was typed, to copy", async () => {
  const { writes } = await saveOver({ status: "submitted" });

  expect((await screen.findByRole("alert")).textContent).toBe(
    messages.billing.quickEntry.noLongerDraft,
  );
  expect(minutesTyped()).toHaveProperty("value", "45");
  expect(
    within(screen.getByRole("dialog"))
      .getByRole("button", { name: messages.common.save })
      .getAttribute("aria-disabled"),
  ).toBe("true");
  expect(writes).toHaveLength(1);
});

test("an entry handed in meanwhile is not deleted, and the question about it closes", async () => {
  const entries = [draftTimeEntry({ dateWorked: localISODate() })];
  const writes = mountTimesheet(entries);
  await chooseAction(messages.common.delete, "Review lease schedule");
  const dialog = within(await screen.findByRole("alertdialog"));
  entries[0] = draftTimeEntry({
    dateWorked: localISODate(),
    status: "submitted",
    updatedAt: CHANGED_AT,
  });
  await press(dialog.getByRole("button", { name: messages.common.delete }));
  await waitFor(() =>
    expect(screen.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(writes).toMatchObject([
    {
      method: "DELETE",
      body: { expectedStatus: "draft", expectedUpdatedAt: null },
    },
  ]);
  expect(entries).toHaveLength(1);
  // The row now says what became of it.
  expect(
    await screen.findByText(messages.billing.statuses.submitted),
  ).toBeTruthy();
});

const suggestionOf = (
  date: string,
  fingerprint: string,
): TimeEntrySuggestion => ({
  fingerprint,
  startedAt: `${date}T09:00:00.000Z`,
  endedAt: `${date}T09:30:00.000Z`,
  durationMinutes: 30,
  engagedMinutes: 30,
  alreadyCovered: false,
  billableByDefault: true,
  signalCount: 1,
  evidence: [],
});

test("a suggestion opened before midnight is logged on the day it showed", async () => {
  setSystemTime(new Date("2026-10-24T12:00:00.000Z"));
  try {
    const opened = localISODate();
    const writes = mountTimesheet([draftTimeEntry({ dateWorked: opened })], {
      date: opened,
      suggestionsOf: (date) =>
        date === opened ? [suggestionOf(opened, "suggestion")] : [],
    });
    const form = await openDialog(new RegExp(`^${messages.common.edit}`, "u"));
    setSystemTime(new Date("2026-10-25T12:00:00.000Z"));
    // Any render of the page reads the new day.
    await act(async () => {
      fireEvent.change(form.getByLabelText(messages.common.description), {
        target: { value: "Lease call" },
      });
    });
    await save(form);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes.at(0)).toMatchObject({
      method: "DECIDE",
      body: { date: opened, fingerprint: "suggestion" },
    });
  } finally {
    setSystemTime();
  }
});

test("a refused deletion says why once and keeps the entry", async () => {
  mountTimesheet([draftTimeEntry({ dateWorked: localISODate() })]);
  const answer = globalThis.fetch;
  const refused: string[] = [];
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const request = new Request(...args);
      if (request.method === "GET") {
        return await answer(...args);
      }
      refused.push(request.method);
      return Response.json(
        { code: "time_period_locked", message: "Period locked" },
        { status: 409 },
      );
    },
    { preconnect: answer.preconnect },
  );
  await chooseAction(messages.common.delete, "Review lease schedule");
  const dialog = within(await screen.findByRole("alertdialog"));
  const confirm = dialog.getByRole("button", { name: messages.common.delete });
  const toasts = spyOn(stellaToast, "add");
  try {
    await act(async () => {
      fireEvent.click(confirm);
    });
    await waitFor(() => expect(refused).toEqual(["DELETE"]));
    await waitFor(() => expect(toasts).toHaveBeenCalled());
    await waitFor(() => expect(isDisabledControl(confirm)).toBe(false));
    expect(toasts.mock.calls).toMatchObject([
      [{ title: messages.billing.quickEntry.periodLocked }],
    ]);
    expect(screen.queryByRole("alertdialog")).toBeTruthy();
    expect(screen.queryAllByText("Review lease schedule")).not.toEqual([]);
  } finally {
    toasts.mockRestore();
  }
});

const CLOSED_DAYS = [
  // Not even an approver changes a closed month.
  { role: "owner", closed: "month", says: messages.billing.month.closed },
  { role: "member", closed: "month", says: messages.billing.month.closed },
  { role: "member", closed: "window", says: messages.billing.month.tooOld },
] as const;

test.each(CLOSED_DAYS)(
  "an entry on a day past the $closed offers a $role no action and says why",
  async ({ role, closed, says }) => {
    const dateWorked =
      closed === "month"
        ? monthOf(lastMonth).end
        : Temporal.PlainDate.from(today).subtract({ days: 32 }).toString();
    const settings = {
      ...citationCheckSettings("hidden"),
      timeLockedThroughMonth: closed === "month" ? dateWorked : null,
    };
    mountTimesheet([draftTimeEntry({ dateWorked })], {
      date: dateWorked,
      role,
      settings: () => Response.json(settings),
    });
    // It holds for the whole month: said once, under its total.
    expect(await screen.findByText(`Logged by you · ${says}`)).toBeTruthy();
    const row =
      screen.getByText("Review lease schedule").closest("li") ??
      panic("No row for the entry");
    expect(within(row).queryAllByRole("button")).toEqual([]);
    expect(within(row).queryByText(says)).toBeNull();
  },
);

test("a month that is open in part says which of its entries are too old", async () => {
  setSystemTime(new Date("2026-10-31T12:00:00.000Z"));
  try {
    mountTimesheet(
      [
        draftTimeEntry({ id: "a", dateWorked: "2026-10-01", narrative: "Old" }),
        draftTimeEntry({ id: "b", dateWorked: "2026-10-30", narrative: "New" }),
        // Fixed by its status, which says so by itself.
        draftTimeEntry({
          id: "c",
          dateWorked: "2026-10-01",
          narrative: "Billed",
          status: "billed",
        }),
      ],
      {
        date: "2026-10-31",
        role: "member",
        settings: () =>
          Response.json({
            ...citationCheckSettings("hidden"),
            timeEditWindowDays: 14,
            timeLockedThroughMonth: null,
          }),
      },
    );
    expect(await screen.findByText(messages.billing.month.tooOld)).toBeTruthy();
    expect(
      screen
        .getAllByRole("listitem")
        .map(({ textContent }) => textContent)
        .filter((text) => text.includes(messages.billing.month.tooOld)),
    ).toEqual(["OldToo old to change30 min"]);
    expect(screen.getByText(messages.billing.month.loggedByYou)).toBeTruthy();
  } finally {
    setSystemTime();
  }
});

test("an entry on an open day keeps its actions while an earlier month is closed", async () => {
  const settings = {
    ...citationCheckSettings("hidden"),
    timeLockedThroughMonth: monthOf(lastMonth).end,
  };
  mountTimesheet([draftTimeEntry({ dateWorked: today })], {
    settings: () => Response.json(settings),
  });
  const form = await openEditor("Review lease schedule");
  expect(form.queryByRole("alert")).toBeNull();
  expect(screen.queryByText(messages.billing.month.closed)).toBeNull();
});

describe("the month", () => {
  test("totals every page of it, newest day first", async () => {
    const { start } = monthOf(lastMonth);
    const second = Temporal.PlainDate.from(start).add({ days: 1 }).toString();
    mountTimesheet(
      [
        draftTimeEntry({ id: "a", dateWorked: start, narrative: "Read" }),
        draftTimeEntry({
          id: "b",
          billable: false,
          dateWorked: start,
          durationMinutes: 45,
          narrative: "File",
        }),
        draftTimeEntry({
          id: "c",
          dateWorked: second,
          durationMinutes: 60,
          narrative: "Call",
        }),
        draftTimeEntry({ id: "d", dateWorked: today, narrative: "Later" }),
      ],
      { date: start, pageSize: 1 },
    );
    expect((await screen.findByRole("heading", { level: 2 })).textContent).toBe(
      "2 hr 15 min",
    );
    expect(
      screen.getByText("Logged by you · 45 min not billable"),
    ).toBeTruthy();
    const days = screen.getAllByRole("region");
    expect(
      days.map((day) =>
        within(day)
          .getAllByRole("listitem")
          .map((row) => row.textContent),
      ),
    ).toEqual([["Call1 hr"], ["FileNon-billable45 min", "Read30 min"]]);
    const dayNumbers = screen
      .getAllByRole("heading", { level: 3 })
      .map(({ textContent }) => /\d+/u.exec(textContent)?.at(0));
    expect(dayNumbers).toEqual(["2", "1"]);
  });

  test("without entries leads to the last one", async () => {
    mountTimesheet([
      draftTimeEntry({ dateWorked: lastMonth, durationMinutes: 45 }),
    ]);
    expect(await screen.findByText(messages.billing.month.noTime)).toBeTruthy();
    await press(screen.getByRole("button", { name: /^Last logged on /u }));
    expect((await screen.findByRole("heading", { level: 2 })).textContent).toBe(
      "45 min",
    );
  });

  test("of a matter without any time offers the first entry", async () => {
    mountTimesheet([]);
    expect(
      await screen.findByText(messages.billing.month.timeDescription),
    ).toBeTruthy();
    expect(screen.queryByText(messages.billing.month.noTime)).toBeNull();
    expect(
      screen.getAllByRole("button", { name: messages.common.logTime }),
    ).toHaveLength(1);
  });

  test("of a matter without any time has no part for suggestions that are not there", async () => {
    mountTimesheet([]);
    expect(
      await screen.findByText(messages.billing.month.timeDescription),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: new RegExp(`^${messages.common.today}`, "u"),
      }),
    ).toBeNull();
    expect(
      screen.queryByText(messages.billing.suggestions.noneThisDay),
    ).toBeNull();
  });

  /** A matter without any time, with two suggestions on one earlier day. */
  const mountSuggestedBefore = (days: number) => {
    const date = Temporal.PlainDate.from(today).subtract({ days }).toString();
    const writes = mountTimesheet([], {
      suggestionsOf: (asked) =>
        asked === date
          ? [suggestionOf(date, "first"), suggestionOf(date, "second")]
          : [],
    });
    const answer = globalThis.fetch;
    const rangesRead: string[] = [];
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        const { url } = new Request(...args);
        if (url.includes("/me/suggestions")) {
          rangesRead.push(url);
        }
        return await answer(...args);
      },
      { preconnect: () => undefined },
    );
    return { date, rangesRead, writes };
  };
  const findAccepts = async () =>
    await screen.findAllByRole("button", {
      name: new RegExp(`^${messages.common.accept}`, "u"),
    });

  test.each([
    { days: 1, reads: 1 },
    { days: 7, reads: 1 },
    { days: 8, reads: 2 },
    { days: 14, reads: 2 },
  ])(
    "of a matter without any time opens on what was suggested $days days ago",
    async ({ days, reads }) => {
      const { rangesRead } = mountSuggestedBefore(days);
      expect(await findAccepts()).toHaveLength(2);
      expect(
        screen.queryByText(messages.billing.month.timeDescription),
      ).toBeNull();
      expect(rangesRead).toHaveLength(reads);
    },
  );

  test("of a matter without any time looks no further back than two weeks", async () => {
    const { rangesRead } = mountSuggestedBefore(15);
    expect(
      await screen.findByText(messages.billing.month.timeDescription),
    ).toBeTruthy();
    expect(rangesRead).toHaveLength(2);
    expect(
      screen.queryByText(messages.billing.suggestions.noneThisDay),
    ).toBeNull();
  });

  test("keeps the earlier day open once one of its suggestions is accepted", async () => {
    const { date, writes } = mountSuggestedBefore(3);
    const [first] = await findAccepts();
    await press(first ?? panic("The day has no suggestion to accept"));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes.at(0)).toMatchObject({ method: "DECIDE", body: { date } });
    // The entry is there, so only the kept day can still show the other one.
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", {
          name: new RegExp(`^${messages.common.accept}`, "u"),
        }).length,
      ).toBe(1),
    );
    expect(
      screen.queryByRole("button", {
        name: new RegExp(`^${messages.common.today}`, "u"),
      }),
    ).toBeNull();
  });

  test("of a matter without any time stays a month in another month than today's", async () => {
    mountTimesheet([], {
      date: Temporal.PlainDate.from(today).subtract({ months: 1 }).toString(),
    });
    expect(await screen.findByText(messages.billing.month.noTime)).toBeTruthy();
    expect(
      screen.queryByText(messages.billing.month.timeDescription),
    ).toBeNull();
  });

  test("says that earlier suggestions could not be read again", async () => {
    const { client } = mountWithClient([]);
    expect(
      await screen.findByText(messages.billing.month.timeDescription),
    ).toBeTruthy();
    const answer = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>) =>
        new Request(...args).url.includes("/me/suggestions")
          ? new Response(null, { status: 503 })
          : await answer(...args),
      { preconnect: () => undefined },
    );
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(
      await screen.findByRole("button", { name: messages.common.retry }),
    ).toBeTruthy();
  });

  test("names the earlier day it opened on, not today", async () => {
    const { date } = mountSuggestedBefore(3);
    await findAccepts();
    const dayOfMonth = Temporal.PlainDate.from(date).day;
    expect(
      screen.getByRole("button", {
        name: new RegExp(`(^|\\D)${dayOfMonth}(\\D|$)`, "u"),
      }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: new RegExp(`^${messages.common.today}`, "u"),
      }),
    ).toBeNull();
  });

  test("says that earlier suggestions could not be read", async () => {
    mountTimesheet([]);
    const answer = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>) =>
        new Request(...args).url.includes("/me/suggestions")
          ? new Response(null, { status: 503 })
          : await answer(...args),
      { preconnect: () => undefined },
    );
    expect(
      await screen.findByText(messages.billing.month.timeDescription),
    ).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: messages.common.retry }),
    ).toBeTruthy();
  });

  test("without any time asks no one to log it who may not", async () => {
    mountTimesheet([], { canLog: false });
    expect(await screen.findByText(messages.billing.month.noTime)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: messages.common.logTime }),
    ).toBeNull();
  });

  test("that could not be read says so and never reads as empty", async () => {
    mountTimesheet([draftTimeEntry({ dateWorked: today })]);
    globalThis.fetch = Object.assign(
      async () => new Response(null, { status: 503 }),
      {
        preconnect: () => undefined,
      },
    );
    expect(
      (await screen.findAllByRole("button", { name: messages.common.retry }))
        .length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText(messages.billing.month.noTime)).toBeNull();
    expect(
      screen.queryByText(messages.billing.month.timeDescription),
    ).toBeNull();
  });

  test("a day's own action logs time on that day", async () => {
    mountTimesheet([draftTimeEntry({ dateWorked: today })]);
    const form = await openDialog(/^Log time: /u);
    expect(
      form.getByRole("heading", { name: messages.common.logTime }),
    ).toBeTruthy();
  });
});
