import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";

import type { TimeEntry } from "@stll/api-contract/time-entry-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/workspaces" });

const { Suspense } = await import("react");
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
const { PersonalTimesheetDay } = await import("./personal-timesheet-day");

const originalFetch = globalThis.fetch;

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const mountDay = (entries: TimeEntry[]) => {
  const writes = serveTimeEntries({ entries });
  render(
    <TimeEntryFormsHost
      client={seedTimeEntryForms(
        new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
      )}
      messages={messages}
    >
      <Suspense fallback={null}>
        <PersonalTimesheetDay
          date={localISODate()}
          logTimeRefusal={null}
          workspaceId={TIME_ENTRY_MATTER.id}
        />
      </Suspense>
    </TimeEntryFormsHost>,
  );
  return writes;
};

const openDialog = async (name: string) => {
  const [action] = await screen.findAllByRole("button", { name });
  if (action === undefined) {
    throw new TypeError(`Expected the ${name} action`);
  }
  await act(async () => {
    fireEvent.click(action);
  });
  return within(await screen.findByRole("dialog"));
};

type FormQueries = Awaited<ReturnType<typeof openDialog>>;

const billable = (form: FormQueries) =>
  form
    .getByRole("checkbox", { name: messages.billing.billable })
    .getAttribute("aria-checked");

const save = async (form: FormQueries) => {
  await pressWhenEnabled(() =>
    form.getByRole("button", { name: messages.common.save }),
  );
};

