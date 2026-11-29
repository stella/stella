import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { DictationWordsTransfer } =
  await import("../src/mainview/DictationWordsTransfer");

const nextMacrotask = async () =>
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

afterEach(async () => {
  await act(nextMacrotask);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await nextMacrotask();
  await GlobalRegistrator.unregister();
});

const t = defaultMessages.dictation.customWords.transfer;

/** The row over a native side that answers the open command with `opened`
 *  and records what the list was set to. */
const renderTransfer = ({
  opened,
  words = ["Novák", "KPMG"],
  stores = true,
}: {
  opened: () => unknown;
  words?: string[];
  stores?: boolean;
}) => {
  const commands: { command: string; payload: unknown }[] = [];
  const stored: string[][] = [];
  mockIPC((command, payload) => {
    commands.push({ command, payload });
    if (command === "dictation_words_open_file") {
      return opened();
    }
    return undefined;
  });
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <ul>
        <DictationWordsTransfer
          onChange={async (next) => {
            stored.push(next);
            return stores;
          }}
          words={words}
        />
      </ul>
    </DesktopIntlProvider>,
  );
  return { ...view, commands, stored };
};

const click = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
    await nextMacrotask();
  });
};

test("an import is reviewed first and merged only on confirmation", async () => {
  const { findByText, getByRole, queryByRole, stored } = renderTransfer({
    opened: () => ({
      status: "picked",
      name: "firm.csv",
      text: '﻿term\r\nkpmg\r\n"Smith, Jones & Co"\r\nDeloitte\r\nDeloitte\r\n',
    }),
  });

  await click(getByRole("button", { name: t.import }));

  expect(await findByText("New words: 2")).toBeTruthy();
  expect(await findByText("Already in the list: 1")).toBeTruthy();
  expect(await findByText("Repeated in the file: 1")).toBeTruthy();
  expect(stored).toEqual([]);

  await click(getByRole("button", { name: t.confirm }));

  expect(stored).toEqual([["Novák", "KPMG", "Smith, Jones & Co", "Deloitte"]]);
  expect(queryByRole("button", { name: t.confirm })).toBeNull();
});

test("replacing is an explicit choice that says what leaves the list", async () => {
  const { findByText, getByRole, stored } = renderTransfer({
    opened: () => ({ status: "picked", name: "words.txt", text: "EY\nKPMG\n" }),
  });

  await click(getByRole("button", { name: t.import }));
  await click(getByRole("button", { name: t.replace }));

  expect(await findByText("Leaving the list: 1")).toBeTruthy();
  await click(getByRole("button", { name: t.confirm }));
  expect(stored).toEqual([["EY", "KPMG"]]);
});

test("cancelling the review leaves the list alone", async () => {
  const { getByRole, stored } = renderTransfer({
    opened: () => ({ status: "picked", name: "words.txt", text: "EY\n" }),
  });

  await click(getByRole("button", { name: t.import }));
  await click(getByRole("button", { name: defaultMessages.dialog.cancel }));

  expect(stored).toEqual([]);
});

test("a failed read names why and never offers an empty list", async () => {
  for (const [reason, message] of [
    ["notText", t.notText],
    ["tooLarge", t.tooLarge],
    ["somethingElse", t.unreadable],
  ] as const) {
    const { findByRole, queryByRole, stored, unmount } = renderTransfer({
      opened: () => {
        // The native side rejects with the reason it names.
        throw Object.assign(new Error("refused"), { reason });
      },
    });
    await click(await findByRole("button", { name: t.import }));
    expect((await findByRole("alert")).textContent).toBe(message);
    expect(queryByRole("button", { name: t.confirm })).toBeNull();
    expect(stored).toEqual([]);
    unmount();
  }
});

test("a file with no words says so", async () => {
  const { findByRole, getByRole } = renderTransfer({
    opened: () => ({ status: "picked", name: "words.txt", text: "\r\n \r\n" }),
  });

  await click(getByRole("button", { name: t.import }));

  expect((await findByRole("alert")).textContent).toBe(t.empty);
});
