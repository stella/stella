import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { UpdaterSnapshot } from "@stll/api-contract/desktop-rpc";

import type { DesktopErrorReport } from "../src/telemetry/desktop-telemetry";

GlobalRegistrator.register({ url: "http://localhost/" });

// The row's failure reports, recorded per test through the hook's reporter.
// The desktop's own reporter sends each distinct failure once per window,
// which would let one test's report hide the next one's; every test here
// starts with none.
const errorReports: DesktopErrorReport["code"][] = [];
const telemetry = await import("../src/telemetry/desktop-telemetry");

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { emit } = await import("@tauri-apps/api/event");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { AppVersionRow, UPDATER_STATE_EVENT, useUpdateCheck } =
  await import("../src/mainview/UpdateCheck");

/** One macrotask, for the mocked IPC promises and React's scheduler. */
const nextMacrotask = async () =>
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

afterEach(async () => {
  await act(nextMacrotask);
  cleanup();
  clearMocks();
  errorReports.length = 0;
});

afterAll(async () => {
  await nextMacrotask();
  await GlobalRegistrator.unregister();
});

const messages = defaultMessages.settings.updates;
const SUPPORT_EMAIL = "support@example.test";
const SUPPORT_LINE = "Something feels wrong? Email our support:";
const IDLE = {
  revision: 1,
  state: { status: "idle" },
} satisfies UpdaterSnapshot;
const DOWNLOADING =
  "Downloading version 0.9.90. stella desktop restarts once it is installed.";

/**
 * What the native updater answers; `state` is what it is doing on mount.
 * `desktopReporter` leaves failures to the desktop's own reporter, whose
 * reports the native side receives.
 */
type Native = {
  state?: () => unknown;
  check?: () => unknown;
  install?: () => unknown;
  desktopReporter?: boolean;
};

const CheckedRow = ({
  desktopReporter,
  onEmailSupport,
}: {
  desktopReporter: boolean;
  onEmailSupport: () => void;
}) => (
  <AppVersionRow
    onEmailSupport={onEmailSupport}
    supportEmail={SUPPORT_EMAIL}
    updateCheck={useUpdateCheck(
      desktopReporter
        ? {}
        : {
            reportFailure: (code) => {
              errorReports.push(code);
            },
          },
    )}
    versionLabel="0.9.86"
  />
);

