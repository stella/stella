import { TaggedError } from "better-result";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import { SAVE_ANSWER_WAIT_MS } from "@/hooks/open-work";
import type { UnsavedWorkBlocker } from "@/hooks/use-unsaved-work";

registerDomEnvironment();

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ToastProvider } = await import("@stll/ui/toast");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { LeaveConfirmDialog } = await import("./leave-confirm-dialog");

afterEach(async () => {
  restoreRealTimers();
  await act(async () => cleanup());
});
afterAll(async () => await unregisterDomEnvironment());

const messages = await loadLocaleMessages("en");
const DISCARD = "Drop the draft";
const SAVE_FAILED = "The draft was not saved";
const { goBackToEditing, saveAndLeave } = messages.common;

class SaveCrashError extends TaggedError("SaveCrashError")<{
  message: string;
}> {}

/** A navigation that waits for an answer. */
const navigation = () => ({
  status: "blocked" as const,
  proceed: mock(() => {}),
  reset: mock(() => {}),
});

/** The dialog over an editor whose save ends when the test says so. */
const openDialog = (blocker: UnsavedWorkBlocker) => {
  const answered = Promise.withResolvers<boolean>();
  const save = mock(async () => await answered.promise);
  const dialog = (current: UnsavedWorkBlocker) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ToastProvider closeLabel="Close notification">
        <LeaveConfirmDialog
          blocker={current}
          discardLabel={DISCARD}
          save={save}
          saveFailedTitle={SAVE_FAILED}
        />
      </ToastProvider>
    </IntlProvider>
  );
  const { rerender } = render(dialog(blocker));
  return {
    answered,
    save,
    ask: (next: UnsavedWorkBlocker) => rerender(dialog(next)),
  };
};

const button = (name: string) => screen.getByRole("button", { name });
const press = async (name: string) =>
  await act(async () => {
    fireEvent.click(button(name));
  });
const pressEscape = async () =>
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
  });
const isBusy = () => button(saveAndLeave).getAttribute("aria-busy") === "true";

const OTHER_CHOICES = {
  Escape: pressEscape,
  "going back to editing": async () => await press(goBackToEditing),
  "dropping the changes": async () => await press(DISCARD),
  "saving again": async () => await press(saveAndLeave),
} as const;

for (const [name, choose] of Object.entries(OTHER_CHOICES)) {
  test(`${name} does nothing while the save runs`, async () => {
    const asked = navigation();
    const { answered, save } = openDialog(asked);
    await press(saveAndLeave);
    expect(isBusy()).toBe(true);

    await choose();
    expect(asked.proceed).not.toHaveBeenCalled();
    expect(asked.reset).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(1);

    await act(async () => answered.resolve(true));
    expect(asked.proceed).toHaveBeenCalledTimes(1);
    expect(asked.reset).not.toHaveBeenCalled();
  });
}

for (const { name, choose, answer } of [
  {
    name: "going back to editing",
    choose: OTHER_CHOICES["going back to editing"],
    answer: "reset",
  },
  {
    name: "dropping the changes",
    choose: OTHER_CHOICES["dropping the changes"],
    answer: "proceed",
  },
] as const) {
  test(`${name} is possible again once the save's answer is late`, async () => {
    jest.useFakeTimers();
    const asked = navigation();
    openDialog(asked);
    await press(saveAndLeave);
    await act(async () => {
      jest.advanceTimersByTime(SAVE_ANSWER_WAIT_MS);
    });

    await choose();
    expect(asked[answer]).toHaveBeenCalledTimes(1);
  });
}

test("opening keeps the first key press on going back to editing", async () => {
  openDialog(navigation());
  await waitFor(() => {
    expect(document.activeElement).toBe(button(goBackToEditing));
  });
});

test("Escape goes back to editing while nothing is saved", async () => {
  const asked = navigation();
  openDialog(asked);
  await pressEscape();

  expect(asked.reset).toHaveBeenCalledTimes(1);
  expect(asked.proceed).not.toHaveBeenCalled();
});

test("a save that did not store everything goes back to editing", async () => {
  const asked = navigation();
  const { answered } = openDialog(asked);
  await press(saveAndLeave);
  await act(async () => answered.resolve(false));

  expect(asked.reset).toHaveBeenCalledTimes(1);
  expect(asked.proceed).not.toHaveBeenCalled();
});

test("a save that throws goes back to editing and says so", async () => {
  const asked = navigation();
  const { answered, ask } = openDialog(asked);
  await press(saveAndLeave);
  await act(async () =>
    answered.reject(new SaveCrashError({ message: "The save crashed" })),
  );

  await waitFor(() => expect(asked.reset).toHaveBeenCalledTimes(1));
  expect(asked.proceed).not.toHaveBeenCalled();
  await screen.findByText(SAVE_FAILED);

  // The next navigation is asked about anew.
  ask({ status: "idle" });
  ask(navigation());
  expect(isBusy()).toBe(false);
});

for (const saved of [true, false]) {
  test(`a save that answers ${saved} leaves a later navigation to its own answer`, async () => {
    const first = navigation();
    const later = navigation();
    const { answered, ask } = openDialog(first);
    await press(saveAndLeave);
    ask(later);
    // The save still runs, so the later navigation waits for it as well.
    expect(isBusy()).toBe(true);
    await press(DISCARD);
    expect(later.proceed).not.toHaveBeenCalled();

    await act(async () => answered.resolve(saved));
    for (const { proceed, reset } of [first, later]) {
      expect(proceed).not.toHaveBeenCalled();
      expect(reset).not.toHaveBeenCalled();
    }
    expect(isBusy()).toBe(false);
    await press(DISCARD);
    expect(later.proceed).toHaveBeenCalledTimes(1);
  });
}
