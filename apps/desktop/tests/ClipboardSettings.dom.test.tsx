import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { ClipboardSettingsSnapshot } from "../src/clipboard/clipboard-types";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { ClipboardSettingsSections } =
  await import("../src/mainview/ClipboardSettings");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");

afterEach(() => {
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const { clipboard, clipboardSettings } = defaultMessages;
const STORED: ClipboardSettingsSnapshot = {
  captureStatus: "active",
  groupLimit: 12,
  groups: [],
  retention: "month",
  revision: 4,
  screenCapture: "hidden",
  sourceAppExclusionLimit: 64,
  sourceAppExclusions: [],
};

test.each([
  {
    name: "is refused",
    refuse: () => {
      throw new Error("The store is locked");
    },
  },
  { name: "has an unreadable answer", refuse: () => null },
])(
  "a shorter period that $name keeps the question open",
  async ({ refuse }) => {
    const sent: unknown[] = [];
    let answer: () => ClipboardSettingsSnapshot | null = refuse;
    mockIPC(
      (command, args) => {
        switch (command) {
          case "clipboard_get_settings":
            return STORED;
          case "clipboard_set_retention":
            sent.push(args);
            return answer();
          default:
            return null;
        }
      },
      { shouldMockEvents: true },
    );
    const view = render(
      <DesktopIntlProvider language="en" messages={defaultMessages}>
        <ClipboardSettingsSections />
      </DesktopIntlProvider>,
    );
    const period = await view.findByRole("combobox", {
      name: clipboard.retention,
    });
    await act(async () => {
      fireEvent.click(period);
    });
    const week = await view.findByRole("option", {
      name: clipboard.retentionWeek,
    });
    await act(async () => {
      fireEvent.pointerDown(week);
      fireEvent.click(week);
    });
    const dialog = await view.findByRole("alertdialog");
    expect(sent).toEqual([]);

    const confirm = within(dialog).getByRole("button", {
      name: clipboard.deleteOlderClips,
    });
    await act(async () => {
      fireEvent.click(confirm);
    });
    const failure = await within(dialog).findByRole("alert");
    expect(failure.textContent).toBe(clipboardSettings.errorSave);
    expect(view.getAllByRole("alert", { hidden: true })).toEqual([failure]);
    expect(sent).toEqual([{ retention: "week" }]);
    expect(period.textContent).toContain(clipboard.retentionMonth);

    answer = () => ({ ...STORED, retention: "week", revision: 5 });
    await act(async () => {
      fireEvent.click(confirm);
    });
    await waitFor(() =>
      expect(view.queryByRole("alertdialog") === null).toBe(true),
    );
    expect(sent).toHaveLength(2);
    expect(period.textContent).toContain(clipboard.retentionWeek);
  },
);
