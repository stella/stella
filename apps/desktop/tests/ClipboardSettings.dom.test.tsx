import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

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
  await unregisterDomEnvironment();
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

test.each([true, false])(
  "retention uses the reported encrypted store status (%s)",
  async (encryptedHistory) => {
    mockIPC(
      (command) =>
        command === "clipboard_get_settings"
          ? { ...STORED, encryptedHistory }
          : null,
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
    const line = view.queryByText(clipboard.encryptedHistory);
    expect(line !== null).toBe(encryptedHistory);
    expect(period.getAttribute("aria-describedby")).toBe(line?.id ?? null);
    expect(view.queryByText(clipboardSettings.retentionDescription)).toBeNull();
    const details = view.getByRole("button", { name: clipboard.retention });
    await act(async () => {
      fireEvent.click(details);
    });
    const explanation = await view.findByText(
      clipboardSettings.retentionDescription,
    );
    expect(explanation.textContent).toContain(
      "Clips you name, put in a group or keep when deleting a group stay.",
    );
  },
);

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

test("a confirmed shorter period is the last write while earlier choices still save", async () => {
  const sent: unknown[] = [];
  const answers: PromiseWithResolvers<ClipboardSettingsSnapshot>[] = [];
  mockIPC(
    async (command, args) => {
      switch (command) {
        case "clipboard_get_settings":
          return { ...STORED, retention: "week" };
        case "clipboard_set_retention": {
          sent.push(args);
          const answer = Promise.withResolvers<ClipboardSettingsSnapshot>();
          answers.push(answer);
          return await answer.promise;
        }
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
  const pick = async (name: string) => {
    await act(async () => {
      fireEvent.click(period);
    });
    const option = await view.findByRole("option", { name });
    await act(async () => {
      fireEvent.pointerDown(option);
      fireEvent.click(option);
    });
  };
  const answerWrite = async (
    index: number,
    retention: ClipboardSettingsSnapshot["retention"],
  ) => {
    await waitFor(() => expect(answers.length).toBeGreaterThan(index));
    await act(async () => {
      answers.at(index)?.resolve({ ...STORED, retention, revision: 5 + index });
    });
  };
  await pick(clipboard.retentionMonth);
  await pick(clipboard.retentionYear);
  await pick(clipboard.retentionWeek);
  const dialog = await view.findByRole("alertdialog");
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: clipboard.deleteOlderClips }),
    );
  });
  expect(sent).toEqual([{ retention: "month" }]);

  await answerWrite(0, "month");
  await answerWrite(1, "year");
  await answerWrite(2, "week");
  await waitFor(() =>
    expect(view.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(sent).toEqual([
    { retention: "month" },
    { retention: "year" },
    { retention: "week" },
  ]);
  expect(period.textContent).toContain(clipboard.retentionWeek);
});

test("a shorter period is confirmed while an unrelated setting never answers", async () => {
  mockIPC(
    async (command) => {
      switch (command) {
        case "clipboard_get_settings":
          return STORED;
        case "clipboard_set_capture_status":
          return await Promise.withResolvers<ClipboardSettingsSnapshot>()
            .promise;
        case "clipboard_set_retention":
          return { ...STORED, retention: "week", revision: 5 };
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
  const capture = await view.findByRole("switch", {
    // The row's whole text is the label, its description included.
    name: (name) => name.startsWith(clipboardSettings.capture),
  });
  await act(async () => {
    fireEvent.click(capture);
  });
  const period = view.getByRole("combobox", { name: clipboard.retention });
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
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: clipboard.deleteOlderClips }),
    );
  });
  await waitFor(() =>
    expect(view.queryByRole("alertdialog") === null).toBe(true),
  );
  expect(period.textContent).toContain(clipboard.retentionWeek);
});

test.each(["saved", "refused", "second refused"] as const)(
  "the group handle moves with the keyboard and only announces a confirmed order (%s)",
  async (outcome) => {
    const saved = outcome !== "refused";
    const queued = outcome === "second refused";
    const firstSave = Promise.withResolvers<ClipboardSettingsSnapshot | null>();
    const secondSave =
      Promise.withResolvers<ClipboardSettingsSnapshot | null>();
    const { CLIPBOARD_GROUP_COLOR_PRESETS: colors } =
      await import("../src/clipboard/clipboard-style");
    const first = { id: "a", name: "Lease", color: colors[0] };
    const second = { id: "b", name: "Review", color: colors[1] };
    let stored = { ...STORED, groups: [first, second] };
    const sent: unknown[] = [];
    mockIPC(
      async (command, args) => {
        if (command === "clipboard_get_settings") {
          return stored;
        }
        if (command === "clipboard_move_group") {
          sent.push(args);
          return await (sent.length === 1
            ? firstSave.promise
            : secondSave.promise);
        }
        return null;
      },
      { shouldMockEvents: true },
    );
    const view = render(
      <DesktopIntlProvider language="en" messages={defaultMessages}>
        <ClipboardSettingsSections />
      </DesktopIntlProvider>,
    );
    const handle = await view.findByRole("button", { name: "Reorder Lease" });
    await act(async () => {
      handle.focus();
      fireEvent.keyDown(handle, { key: "ArrowDown" });
    });
    await waitFor(() => expect(sent).toEqual([{ id: "a", index: 1 }]));
    const announcements = () =>
      Array.from(
        view.container.querySelectorAll("[aria-live]"),
        (node) => node.textContent,
      ).join(" ");
    const other = view.getByRole("button", { name: "Reorder Review" });
    if (queued) {
      await act(async () => {
        other.focus();
        fireEvent.keyDown(other, { key: "ArrowDown" });
      });
      expect(sent).toHaveLength(1);
    }
    expect(announcements().trim()).toBe("");
    if (saved) {
      stored = { ...stored, groups: [second, first], revision: 5 };
    }
    await act(async () => {
      firstSave.resolve(saved ? stored : null);
    });
    if (queued) {
      await waitFor(() =>
        expect(sent).toEqual([
          { id: "a", index: 1 },
          { id: "b", index: 1 },
        ]),
      );
      expect(announcements().trim()).toBe("");
      await act(async () => {
        secondSave.resolve(null);
      });
    }
    if (!saved || queued) {
      await view.findByRole("alert");
    }
    const rows = () =>
      Array.from(
        view.container.querySelectorAll<HTMLElement>(
          "[data-clipboard-settings-group-id]",
        ),
        (row) => row.dataset["clipboardSettingsGroupId"],
      );
    await waitFor(() =>
      expect(rows()).toEqual(saved ? ["b", "a"] : ["a", "b"]),
    );
    expect(document.activeElement).toBe(queued ? other : handle);
    if (saved) {
      await waitFor(() => expect(announcements()).toContain("Lease, 2 of 2"));
    } else {
      expect(announcements()).not.toContain("Lease, 2 of 2");
    }
  },
);