describe("the billable flag on the matter's day", () => {
  test("a new entry opens and saves billable", async () => {
    const writes = mountDay([]);
    const form = await openDialog(messages.common.logTime);
    expect(billable(form)).toBe("true");
    await act(async () => {
      fireEvent.change(form.getByLabelText(messages.billing.minutes), {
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
    const writes = mountDay(entries);
    const form = await openDialog(
      `${messages.common.edit}: Review lease schedule`,
    );
    expect(billable(form)).toBe("false");
    await act(async () => {
      fireEvent.change(form.getByLabelText(messages.billing.minutes), {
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
  const writes = mountDay(entries);
  const form = await openDialog(
    `${messages.common.edit}: Review lease schedule`,
  );
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.minutes), {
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
    expect(form.getByLabelText(messages.billing.minutes)).toHaveProperty(
      "value",
      "45",
    );
  } finally {
    toasts.mockRestore();
  }
});

test("a refused deletion says why once and keeps the entry", async () => {
  mountDay([draftTimeEntry({ dateWorked: localISODate() })]);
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
  const [remove] = await screen.findAllByRole("button", {
    name: `${messages.common.delete}: Review lease schedule`,
  });
  if (remove === undefined) {
    throw new TypeError("Expected the delete action");
  }
  await act(async () => {
    fireEvent.click(remove);
  });
  const dialog = within(await screen.findByRole("alertdialog"));
  const confirm = dialog.getByRole("button", { name: messages.common.delete });
  const toasts = spyOn(stellaToast, "add");
  try {
    await act(async () => {
      fireEvent.click(confirm);
    });
    await waitFor(() => expect(refused).toEqual(["DELETE"]));
    await waitFor(() => expect(toasts).toHaveBeenCalled());
    await waitFor(() =>
      expect(confirm.getAttribute("aria-disabled")).toBeNull(),
    );
    expect(toasts.mock.calls).toMatchObject([
      [{ title: messages.billing.quickEntry.periodLocked }],
    ]);
    expect(screen.queryByRole("alertdialog")).toBeTruthy();
    expect(screen.queryAllByText("Review lease schedule")).not.toEqual([]);
  } finally {
    toasts.mockRestore();
  }
});

test("an entry on a closed day opens locked, with the reason", async () => {
  const dateWorked = Temporal.PlainDate.from(localISODate())
    .subtract({ days: 32 })
    .toString();
  const writes = serveTimeEntries({
    entries: [draftTimeEntry({ dateWorked })],
    settings: () => Response.json(citationCheckSettings("hidden")),
  });
  render(
    <TimeEntryFormsHost
      client={seedTimeEntryForms(
        new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
        { role: "member" },
      )}
      messages={messages}
    >
      <Suspense fallback={null}>
        <PersonalTimesheetDay
          date={dateWorked}
          logTimeRefusal={null}
          workspaceId={TIME_ENTRY_MATTER.id}
        />
      </Suspense>
    </TimeEntryFormsHost>,
  );
  const form = await openDialog(
    `${messages.common.edit}: Review lease schedule`,
  );
  expect((await form.findByRole("alert")).textContent).toContain(
    "This entry is more than 30 days old",
  );
  expect(form.getByLabelText(messages.common.date).tagName).toBe("OUTPUT");
  const button = form.getByRole("button", { name: messages.common.save });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    fireEvent.click(button);
  });
  expect(writes).toEqual([]);
});

const YESTERDAY = Temporal.PlainDate.from(localISODate())
  .subtract({ days: 1 })
  .toString();
const CHANGED_AT = "2026-10-09T10:00:00.000Z";

test("an entry changed under the form comes back with its new values and what was typed", async () => {
  const entries = [draftTimeEntry({ dateWorked: localISODate() })];
  const writes = mountDay(entries);
  const form = await openDialog(
    `${messages.common.edit}: Review lease schedule`,
  );
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.minutes), {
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
    await screen.findByDisplayValue("Review lease schedule and annex");
    expect(toasts.mock.calls).toMatchObject([
      [{ title: messages.billing.quickEntry.changed }],
    ]);
  } finally {
    toasts.mockRestore();
  }
  expect(entries.at(0)?.durationMinutes).toBe(30);

  await save(within(screen.getByRole("dialog")));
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
  const writes = mountDay(entries);
  const form = await openDialog(
    `${messages.common.edit}: Review lease schedule`,
  );
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.minutes), {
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
  within(screen.getByRole("dialog")).getByLabelText(messages.billing.minutes);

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
  expect(form.getByLabelText(messages.billing.hours)).toHaveProperty(
    "value",
    "2",
  );
  expect(screen.queryByRole("button", TAKE_TWO_HOURS) === null).toBe(true);
  // Typed over once more, it is said again.
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.hours), {
      target: { value: "3" },
    });
  });
  expect(screen.getByRole("button", TAKE_TWO_HOURS)).toBeTruthy();
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.hours), {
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
  expect(minutesTyped()).toHaveProperty("value", "45");
  expect(entries.at(0)?.durationMinutes).toBe(120);

  await save(within(screen.getByRole("dialog")));
  await waitFor(() => expect(entries.at(0)?.durationMinutes).toBe(45));
  expect(writes.at(1)?.body).toMatchObject({ expectedUpdatedAt: CHANGED_AT });
});

test("an entry moved to another day keeps what was typed and is saved there", async () => {
  const { entries } = await saveOver({ dateWorked: YESTERDAY });

  await waitFor(() =>
    expect(
      screen.queryByRole("button", {
        name: `${messages.common.edit}: Review lease schedule`,
        hidden: true,
      }) === null,
    ).toBe(true),
  );
  expect(minutesTyped()).toHaveProperty("value", "45");
  await save(within(screen.getByRole("dialog")));
  await waitFor(() =>
    expect(entries.at(0)).toMatchObject({
      dateWorked: YESTERDAY,
      durationMinutes: 45,
    }),
  );
});

test("a form cannot be closed while the entry is read again", async () => {
  const held = Promise.withResolvers<undefined>();
  const read = Promise.withResolvers<undefined>();
  const entries = [draftTimeEntry({ dateWorked: localISODate() })];
  mountDay(entries);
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
  const form = await openDialog(
    `${messages.common.edit}: Review lease schedule`,
  );
  await act(async () => {
    fireEvent.change(form.getByLabelText(messages.billing.minutes), {
      target: { value: "45" },
    });
  });
  entries[0] = draftTimeEntry({
    dateWorked: localISODate(),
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
        .getByLabelText(messages.billing.minutes)
        .closest("[inert]") === null,
    ).toBe(true),
  );
  expect(
    within(screen.getByRole("dialog")).getByLabelText(messages.billing.minutes),
  ).toHaveProperty("value", "45");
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
  const writes = mountDay(entries);
  await pressWhenEnabled(() =>
    screen.getByRole("button", {
      name: `${messages.common.delete}: Review lease schedule`,
    }),
  );
  const dialog = within(await screen.findByRole("alertdialog"));
  entries[0] = draftTimeEntry({
    dateWorked: localISODate(),
    status: "submitted",
    updatedAt: CHANGED_AT,
  });
  await pressWhenEnabled(() =>
    dialog.getByRole("button", { name: messages.common.delete }),
  );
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
});
