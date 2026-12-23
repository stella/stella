import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { LogExportSource } from "@/lib/files/log-export";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
// Base UI decides as it loads whether its portals mount, so no component
// module may load before the document is there.
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const { useLogExport } = await import("./log-export-dialog");

afterEach(() => {
  cleanup();
  mock.restore();
  resetUserErrorReportDedupeForTests();
});
afterAll(async () => await unregisterDomEnvironment());

const START = "start";
const TITLE = "Export the log";
const FAILURE = "The log was not exported.";

const Host = ({ source }: { source: LogExportSource }) => {
  const { dialog, isOpen, open } = useLogExport({
    title: TITLE,
    failure: FAILURE,
    handlerId: "log-export-test",
  });
  return (
    <>
      <button disabled={isOpen} onClick={() => open(source)} type="button">
        {START}
      </button>
      {dialog}
    </>
  );
};

type FileAnswer = Awaited<ReturnType<LogExportSource["exportPart"]>>;

const fileAnswer = (part: number, nextCursor: string | null): FileAnswer => ({
  downloadUrl: `https://storage.example.test/log-${String(part)}.csv`,
  fileName: `log-${String(part)}.csv`,
  rowCount: 2,
  nextCursor,
});

/** Opens the dialog and saves nothing: a click on a link stays in the page. */
const openDialog = (source: LogExportSource) => {
  const saved: string[] = [];
  spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push(this.href);
  });
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <Host source={source} />
      </FormattingProvider>
    </IntlProvider>,
  );
  fireEvent.click(screen.getByText(START));
  return { saved };
};

const downloadButton = async () =>
  await waitFor(() => {
    const button = screen.getByRole("button", {
      name: messages.common.download,
    });
    expect(button.getAttribute("aria-disabled")).not.toBe("true");
    return button;
  });

test("a long export lists every file with its link and says that it is done", async () => {
  const exportPart = mock<LogExportSource["exportPart"]>(
    async ({ part }) =>
      await Promise.resolve(fileAnswer(part, part === 1 ? "after-1" : null)),
  );
  const { saved } = openDialog({
    countRows: async () =>
      await Promise.resolve({ rowCount: 4, cursor: "counted" }),
    exportPart,
  });

  const dialog = await screen.findByRole("dialog", { name: TITLE });
  const button = await downloadButton();
  const description = document.querySelector(
    `[id="${dialog.getAttribute("aria-describedby") ?? ""}"]`,
  );
  expect(description?.textContent).toBe("4 entries");

  // Both clicks arrive before the dialog renders again.
  button.click();
  button.click();

  const links = await screen.findAllByRole("link");
  await waitFor(() =>
    expect(description?.textContent).toContain(messages.common.done),
  );
  expect(links.map((link) => link.textContent)).toEqual([
    "log-1.csv",
    "log-2.csv",
  ]);
  expect(links.map((link) => link.getAttribute("href"))).toEqual(saved);
  expect(
    exportPart.mock.calls.map(([{ cursor, part }]) => [cursor, part]),
  ).toEqual([
    ["counted", 1],
    ["after-1", 2],
  ]);
  expect(document.activeElement?.textContent).toBe(
    `${messages.common.done}4 entries`,
  );
});

test("an export without entries offers no download", async () => {
  const exportPart = mock<LogExportSource["exportPart"]>();
  openDialog({
    countRows: async () =>
      await Promise.resolve({ rowCount: 0, cursor: "counted" }),
    exportPart,
  });

  await screen.findByText("0 entries");
  const button = screen.getByRole("button", { name: messages.common.download });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(button);
  expect(exportPart).not.toHaveBeenCalled();
});

test("an export that fails goes on after the files it delivered", async () => {
  spyOn(stellaToast, "add").mockReturnValue("failure");
  let failures = 0;
  const exportPart = mock<LogExportSource["exportPart"]>(async ({ part }) => {
    if (part === 2 && failures === 0) {
      failures += 1;
      throw new TypeError("No file");
    }
    return await Promise.resolve(
      fileAnswer(part, part === 1 ? "after-1" : null),
    );
  });
  openDialog({
    countRows: async () =>
      await Promise.resolve({ rowCount: 4, cursor: "counted" }),
    exportPart,
  });

  fireEvent.click(await downloadButton());
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.tryAgain }),
  );
  await screen.findByText(messages.common.done);
  expect(exportPart.mock.calls.map(([{ part }]) => part)).toEqual([1, 2, 2]);
});
