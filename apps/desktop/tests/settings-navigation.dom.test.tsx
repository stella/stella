import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  drainReactScheduler,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { DictationAccess } from "../src/shared/dictation-access";
import type { AppSnapshot, DesktopAccountSnapshot } from "../src/shared/rpc";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { clearMocks, mockIPC, mockWindows } =
  await import("@tauri-apps/api/mocks");
const { emit } = await import("@tauri-apps/api/event");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { DesktopAppearanceProvider } =
  await import("../src/shared/use-desktop-appearance");
const { default: App } = await import("../src/mainview/App");
const { SIDEBAR_PAGES } = await import("../src/mainview/settings-pages");

afterEach(async () => {
  await act(async () => {
    await drainReactScheduler();
  });
  cleanup();
  clearMocks();
  window.location.hash = "";
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

const { pages } = defaultMessages.settings;

const APP_STATE = {
  documentRecovery: {
    edits: [],
    unassigned: false,
    pending: false,
    access: "available",
  },
  bridgePort: 45_901,
  bridgeVersion: 1,
  capabilities: [],
  notificationPreferences: {
    documentReady: true,
    revisionCreated: true,
    syncIssues: true,
  },
  runningSince: "2026-09-08T05:00:00.000Z",
  sessions: [],
  trustedSelfHostConnections: [],
  update: {
    currentVersion: "0.9.4",
  },
} satisfies AppSnapshot;

const ACCOUNT = {
  account: {
    email: "zkusebni.ucet@example.test",
    name: "Zkušební Účet",
    verifiedAt: "2026-10-27T07:30:00.000Z",
  },
  expiresAt: "2099-11-26T07:30:00.000Z",
  identity: { organizationId: "organization-1", userId: "user-1" },
  server: "https://app.example.test",
  status: "connected",
  avatar: null,
} satisfies DesktopAccountSnapshot;

/** What a native command rejects with: English for the log, not the user. */
const INTERNAL_ERROR = "clipboard handle unavailable (os error 5)";

type Native = {
  account?: DesktopAccountSnapshot;
  activity?: boolean;
  dictation?: DictationAccess;
  /** What each attempt to delete the account's files answers, in order. */
  files?: ("full" | "erased" | "left" | Promise<"erased" | "left">)[];
  /** How the system answers a support action: `false` when it refused, or
   *  the native command's own untranslated error. */
  support?: "done" | "refused" | "failed";
  /** Whether AI apps on this computer already read recorded days. */
  sharesActivity?: boolean;
  /** "pending" never answers `get_state`, as before the snapshot arrives. */
  snapshot?: "ready" | "pending";
};

/** The native side of a linked account; features as `native` says. */
const renderApp = async ({
  account = ACCOUNT,
  activity = false,
  dictation = "unavailable",
  files = [],
  sharesActivity = false,
  snapshot = "ready",
  support = "done",
}: Native) => {
  const commands: string[] = [];
  const answers = [...files];
  mockWindows("main");
  mockIPC(
    async (command) => {
      commands.push(command);
      switch (command) {
        case "account_get_state":
          return account;
        case "account_disconnect":
        case "account_erase_left_files": {
          const answer = await answers.shift();
          if (answer === "full") {
            throw new Error("disconnect_storage_full");
          }
          return answer ?? "erased";
        }
        case "get_state":
          return snapshot === "ready"
            ? APP_STATE
            : await Promise.withResolvers<never>().promise;
        case "copy_diagnostics":
        case "email_support":
        case "reveal_support_root":
          if (support === "failed") {
            throw new TypeError(INTERNAL_ERROR);
          }
          return support === "done";
        case "local_mcp_get_settings":
          return {
            activityBlockedByPolicy: false,
            blockedByPolicy: false,
            configSnippet: null,
            executablePath: "/stella-desktop",
            shareActivity: sharesActivity,
            shareTranscribe: false,
            signedIn: true,
            transcribeBlockedByPolicy: false,
          };
        case "updater_state":
          return { revision: 1, state: { status: "idle" } };
        case "check_for_updates":
          return { revision: 2, state: { status: "up_to_date" } };
        case "is_activity_enabled":
          return activity;
        case "dictation_get_snapshot":
          return { access: dictation };
        case "get_desktop_telemetry_enabled":
          return true;
        case "permissions_get_snapshot":
          return {
            rows: [
              { icon: null, permission: "notifications", status: "granted" },
              { icon: null, permission: "openAtLogin", status: "granted" },
              { icon: null, permission: "accessibility", status: "denied" },
            ],
          };
        case "chatgpt_auth_get_status":
          return { state: "signed_out", sessionStored: false, accounts: [] };
        case "claude_code_auth_get_status":
          return { state: "not_installed" };
        case "harness_get_status":
          return [
            { harness: "codex", state: { state: "not_installed" } },
            { harness: "claude-code", state: { state: "not_installed" } },
          ];
        default:
          return null;
      }
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <DesktopAppearanceProvider
        value={{ adopt: () => undefined, appearance: "system" }}
      >
        <App />
      </DesktopAppearanceProvider>
    </DesktopIntlProvider>,
  );
  await act(async () => {
    await drainReactScheduler();
  });
  const nav = view.getByRole("navigation", {
    name: defaultMessages.settings.title,
  });
  const entry = (name: string) => within(nav).getByRole("button", { name });
  return { ...view, commands, entry, nav };
};

const currentEntries = (nav: HTMLElement) =>
  [...nav.querySelectorAll("[aria-current]")].map((entry) => ({
    current: entry.getAttribute("aria-current"),
    name: entry.textContent,
  }));

test("the sidebar names every page in order and marks only the open one as current", async () => {
  const { entry, getByRole, nav } = await renderApp({
    activity: true,
    dictation: "available",
  });

  const names = [...nav.querySelectorAll("button")].map(
    (button) => button.textContent,
  );
  // Signing is a macOS setting; this computer reads as another platform.
  expect(names).toEqual(
    SIDEBAR_PAGES.filter((page) => page !== "signing").map(
      (page) => pages[page],
    ),
  );
  // The features in the tray's order, then AI and agents, above the divider.
  const [features, closing] = [...nav.querySelectorAll("ul")].map((list) =>
    [...list.querySelectorAll("button")].map((button) => button.textContent),
  );
  expect(features).toEqual([
    pages.general,
    pages.clipboard,
    pages.dictation,
    pages.activity,
    pages.agents,
  ]);
  expect(closing).toEqual([
    pages.notifications,
    pages.permissions,
    pages.about,
  ]);
  expect(currentEntries(nav)).toEqual([
    { current: "page", name: pages.general },
  ]);
  expect(getByRole("heading", { level: 1 }).textContent).toBe(pages.general);

  await act(async () => {
    fireEvent.click(entry(pages.permissions));
  });

  expect(currentEntries(nav)).toEqual([
    { current: "page", name: pages.permissions },
  ]);
  expect(getByRole("heading", { level: 1 }).textContent).toBe(
    pages.permissions,
  );
  expect(window.location.hash).toBe("#permissions");
});

test("the account above the pages opens General, where the account is", async () => {
  const { container, entry, getByRole, nav } = await renderApp({});

  await act(async () => {
    fireEvent.click(entry(pages.about));
  });
  expect(currentEntries(nav)).toEqual([{ current: "page", name: pages.about }]);

  const account = container.querySelector<HTMLButtonElement>(
    "button[data-sidebar-account]",
  );
  expect(account).not.toBeNull();
  await act(async () => {
    account?.click();
  });

  expect(currentEntries(nav)).toEqual([
    { current: "page", name: pages.general },
  ]);
  expect(getByRole("heading", { level: 1 }).textContent).toBe(pages.general);
});

test("every page is reachable from the keyboard", async () => {
  const { entry } = await renderApp({});

  for (const name of [pages.general, pages.about]) {
    const button = entry(name);
    expect(button.tagName).toBe("BUTTON");
    expect(button.tabIndex).toBe(0);
    expect(button.hasAttribute("disabled")).toBe(false);
  }
});

test("pages a feature decides are offered only with that feature", async () => {
  const { nav } = await renderApp({});

  const names = [...nav.querySelectorAll("button")].map(
    (button) => button.textContent,
  );
  expect(names).not.toContain(pages.activity);
  expect(names).not.toContain(pages.dictation);
  expect(names).toContain(pages.clipboard);
});

test("General holds the account as one row, the app settings and privacy", async () => {
  const { container, getByRole } = await renderApp({});
  const settingsPage =
    container.querySelector<HTMLElement>("[data-slot=settings-page]") ??
    document.body;

  const account = within(settingsPage)
    .getByText(ACCOUNT.account.name)
    .closest("li");
  expect(account?.textContent).toContain(ACCOUNT.account.email);
  expect(account?.textContent).toContain("app.example.test");
  expect(account?.textContent).toContain(
    defaultMessages.settings.accountLinked,
  );
  expect(
    within(account ?? document.body).getByRole("button", {
      name: defaultMessages.settings.disconnect,
    }),
  ).toBeTruthy();
  await waitFor(() => {
    expect(
      getByRole("switch", { name: defaultMessages.settings.startOnLogin }),
    ).toBeTruthy();
  });
  expect(
    getByRole("switch", { name: defaultMessages.settings.sendCrashReports }),
  ).toBeTruthy();
});

test("Reconnect opens browser approval without disconnecting the saved account", async () => {
  const { commands, getByRole } = await renderApp({
    account: { status: "reconnectRequired", server: ACCOUNT.server },
  });
  await act(async () => {
    getByRole("button", { name: defaultMessages.settings.reconnect }).click();
  });
  expect(commands).toContain("open_stella_account");
  expect(commands).not.toContain("account_disconnect");
  expect(
    getByRole("button", { name: defaultMessages.settings.reconnect }),
  ).toBeTruthy();
});

test("Disconnect asks before it takes this computer off the account", async () => {
  const { commands, getAllByRole, getByRole } = await renderApp({});
  const { settings, activity } = defaultMessages;
  const press = async (button: HTMLElement | undefined) => {
    if (!button) {
      throw new TypeError("The button is not shown");
    }
    await act(async () => {
      button.click();
    });
  };

  await press(getAllByRole("button", { name: settings.disconnect }).at(0));
  const question = getByRole("alertdialog", { name: settings.disconnectTitle });
  await press(within(question).getByRole("button", { name: activity.cancel }));
  expect(commands).not.toContain("account_disconnect");

  await press(getAllByRole("button", { name: settings.disconnect }).at(0));
  await press(
    within(
      getByRole("alertdialog", { name: settings.disconnectTitle }),
    ).getByRole("button", { name: settings.disconnect }),
  );
  await waitFor(() => {
    expect(commands).toContain("account_disconnect");
  });
});

test("Disconnect explains how to free space and accepts the next press", async () => {
  const { commands, getAllByRole, getByRole, queryByRole } = await renderApp({
    files: ["full", "erased"],
  });
  const { settings } = defaultMessages;
  const button = { name: settings.disconnect };
  const question = { name: settings.disconnectTitle };
  const [disconnect] = getAllByRole("button", button);
  if (!disconnect) {
    throw new TypeError("Disconnect is not shown");
  }
  fireEvent.click(disconnect);
  const dialog = getByRole("alertdialog", question);
  fireEvent.click(within(dialog).getByRole("button", button));
  await waitFor(() => {
    expect(dialog.textContent).toContain(
      "There isn't enough space on this computer to finish. Free some space, then try again.",
    );
  });
  fireEvent.click(within(dialog).getByRole("button", button));
  await waitFor(() => {
    expect(queryByRole("alertdialog", question)).toBeNull();
  });
  expect(
    commands.filter((command) => command === "account_disconnect"),
  ).toHaveLength(2);
});

test("Disconnect says when files stay on this computer, until they are gone", async () => {
  const { commands, getAllByRole, getByRole, queryByRole } = await renderApp({
    files: ["left", "left", "erased"],
  });
  const { settings } = defaultMessages;
  const press = async (button: HTMLElement) => {
    await act(async () => {
      button.click();
    });
  };
  const [disconnect] = getAllByRole("button", { name: settings.disconnect });
  if (!disconnect) {
    throw new TypeError("Disconnect is not shown");
  }
  await press(disconnect);
  await press(
    within(
      getByRole("alertdialog", { name: settings.disconnectTitle }),
    ).getByRole("button", { name: settings.disconnect }),
  );

  const left = await waitFor(() =>
    getByRole("alertdialog", { name: settings.filesLeftTitle }),
  );
  expect(left.textContent).toContain(settings.filesLeft);
  await press(within(left).getByRole("button", { name: settings.tryAgain }));
  await waitFor(() => {
    expect(left.textContent).toContain(settings.filesStillLeft);
  });
  await press(within(left).getByRole("button", { name: settings.tryAgain }));
  await waitFor(() => {
    expect(
      queryByRole("alertdialog", { name: settings.filesLeftTitle }),
    ).toBeNull();
  });
  expect(
    commands.filter((command) => command === "account_erase_left_files"),
  ).toHaveLength(2);
});

test("a deletion that still runs keeps its dialog, and one that leaves files says so there", async () => {
  const late = Promise.withResolvers<"erased" | "left">();
  const { getAllByRole, getByRole, queryByRole } = await renderApp({
    files: ["left", late.promise, "erased"],
  });
  const { activity, settings } = defaultMessages;
  const press = async (button: HTMLElement) => {
    await act(async () => {
      button.click();
    });
  };
  const [disconnect] = getAllByRole("button", { name: settings.disconnect });
  if (!disconnect) {
    throw new TypeError("Disconnect is not shown");
  }
  await press(disconnect);
  await press(
    within(
      getByRole("alertdialog", { name: settings.disconnectTitle }),
    ).getByRole("button", { name: settings.disconnect }),
  );
  const left = within(
    await waitFor(() =>
      getByRole("alertdialog", { name: settings.filesLeftTitle }),
    ),
  );
  await press(left.getByRole("button", { name: settings.tryAgain }));
  await press(left.getByRole("button", { name: activity.cancel }));
  expect(
    getByRole("alertdialog", { name: settings.filesLeftTitle }),
  ).toBeTruthy();

  await act(async () => {
    late.resolve("left");
    await late.promise;
    await drainReactScheduler();
  });
  expect(left.getByRole("alert").textContent).toBe(settings.filesStillLeft);
  await press(left.getByRole("button", { name: settings.tryAgain }));
  await waitFor(() => {
    expect(
      queryByRole("alertdialog", { name: settings.filesLeftTitle }),
    ).toBeNull();
  });
});

test("the native side opens a page by its id", async () => {
  const { getByRole, nav } = await renderApp({});

  await act(async () => {
    await emit("activate-tab", { tab: "about" });
  });

  expect(currentEntries(nav)).toEqual([{ current: "page", name: pages.about }]);
  expect(getByRole("heading", { level: 1 }).textContent).toBe(pages.about);
  expect(
    getByRole("heading", { level: 1 }).ownerDocument.body.textContent,
  ).toContain(APP_STATE.update.currentVersion);
});

test("About never names a preview build while the version loads", async () => {
  const { entry, queryByText } = await renderApp({ snapshot: "pending" });

  fireEvent.click(entry(pages.about));
  await act(async () => {
    await drainReactScheduler();
  });

  expect(queryByText(defaultMessages.settings.previewBuild)).toBeNull();
  expect(queryByText(defaultMessages.settings.developmentBuild)).toBeNull();
});

test("a link to a coding agent opens AI and agents and brings its card into view", async () => {
  const scrolled: string[] = [];
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function scrollIntoView() {
    scrolled.push(this.dataset["settingsTarget"] ?? "");
  };
  try {
    const { findByText, nav } = await renderApp({});

    await act(async () => {
      await emit("activate-tab", { tab: "agents", focus: "claude-code" });
    });

    expect(currentEntries(nav)).toEqual([
      { current: "page", name: pages.agents },
    ]);
    const card = (
      await findByText(
        defaultMessages.agentSubscriptions.install.notInstalled.replace(
          "{name}",
          "Claude Code",
        ),
      )
    ).closest<HTMLElement>("[data-settings-target]");
    await waitFor(() => {
      expect(document.activeElement).toBe(card);
    });
    expect(scrolled.filter(Boolean)).toEqual(["agents-claude-code"]);
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
  }
});

test("a notification row focus opens AI and agents at that row without starting sign-in", async () => {
  const scrolled: string[] = [];
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = function scrollIntoView() {
    scrolled.push(this.dataset["settingsTarget"] ?? "");
  };
  try {
    const { commands, findByText, nav } = await renderApp({});

    await act(async () => {
      await emit("activate-tab", { tab: "agents", focus: "row-codex" });
    });

    expect(currentEntries(nav)).toEqual([
      { current: "page", name: pages.agents },
    ]);
    const card = (
      await findByText(defaultMessages.agentSubscriptions.chatGpt)
    ).closest<HTMLElement>("[data-settings-target]");
    await waitFor(() => {
      expect(document.activeElement).toBe(card);
    });
    expect(scrolled.filter(Boolean)).toEqual(["agents-codex"]);
    // Unlike a deep link ("codex"), focusing a row from a notification must
    // not auto-open a browser sign-in flow.
    expect(commands).not.toContain("chatgpt_auth_start");
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
  }
});

test("a focus sent with any other page is ignored", async () => {
  const { nav } = await renderApp({});

  await act(async () => {
    await emit("activate-tab", { tab: "general", focus: "codex" });
  });
  await act(async () => {
    fireEvent.click(within(nav).getByRole("button", { name: pages.agents }));
  });

  await act(async () => {
    await drainReactScheduler();
  });
  expect(document.activeElement?.closest("[data-settings-target]")).toBeNull();
});

test("an unknown page id keeps the open page", async () => {
  const { entry, nav } = await renderApp({});
  await act(async () => {
    fireEvent.click(entry(pages.about));
  });

  await act(async () => {
    await emit("activate-tab", { tab: "billing" });
  });

  expect(currentEntries(nav)).toEqual([{ current: "page", name: pages.about }]);
});

test("leaving AI and agents drops a link's focus before its card shows", async () => {
  const { entry, nav } = await renderApp({});
  await act(async () => {
    await emit("activate-tab", { tab: "agents", focus: "codex" });
  });
  await act(async () => {
    fireEvent.click(entry(pages.general));
  });

  await act(async () => {
    fireEvent.click(entry(pages.agents));
  });
  await act(async () => {
    await drainReactScheduler();
  });

  expect(currentEntries(nav)).toEqual([
    { current: "page", name: pages.agents },
  ]);
  expect(document.activeElement?.closest("[data-settings-target]")).toBeNull();
});

test("dictation turned off by the organization keeps its page, which says so", async () => {
  const { entry, findByText, nav } = await renderApp({ dictation: "managed" });

  await act(async () => {
    fireEvent.click(entry(pages.dictation));
  });

  expect(currentEntries(nav)).toEqual([
    { current: "page", name: pages.dictation },
  ]);
  expect(await findByText(defaultMessages.dictation.managed)).toBeTruthy();
});

for (const support of ["refused", "failed"] as const) {
  test(`a support action that ${support} says so in the app's own words`, async () => {
    const { container, entry, getByRole } = await renderApp({ support });
    const { settings } = defaultMessages;
    await act(async () => {
      fireEvent.click(entry(pages.about));
    });

    for (const [action, message] of [
      [settings.copyDiagnostics, settings.errorCopyDiagnostics],
      [settings.revealAppData, settings.errorRevealAppData],
    ] as const) {
      await act(async () => {
        getByRole("button", { name: action }).click();
      });
      await waitFor(() => {
        expect(container.textContent).toContain(message);
      });
      expect(container.textContent).not.toContain(INTERNAL_ERROR);
    }
  });
}

for (const sharesActivity of [false, true]) {
  test(`Developer access is ${sharesActivity ? "open while it shares data" : "folded until opened"}`, async () => {
    const { entry, getByRole } = await renderApp({ sharesActivity });
    await act(async () => {
      fireEvent.click(entry(pages.agents));
    });

    const trigger = await waitFor(() =>
      getByRole("button", {
        name: new RegExp(defaultMessages.localMcp.developerTitle, "u"),
      }),
    );
    expect(trigger.getAttribute("aria-expanded")).toBe(String(sharesActivity));
  });
}
