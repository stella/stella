import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { Temporal } from "@stll/time";

import {
  isDisabledControl,
  pressWhenEnabled,
} from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient } = await import("@tanstack/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const {
  openQuickEntryScope,
  seedTimeEntryForms,
  serveTimeEntries,
  TIME_ENTRY_MATTER,
  TIME_ENTRY_FORMS_CLIENT_CONFIG,
  TimeEntryFormsHost,
} = await import("@/__fixtures__/time-entry-forms");
const { useQuickEntryStore } =
  await import("@/lib/workspaces/quick-entry-store");
const { todayIn } = await import("@/components/billing/work-week.logic");
const { entitySummariesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { default: QuickEntryDialog } = await import("./quick-entry-dialog");

const originalFetch = globalThis.fetch;

afterEach(async () => {
  await act(async () => {
    cleanup();
    useQuickEntryStore.setState({ dialog: { status: "closed" } });
  });
  globalThis.fetch = originalFetch;
});
afterAll(unregisterDomEnvironment);

const pickMatter = async (picker: HTMLElement) => {
  await act(async () => {
    picker.focus();
    fireEvent.keyDown(picker, { key: "ArrowDown" });
  });
  const option = await screen.findByRole("option", {
    name: TIME_ENTRY_MATTER.name,
  });
  await act(async () => {
    fireEvent.click(option);
  });
};

test("quick entry opens and saves billable, and again for the next entry", async () => {
  const writes = serveTimeEntries({ entries: [] });
  useQuickEntryStore.getState().openDialog(openQuickEntryScope);
  render(
    <TimeEntryFormsHost
      client={seedTimeEntryForms(
        new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
      )}
      messages={messages}
    >
      <QuickEntryDialog />
    </TimeEntryFormsHost>,
  );
  const dialog = within(await screen.findByRole("dialog"));
  await pickMatter(dialog.getByLabelText(messages.common.matter));
  const billable = () =>
    dialog
      .getByRole("checkbox", { name: messages.billing.billable })
      .getAttribute("aria-checked");

  const duration = () =>
    dialog.getByLabelText<HTMLInputElement>(messages.billing.duration).value;

  for (const [index, { typed, minutes }] of [
    { typed: "45", minutes: 45 },
    { typed: "1:10", minutes: 70 },
  ].entries()) {
    expect(billable()).toBe("true");
    expect(duration()).toBe("");
    await act(async () => {
      fireEvent.change(dialog.getByLabelText(messages.billing.duration), {
        target: { value: typed },
      });
      fireEvent.change(dialog.getByLabelText(messages.common.description), {
        target: { value: "Draft notice" },
      });
    });
    await pressWhenEnabled(() =>
      dialog.getByRole("button", {
        name: messages.billing.quickEntry.saveAndNew,
      }),
    );
    await waitFor(() => expect(writes).toHaveLength(index + 1));
    expect(writes.at(-1)).toMatchObject({
      method: "PUT",
      body: { billable: true, durationMinutes: minutes },
    });
    await waitFor(() =>
      expect(dialog.queryByDisplayValue("Draft notice") === null).toBe(true),
    );
  }
});

test("an unfinished duration is not dropped with the matter unasked", async () => {
  serveTimeEntries({ entries: [] });
  useQuickEntryStore.getState().openDialog(openQuickEntryScope);
  render(
    <TimeEntryFormsHost
      client={seedTimeEntryForms(
        new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
      )}
      messages={messages}
    >
      <QuickEntryDialog />
    </TimeEntryFormsHost>,
  );
  const dialog = within(await screen.findByRole("dialog"));
  const matter = dialog.getByLabelText(messages.common.matter);
  await pickMatter(matter);
  await act(async () => {
    fireEvent.change(dialog.getByLabelText(messages.billing.duration), {
      target: { value: "1:" },
    });
  });
  await act(async () => {
    fireEvent.change(matter, { target: { value: "" } });
  });
  expect(
    await screen.findByRole("alertdialog", {
      name: messages.common.unsavedChanges,
    }),
  ).toBeDefined();
  expect(screen.queryByDisplayValue("1:")).toBeTruthy();
});

test("a refused quick entry says why once and keeps the form", async () => {
  serveTimeEntries({ entries: [] });
  const answer = globalThis.fetch;
  const refused: string[] = [];
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const request = new Request(...args);
      if (request.method !== "PUT") {
        return await answer(...args);
      }
      refused.push(new URL(request.url).pathname);
      return Response.json(
        { code: "time_period_locked", message: "Period locked" },
        { status: 409 },
      );
    },
    { preconnect: answer.preconnect },
  );
  useQuickEntryStore.getState().openDialog(openQuickEntryScope);
  render(
    <TimeEntryFormsHost
      client={seedTimeEntryForms(
        new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
      )}
      messages={messages}
    >
      <QuickEntryDialog />
    </TimeEntryFormsHost>,
  );
  const dialog = within(await screen.findByRole("dialog"));
  await pickMatter(dialog.getByLabelText(messages.common.matter));
  await act(async () => {
    fireEvent.change(dialog.getByLabelText(messages.billing.duration), {
      target: { value: "45" },
    });
    fireEvent.change(dialog.getByLabelText(messages.common.description), {
      target: { value: "Draft notice" },
    });
  });
  const save = dialog.getByRole("button", {
    name: messages.billing.quickEntry.saveAndNew,
  });
  await waitFor(() => expect(isDisabledControl(save)).toBe(false));
  // The settings stand-in fails on purpose and has a notice of its own.
  const noticesBefore = dialog.queryAllByRole("alert").length;
  const toasts = spyOn(stellaToast, "add");
  try {
    await act(async () => {
      fireEvent.click(save);
    });
    await waitFor(() => expect(refused).toHaveLength(1));
    await waitFor(() => expect(toasts).toHaveBeenCalled());
    await waitFor(() => expect(isDisabledControl(save)).toBe(false));
    expect(toasts.mock.calls).toMatchObject([
      [{ title: messages.billing.quickEntry.periodLocked }],
    ]);
    expect(dialog.queryAllByRole("alert")).toHaveLength(noticesBefore);
    expect(dialog.queryByDisplayValue("Draft notice")).toBeTruthy();
    expect(dialog.queryByDisplayValue("45")).toBeTruthy();
  } finally {
    toasts.mockRestore();
  }
});

