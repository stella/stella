import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  CHAT_LOCAL_RUN_HARNESSES,
  type ChatLocalRunHarness,
  type ChatLocalRunTarget,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import type { WebApiRoutes } from "@/lib/api-contract";

GlobalRegistrator.register({ url: "https://app.example.test/chat" });
const previousFetch = globalThis.fetch;

const { cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { Menu, MenuPopup, MenuTrigger } = await import("@stll/ui/menu");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { localRunnersOptions } = await import("@/features/chat/queries");
const { ChatRunTargetMenu } = await import("./chat-run-target-menu");
const { ChatModelOptionsMenu } = await import("./chat-model-options-menu");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const desktopBridge = await import("@/lib/desktop-bridge");
const { DESKTOP_PING_URL } =
  await import("@/features/chat/desktop-launch.logic");
const messages = (await import("@/i18n/langs/en.json")).default;
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const cs = await loadLocaleMessages("cs");

afterEach(() => {
  cleanup();
  globalThis.fetch = previousFetch;
  mock.restore();
});
afterAll(async () => {
  cleanup();
  await unregisterDomEnvironment();
});

type LocalRunnersResponse =
  WebApiRoutes["chat"]["local-runners"]["get"]["response"][200];

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";

/**
 * One connected computer: Codex runs in its one mode and offers no effort
 * choice, and Claude Code can plan but cannot use its sandbox here.
 */
const READINESS: LocalRunnersResponse = {
  status: "enabled",
  runners: [
    {
      desktopId: "0192f3a0-6b1c-7d2e-8f30-000000000001",
      appVersion: "0.9.91",
      connected: true,
      lastSeenAt: "2026-11-03T10:00:00.000Z",
      linkedFolders: [],
      harnesses: [
        {
          id: "codex",
          state: "ready",
          version: "0.50.0",
          capabilities: ["approvals"],
          approvalModes: ["ask"],
          models: [
            { id: "gpt-5-codex", label: "GPT-5 Codex", reasoningEfforts: [] },
          ],
        },
        {
          id: "claude-code",
          state: "ready",
          version: "2.1.309",
          capabilities: ["approvals"],
          approvalModes: ["plan", "ask", "auto"],
          models: [
            {
              id: "sonnet",
              label: "Sonnet",
              reasoningEfforts: ["low", "high"],
            },
          ],
        },
      ],
    },
  ],
  maxApprovals: "full_auto",
};

const LOCAL: ChatLocalRunTarget = {
  kind: "local",
  harness: "claude-code",
  model: "sonnet",
  approvals: "ask",
  reasoningEffort: null,
};

const CODEX: ChatRunTarget = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
};