const renderRow = async ({
  state = () => IDLE,
  check = () => IDLE,
  install = () => IDLE,
  desktopReporter = false,
}: Native) => {
  const commands: string[] = [];
  const nativeReports: unknown[] = [];
  let emailed = 0;
  mockIPC(
    (command, payload) => {
      if (command === "desktop_report_error") {
        nativeReports.push(payload);
        return null;
      }
      commands.push(command);
      switch (command) {
        case "updater_state":
          return state();
        case "check_for_updates":
          return check();
        case "install_update":
          return install();
        default:
          return null;
      }
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <ul>
        <CheckedRow
          desktopReporter={desktopReporter}
          onEmailSupport={() => {
            emailed += 1;
          }}
        />
      </ul>
    </DesktopIntlProvider>,
  );
  await waitFor(() => {
    expect(commands).toContain("updater_state");
  });
  await act(nextMacrotask);
  const checkButton = () =>
    view.getByRole("button", { name: defaultMessages.tray.checkForUpdates });
  const checkNow = async () => {
    fireEvent.click(checkButton());
    await act(nextMacrotask);
  };
  const announce = async (snapshot: UpdaterSnapshot) => {
    await act(async () => {
      await emit(UPDATER_STATE_EVENT, snapshot);
    });
  };
  return {
    ...view,
    announce,
    checkButton,
    checkNow,
    commands,
    emailed: () => emailed,
    nativeReports,
  };
};

const downloading = (
  revision: number,
  receivedBytes: number,
  totalBytes: number | null,
) =>
  ({
    revision,
    state: {
      status: "downloading",
      version: "0.9.90",
      receivedBytes,
      totalBytes,
    },
  }) satisfies UpdaterSnapshot;

test("nothing but the button shows while the updater is idle", async () => {
  const { checkButton, queryByText } = await renderRow({});

  expect(checkButton()).toBeDefined();
  expect(queryByText(SUPPORT_LINE, { exact: false })).toBeNull();
});

test("opened mid-install, the row shows the download and its progress", async () => {
  const view = await renderRow({ state: () => downloading(7, 50, 200) });

  // Said in the row, and again as the reason the button is disabled.
  expect(await view.findByText(DOWNLOADING, { selector: "p" })).toBeDefined();
  expect(view.getByText("25% downloaded")).toBeDefined();

  // Neither a check nor an install can start while it runs, whoever started
  // it; the one button stays reachable and says why.
  const installButton = view.getByRole("button", {
    name: messages.install,
    description: DOWNLOADING,
  });
  expect(installButton.getAttribute("aria-disabled")).toBe("true");
  expect(
    view.queryByRole("button", { name: defaultMessages.tray.checkForUpdates }),
  ).toBeNull();
  fireEvent.click(installButton);
  await act(nextMacrotask);
  expect(view.commands).toEqual(["updater_state"]);
});

test("an install started elsewhere follows the updater's announcements", async () => {
  const view = await renderRow({});

  await view.announce(downloading(2, 10, null));
  expect(view.getByText(DOWNLOADING, { selector: "p" })).toBeDefined();
  // The size is not known yet, so no share is named.
  expect(view.queryByText("downloaded", { exact: false })).toBeNull();

  await view.announce(downloading(3, 150, 200));
  expect(view.getByText("75% downloaded")).toBeDefined();

  await view.announce({
    revision: 4,
    state: { status: "installing", version: "0.9.90" },
  });
  const installing =
    "Installing version 0.9.90. stella desktop restarts when it is done.";
  expect(view.getByText(installing)).toBeDefined();
  // The download is over: the button now names the install.
  expect(
    view.getByRole("button", {
      name: messages.install,
      description: messages.installInProgress,
    }),
  ).toBeDefined();

  // An announcement older than the one shown changes nothing.
  await view.announce({ revision: 3, state: { status: "up_to_date" } });
  expect(view.getByText(installing)).toBeDefined();
  expect(view.queryByText(messages.upToDate)).toBeNull();
});

test("an up-to-date check says so with the support line", async () => {
  const view = await renderRow({
    check: () => ({ revision: 2, state: { status: "up_to_date" } }),
  });

  await view.checkNow();

  await waitFor(() => {
    expect(view.getByText(messages.upToDate)).toBeDefined();
  });
  expect(view.getByText(SUPPORT_LINE, { exact: false })).toBeDefined();
  expect(view.commands).toEqual(["updater_state", "check_for_updates"]);
});

test("re-checking while already up to date keeps the footer steady", async () => {
  const view = await renderRow({
    state: () => ({ revision: 2, state: { status: "up_to_date" } }),
  });

  expect(view.getByText(messages.upToDate)).toBeDefined();
  expect(view.getByText(SUPPORT_LINE, { exact: false })).toBeDefined();

  await view.announce({ revision: 3, state: { status: "checking" } });

  expect(view.getByText(messages.upToDate)).toBeDefined();
  expect(view.getByText(SUPPORT_LINE, { exact: false })).toBeDefined();
});

test("the support address opens the mail app like the Email button", async () => {
  const view = await renderRow({
    check: () => ({ revision: 2, state: { status: "up_to_date" } }),
  });

  await view.checkNow();
  fireEvent.click(await view.findByRole("button", { name: SUPPORT_EMAIL }));

  expect(view.emailed()).toBe(1);
});

test("an available update is offered and installs through the updater", async () => {
  let installs = 0;
  const view = await renderRow({
    check: () => ({
      revision: 2,
      state: { status: "available", version: "0.9.90" },
    }),
    install: () => {
      installs += 1;
      return {
        revision: 9,
        state: { status: "installing", version: "0.9.90" },
      };
    },
  });

  await view.checkNow();
  expect(await view.findByText("Version 0.9.90 is available.")).toBeDefined();
  expect(installs).toBe(0);

  // The check button itself became the one install action.
  const buttons = view
    .getAllByRole("button")
    .filter((button) => button.textContent !== SUPPORT_EMAIL);
  expect(buttons.map((button) => button.textContent)).toEqual([
    messages.install,
  ]);
  fireEvent.click(view.getByRole("button", { name: messages.install }));
  await act(nextMacrotask);

  expect(installs).toBe(1);
  expect(
    view.getByText(
      "Installing version 0.9.90. stella desktop restarts when it is done.",
    ),
  ).toBeDefined();
  expect(view.commands).toEqual([
    "updater_state",
    "check_for_updates",
    "install_update",
  ]);
});

test("an install held for open documents says when it will happen", async () => {
  const view = await renderRow({
    check: () => ({
      revision: 2,
      state: { status: "available", version: "0.9.90" },
    }),
    install: () => ({
      revision: 4,
      state: { status: "deferred", version: "0.9.90", until: "edit_sessions" },
    }),
  });

  await view.checkNow();
  fireEvent.click(await view.findByRole("button", { name: messages.install }));

  const line =
    "Version 0.9.90 installs once you close the documents open for editing.";
  // Said once in the row, and again as the reason the button is disabled.
  expect(await view.findByText(line, { selector: "p" })).toBeDefined();
  expect(
    view
      .getByRole("button", { name: messages.install, description: line })
      .getAttribute("aria-disabled"),
  ).toBe("true");
});

test("an update waiting for an agent run says so and forces no restart", async () => {
  let installs = 0;
  const view = await renderRow({
    state: () => ({
      revision: 5,
      state: { status: "deferred", version: "0.9.90", until: "agent_runs" },
    }),
    install: () => {
      installs += 1;
      return IDLE;
    },
  });

  const line =
    "Version 0.9.90 installs once AI is no longer working on this computer.";
  // Said once in the row, and again as the reason the button is disabled.
  expect(await view.findByText(line, { selector: "p" })).toBeDefined();
  const installButton = view.getByRole("button", {
    name: messages.install,
    description: line,
  });
  expect(installButton.getAttribute("aria-disabled")).toBe("true");
  expect(
    view.queryByRole("button", { name: defaultMessages.tray.checkForUpdates }),
  ).toBeNull();

  // It installs by itself once the run finished; pressing asks nothing.
  fireEvent.click(installButton);
  await act(nextMacrotask);
  expect(installs).toBe(0);
  expect(view.commands).toEqual(["updater_state"]);
});

test("a waiting update with a blocker the row does not know is not shown", async () => {
  const view = await renderRow({
    state: () => ({
      revision: 5,
      state: { status: "deferred", version: "0.9.90", until: "lunch" },
    }),
  });

  expect(view.queryByText("0.9.90", { exact: false })).toBeNull();
  expect(view.checkButton()).toBeDefined();
  await waitFor(() => {
    expect(errorReports).toEqual([
      telemetry.DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
    ]);
  });
});

test("a failed check and a failed install are told apart", async () => {
  const view = await renderRow({
    check: () => ({
      revision: 2,
      state: { status: "failed", during: "check" },
    }),
  });

  await view.checkNow();
  expect((await view.findByRole("alert")).textContent).toBe(
    messages.checkFailed,
  );
  expect(view.getByText(SUPPORT_LINE, { exact: false })).toBeDefined();
  // After a failure the button checks again.
  expect(view.checkButton()).toBeDefined();

  await view.announce({
    revision: 3,
    state: { status: "failed", during: "install" },
  });
  expect(view.getByRole("alert").textContent).toBe(messages.installFailed);
});

test("an answer the row does not know is reported, not shown", async () => {
  const view = await renderRow({
    check: () => ({ revision: 2, state: { status: "available" } }),
  });

  await view.checkNow();

  await waitFor(() => {
    expect(errorReports).toEqual([
      telemetry.DESKTOP_TELEMETRY_ERROR_CODES.invalidResponse,
    ]);
  });
  expect(view.queryByText(SUPPORT_LINE, { exact: false })).toBeNull();
});

test("a command that rejects is reported with its closed reason and nothing else", async () => {
  const view = await renderRow({
    check: () => {
      throw new TypeError("updater endpoint is unreachable");
    },
    desktopReporter: true,
  });

  await view.checkNow();

  await waitFor(() => {
    expect(view.nativeReports).toEqual([
      {
        report: {
          code: telemetry.DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
          operation: telemetry.DESKTOP_TELEMETRY_OPERATIONS.runtime,
          reason: telemetry.DESKTOP_TELEMETRY_REASONS.typeError,
          window: telemetry.DESKTOP_TELEMETRY_WINDOWS.main,
        },
      },
    ]);
  });
  expect(JSON.stringify(view.nativeReports)).not.toContain("unreachable");
});

test("updates the organization manages are named as such", async () => {
  const view = await renderRow({
    state: () => ({ revision: 1, state: { status: "managed" } }),
  });

  expect(
    await view.findByText(defaultMessages.tray.updatesManaged),
  ).toBeDefined();
});