// 25 hours apart: the two are never on the same calendar day.
for (const [browser, profile] of [
  ["Pacific/Kiritimati", "Pacific/Pago_Pago"],
  ["Pacific/Pago_Pago", "Pacific/Kiritimati"],
] as const) {
  test(`quick entry in ${browser} opens on today in the profile zone ${profile}`, async () => {
    const zone = spyOn(Temporal.Now, "timeZoneId").mockReturnValue(browser);
    try {
      const writes = serveTimeEntries({ entries: [] });
      const client = seedTimeEntryForms(
        new QueryClient(TIME_ENTRY_FORMS_CLIENT_CONFIG),
      );
      client.setQueryData(
        entitySummariesOptions(TIME_ENTRY_MATTER.id).queryKey,
        [],
      );
      useQuickEntryStore.getState().openDialog(openQuickEntryScope);
      render(
        <TimeEntryFormsHost
          client={client}
          messages={messages}
          timezoneId={profile}
        >
          <QuickEntryDialog />
        </TimeEntryFormsHost>,
      );
      const dialog = within(await screen.findByRole("dialog"));
      await pickMatter(dialog.getByLabelText(messages.common.matter));
      await act(async () => {
        fireEvent.change(dialog.getByLabelText(messages.billing.duration), {
          target: { value: "45" },
        });
        fireEvent.change(dialog.getByLabelText(messages.common.description), {
          target: { value: "Draft notice" },
        });
      });
      await pressWhenEnabled(() =>
        dialog.getByRole("button", {
          name: messages.billing.quickEntry.saveAndAddExpense,
        }),
      );
      await waitFor(() => expect(writes).toHaveLength(1));
      expect(writes.at(0)?.body).toMatchObject({
        dateWorked: todayIn(profile),
        timezoneId: profile,
      });
      // The expense that follows is sent with the same zone.
      fireEvent.click(
        await dialog.findByRole("button", {
          name: (name) =>
            name.startsWith(messages.billing.expenses.dateIncurred),
        }),
      );
      // The floating calendar is not laid out here, so it has no visible roles.
      await waitFor(() =>
        expect(
          document.querySelector(
            `button[data-date="${todayIn(profile)}"][aria-current="date"]`,
          ) === null,
        ).toBe(false),
      );
    } finally {
      zone.mockRestore();
    }
  });
}