const renderMenu = (
  selected: ChatRunTarget,
  readiness: LocalRunnersResponse = READINESS,
  locale: "en" | "cs" = "en",
) => {
  const client = new QueryClient();
  client.setQueryData(localRunnersOptions(ORGANIZATION_ID).queryKey, readiness);
  const chosen: ChatRunTarget[] = [];
  const tree = (target: ChatRunTarget) => (
    <QueryClientProvider client={client}>
      <IntlProvider
        locale={locale}
        messages={locale === "cs" ? cs : messages}
        timeZone="UTC"
      >
        <FormattingProvider locale={locale} timeZone="UTC">
          <Menu open>
            <MenuTrigger />
            <MenuPopup>
              <ChatRunTargetMenu
                activeOrganizationId={ORGANIZATION_ID}
                enabled={false}
                onSelect={(next) => {
                  chosen.push(next);
                }}
                selected={target}
                startedInCloud={null}
              />
            </MenuPopup>
          </Menu>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(tree(selected));
  return {
    view,
    chosen,
    rerender: (target: ChatRunTarget) => view.rerender(tree(target)),
  };
};

/** The model chip's menu for a chat on the member's computer. */
const renderModels = (selected: ChatLocalRunTarget) => {
  const client = new QueryClient();
  client.setQueryData(localRunnersOptions(ORGANIZATION_ID).queryKey, READINESS);
  const chosen: ChatRunTarget[] = [];
  const tree = (target: ChatLocalRunTarget) => (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <Menu open>
            <MenuTrigger />
            <MenuPopup>
              <ChatModelOptionsMenu
                enabled={false}
                models={{
                  activeOrganizationId: ORGANIZATION_ID,
                  threadRef: {
                    scope: "global",
                    threadId: toChatThreadId("thread-local-run"),
                  },
                  state: { type: "ready" },
                  selectedModel: null,
                  selectedReasoningEffort: null,
                  selectModel: () => undefined,
                  runTarget: {
                    type: "choice",
                    selected: target,
                    select: (next) => {
                      chosen.push(next);
                    },
                    startedInCloud: null,
                  },
                }}
                open
              />
            </MenuPopup>
          </Menu>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(tree(selected));
  return {
    view,
    chosen,
    rerender: (target: ChatLocalRunTarget) => view.rerender(tree(target)),
  };
};

const radioItem = async (view: ReturnType<typeof render>, label: string) =>
  await waitFor(() => {
    const item = view.getAllByRole("menuitemradio").find((candidate) =>
      // A permission mode is an icon named by its label; a checked row
      // starts with its indicator's "Selected" title.
      (
        candidate.getAttribute("aria-label") ??
        candidate.textContent.replace(/^Selected/u, "")
      ).startsWith(label),
    );
    if (item === undefined) {
      throw new Error(`no ${label} choice`);
    }
    return item;
  });

test("the Czech chat menu shows the computer heading without opening settings", async () => {
  const { view } = renderMenu(LOCAL, READINESS, "cs");
  expect(await view.findByText("AI ve vašem počítači")).toBeTruthy();
});

test("the two local choices explain their effect before a pick", async () => {
  const { view } = renderMenu(LOCAL);
  const ask = await radioItem(view, "Ask");
  const auto = await radioItem(view, "Auto");
  expect(ask.getAttribute("aria-checked")).toBe("true");
  expect(auto.getAttribute("aria-checked")).toBe("false");
  expect(isDisabledControl(ask)).toBe(false);
  expect(view.queryByText("Full auto")).toBeNull();
  expect(view.queryByText("Plan")).toBeNull();
  expect(view.getByText(messages.chat.runOn.localScope)).toBeTruthy();
  expect(view.getByText(messages.onboarding.aiSubscription)).toBeTruthy();
  expect(
    view.getByText(messages.chat.localRun.permissionAskDescription),
  ).toBeTruthy();
  expect(
    view.getByText(messages.chat.localRun.permissionAutoDescription),
  ).toBeTruthy();
});

test("an existing plan stays selected until a different mode is chosen", async () => {
  const { view, chosen } = renderMenu({ ...LOCAL, approvals: "plan" });
  expect((await radioItem(view, "Plan")).getAttribute("aria-checked")).toBe(
    "true",
  );
  fireEvent.click(await radioItem(view, "Ask"));
  expect(chosen).toEqual([LOCAL]);
});

test("a saved mode the computer no longer offers stays checked with a reason", async () => {
  const { view, chosen } = renderMenu({ ...CODEX, approvals: "auto" });
  const auto = await radioItem(view, "Auto");
  expect(auto.getAttribute("aria-checked")).toBe("true");
  expect(auto.getAttribute("aria-disabled")).toBe("true");
  expect(
    view.getByText(messages.chat.localRun.permissionUnavailable),
  ).toBeTruthy();
  fireEvent.click(await radioItem(view, "Ask"));
  expect(chosen).toEqual([CODEX]);
});

test("a mode above the organization's limit is disabled with the reason", async () => {
  const { view, chosen } = renderMenu(LOCAL, {
    ...READINESS,
    maxApprovals: "ask",
  });
  const auto = await radioItem(view, "Auto");
  expect(auto.getAttribute("aria-disabled")).toBe("true");
  expect(auto.getAttribute("aria-label")).toBe(
    "Auto · Not allowed by your organization",
  );
  expect(
    view.getByText(messages.chat.localRun.permissionAboveLimit),
  ).toBeTruthy();
  fireEvent.click(auto);
  expect(chosen).toEqual([]);
});

test("choosing a permission mode keeps the harness and model, and the stored choice reads back as checked", async () => {
  const { view, chosen, rerender } = renderMenu(LOCAL);
  fireEvent.click(await radioItem(view, "Ask"));
  fireEvent.click(await radioItem(view, "Auto"));
  expect(chosen).toEqual([{ ...LOCAL, approvals: "auto" }]);
  rerender({ ...LOCAL, approvals: "auto" });
  expect((await radioItem(view, "Auto")).getAttribute("aria-checked")).toBe(
    "true",
  );
});

/** Open the reasoning effort submenu of the model row showing `shown`. */
const openEfforts = async (view: ReturnType<typeof render>, shown: string) => {
  const trigger = await waitFor(() => {
    const found = [
      ...document.querySelectorAll<HTMLElement>(
        '[data-slot="menu-sub-trigger"]',
      ),
    ].find((candidate) => candidate.textContent.trim() === shown);
    if (found === undefined) {
      throw new Error(`no effort trigger showing ${shown}`);
    }
    return found;
  });
  // Choosing an effort keeps its menu open, and activating an open
  // submenu's trigger closes it: open it only when it is closed.
  if (!Object.hasOwn(trigger.dataset, "popupOpen")) {
    fireEvent.click(trigger);
  }
  return await waitFor(() => {
    const menus = view.getAllByRole("menu");
    const submenu = menus.at(-1);
    if (submenu === undefined || menus.length < 2) {
      throw new Error("no effort submenu");
    }
    return submenu;
  });
};

test("the model chip offers the model's reasoning efforts in the row's effort menu, as stella's models do, and a choice keeps the model and permissions", async () => {
  const { view, chosen, rerender } = renderModels(LOCAL);
  // The row says its effort; the harness's own until one is chosen.
  const efforts = await openEfforts(view, "Default");
  const names = within(efforts)
    .getAllByRole("menuitemradio")
    .map((item) => item.textContent.replace(/^Selected/u, ""));
  expect(names).toEqual(["Default", "Low", "High"]);
  expect(within(efforts).queryByText("Medium")).toBeNull();
  fireEvent.click(await radioItem(view, "High"));
  expect(chosen).toEqual([{ ...LOCAL, reasoningEffort: "high" }]);

  rerender({ ...LOCAL, reasoningEffort: "high" });
  const chosenEfforts = await openEfforts(view, "High");
  const high = within(chosenEfforts)
    .getAllByRole("menuitemradio")
    .find((item) => item.textContent.replace(/^Selected/u, "") === "High");
  expect(high?.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(await radioItem(view, "Default"));
  expect(chosen.at(-1)).toEqual(LOCAL);
});

test("a harness that runs in one mode offers no choice and says how it behaves", async () => {
  const { view } = renderMenu(CODEX);
  expect(
    await waitFor(() =>
      view.getByText("Runs in a sandbox; asks before changing your computer."),
    ),
  ).toBeTruthy();
  expect(view.getByText("Permissions")).toBeTruthy();
  // No permission or folder choice when each has only one option.
  expect(
    view
      .getAllByRole("menuitemradio")
      .map(
        (item) =>
          item.getAttribute("aria-label") ??
          item.textContent.replace(/^Selected/u, ""),
      ),
  ).toEqual([
    messages.chat.runOn.cloud,
    messages.chat.runOn.yourComputer,
    "Codex",
  ]);
});

test("browser Auto allows clicking and typing and Ask restores confirmation", async () => {
  const { view, chosen, rerender } = renderMenu({
    kind: "cloud",
    approvals: "ask",
  });
  await waitFor(() => view.getByText(messages.chat.runOn.browserScope));
  expect(
    view.getByText(messages.chat.runOn.cloudPermissionFullAutoDescription),
  ).toBeTruthy();
  expect(
    view.getByText(messages.chat.runOn.cloudPermissionAskDescription),
  ).toBeTruthy();
  expect(
    view.queryByText(messages.chat.runOn.cloudPermissionAutoDescription),
  ).toBeNull();
  expect(view.queryByText("Codex")).toBeNull();
  fireEvent.click(await radioItem(view, "Auto"));
  expect(chosen).toEqual([{ kind: "cloud", approvals: "full_auto" }]);
  rerender({ kind: "cloud", approvals: "full_auto" });
  expect((await radioItem(view, "Auto")).getAttribute("aria-checked")).toBe(
    "true",
  );
  fireEvent.click(await radioItem(view, "Ask"));
  expect(chosen.at(-1)).toEqual({ kind: "cloud", approvals: "ask" });
});

test("moving back to the cloud keeps the chat's level within the organization's limit", async () => {
  const { view, chosen } = renderMenu({ ...CODEX, approvals: "auto" });
  // The limit is the computers' report's, so wait for it to be read.
  await waitFor(() => view.getByText("Codex"));
  const cloud = await waitFor(() => {
    const item = view
      .getAllByRole("menuitemradio")
      .find((candidate) =>
        candidate.textContent.includes(messages.chat.runOn.cloud),
      );
    if (item === undefined) {
      throw new Error("no cloud choice");
    }
    return item;
  });
  fireEvent.click(cloud);
  expect(chosen).toEqual([{ kind: "cloud", approvals: "full_auto" }]);
});

test("the places open with the cloud, the member's computer and its ready agents", async () => {
  const { view, chosen } = renderMenu(CODEX);
  expect(
    await waitFor(() => view.getByText(messages.chat.runOn.yourComputer)),
  ).toBeTruthy();
  expect(view.getByText("Codex")).toBeTruthy();
  const cloud = view
    .getAllByRole("menuitemradio")
    .find((item) => item.textContent.includes(messages.chat.runOn.cloud));
  expect(cloud).toBeDefined();
  if (cloud !== undefined) {
    fireEvent.click(cloud);
  }
  expect(chosen).toEqual([{ kind: "cloud", approvals: "ask" }]);
});

test("picking another agent starts it on its recommended model, and the chosen agent keeps its own", async () => {
  const { view, chosen } = renderMenu(CODEX);
  expect(view.queryByText("Claude Code")).toBeNull();
  fireEvent.click(await radioItem(view, "Codex"));
  const claude = await waitFor(() => {
    const item = view
      .getAllByRole("menuitemradio")
      .find(
        (candidate) => candidate.getAttribute("aria-label") === "Claude Code",
      );
    if (item === undefined) {
      throw new Error("no Claude Code choice");
    }
    return item;
  });
  fireEvent.click(claude);
  expect(chosen).toEqual([LOCAL]);
});

test("choosing an agent on a computer that is not connected opens stella desktop once, and the agent is offered once it connects", async () => {
  const offline: LocalRunnersResponse = {
    ...READINESS,
    runners: READINESS.runners.map((runner) => ({
      ...runner,
      connected: false,
    })),
  };
  // Opening the desktop is what connects the computer, as on a real machine;
  // the read that sees it is held so the test sees the wait.
  let opened = false;
  const connected = Promise.withResolvers<undefined>();
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const { pathname } = new URL(
        input instanceof Request ? input.url : String(input),
      );
      if (!pathname.endsWith("/chat/local-runners")) {
        return Response.json(
          { message: "Unexpected request" },
          { status: 500 },
        );
      }
      await connected.promise;
      return Response.json(opened ? READINESS : offline);
    },
    { preconnect: previousFetch.preconnect },
  );
  const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(() => {
    opened = true;
  });
  const { view, chosen } = renderMenu(
    { kind: "cloud", approvals: "ask" },
    offline,
  );

  fireEvent.click(await radioItem(view, messages.chat.runOn.yourComputer));
  const codex = await waitFor(() => {
    const item = view
      .getAllByRole("menuitem")
      .find((candidate) => candidate.textContent.startsWith("Codex"));
    if (item === undefined) {
      throw new Error("no Codex row");
    }
    return item;
  });
  expect(codex.textContent).toContain(messages.chat.runOn.hintOffline);
  // The row's description is a status region before the click, so the
  // change to the opening message is announced.
  const status = within(codex).getByRole("status");
  expect(status.textContent).toBe(messages.chat.runOn.hintOffline);
  expect(open).not.toHaveBeenCalled();

  fireEvent.click(codex);

  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith(DESKTOP_PING_URL);
  await waitFor(() =>
    expect(status.textContent).toBe(
      messages.settings.account.desktopCardOpeningTitle,
    ),
  );
  expect(within(codex).getByRole("status")).toBe(status);
  // A second click while it opens takes nothing: one open per gesture.
  fireEvent.click(codex);
  expect(open).toHaveBeenCalledTimes(1);

  connected.resolve(undefined);

  // Connected: the agent is offered to pick, nothing was chosen for the
  // member, and the desktop was opened once.
  expect(await radioItem(view, "Codex")).toBeTruthy();
  expect(view.queryByText(messages.chat.runOn.hintOffline)).toBeNull();
  expect(chosen).toEqual([]);
  expect(open).toHaveBeenCalledTimes(1);
});

/** The states a harness is set up from in stella desktop. */
type SetupState =
  "needs_login" | "not_installed" | "unsupported" | "unavailable";

type HarnessReport = Extract<
  LocalRunnersResponse,
  { status: "enabled" }
>["runners"][number]["harnesses"][number];

/** A report of `harness` in `state`, as its computer sends it. */
const setupReport = (
  id: ChatLocalRunHarness,
  state: SetupState,
): HarnessReport => {
  switch (state) {
    case "needs_login":
      return { id, state, version: "0.50.0" };
    case "not_installed":
      return { id, state };
    case "unsupported":
      return { id, state, version: null };
    case "unavailable":
      return { id, state, reason: "probe_failed" };
    default:
      state satisfies never;
      throw new Error("Unknown setup state");
  }
};

/** READINESS with each harness reported in its state of `states`. */
const withHarnessStates = (
  states: Partial<Record<ChatLocalRunHarness, SetupState>>,
): LocalRunnersResponse => ({
  ...READINESS,
  runners: READINESS.runners.map((runner) => ({
    ...runner,
    harnesses: CHAT_LOCAL_RUN_HARNESSES.flatMap((id) => {
      const state = states[id];
      return state === undefined ? [] : [setupReport(id, state)];
    }),
  })),
});

const harnessRow = async (view: ReturnType<typeof render>, name: string) =>
  await waitFor(() => {
    const item = view
      .getAllByRole("menuitem")
      .find((candidate) => candidate.textContent.startsWith(name));
    if (item === undefined) {
      throw new Error(`no ${name} row`);
    }
    return item;
  });

test("an agent that needs signing in opens stella desktop at its card and then says how to get there by hand", async () => {
  const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(
    () => undefined,
  );
  const { view, chosen } = renderMenu(
    { kind: "cloud", approvals: "ask" },
    withHarnessStates({ codex: "needs_login", "claude-code": "needs_login" }),
  );

  fireEvent.click(await radioItem(view, messages.chat.runOn.yourComputer));
  const claude = await harnessRow(view, "Claude Code");
  expect(isDisabledControl(claude)).toBe(false);
  const status = within(claude).getByRole("status");
  expect(status.textContent).toBe(messages.chat.runOn.hintSignIn);

  fireEvent.click(claude);

  expect(open).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledWith(
    "stella://settings/agents?harness=claude-code",
  );
  await waitFor(() =>
    expect(status.textContent).toBe(messages.chat.runOn.stepsSignInClaudeCode),
  );
  // The menu stays open on the row, and nothing was chosen for the member.
  expect(within(claude).getByRole("status")).toBe(status);
  expect(chosen).toEqual([]);

  const codex = await harnessRow(view, "Codex");
  fireEvent.click(codex);
  expect(open).toHaveBeenLastCalledWith(
    "stella://settings/agents?harness=codex",
  );
  await waitFor(() =>
    expect(within(codex).getByRole("status").textContent).toBe(
      messages.chat.runOn.stepsSignInCodex,
    ),
  );
});

test.each([
  ["not_installed", "hintInstall", "stepsInstall"],
  ["unsupported", "hintUpdate", "stepsCheck"],
  ["unavailable", "hintCheck", "stepsCheck"],
] as const)(
  "an agent reported %s says what to do and opens stella desktop at its card",
  async (state, hintKey, stepsKey) => {
    const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(
      () => undefined,
    );
    const { view, chosen } = renderMenu(
      { kind: "cloud", approvals: "ask" },
      withHarnessStates({ codex: state, "claude-code": "needs_login" }),
    );
    fireEvent.click(await radioItem(view, messages.chat.runOn.yourComputer));
    const codex = await harnessRow(view, "Codex");
    const status = within(codex).getByRole("status");
    expect(status.textContent).toBe(messages.chat.runOn[hintKey]);

    fireEvent.click(codex);

    expect(open).toHaveBeenCalledWith("stella://settings/agents?harness=codex");
    await waitFor(() =>
      expect(status.textContent).toBe(
        messages.chat.runOn[stepsKey].replace("{harness}", "Codex"),
      ),
    );
    expect(chosen).toEqual([]);
  },
);

test("an agent the member sets up themselves says how, and opens nothing", async () => {
  const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(
    () => undefined,
  );
  const { view, chosen } = renderMenu(
    { kind: "cloud", approvals: "ask" },
    withHarnessStates({ codex: "needs_login", antigravity: "needs_login" }),
  );
  fireEvent.click(await radioItem(view, messages.chat.runOn.yourComputer));
  const antigravity = await harnessRow(view, "Antigravity");
  expect(antigravity.getAttribute("aria-disabled")).toBe("true");
  expect(antigravity.textContent).toContain(
    messages.chat.runOn.hintAntigravity,
  );
  fireEvent.click(antigravity);
  expect(open).not.toHaveBeenCalled();
  expect(chosen).toEqual([]);
});
