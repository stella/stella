import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type {
  ChatRunOn,
  ComposerModelsMenuProps,
  StoredChoiceState,
} from "@/components/chat/chat-model-options-menu";
import messages from "@/i18n/langs/en.json";
import type { WebApiRoutes } from "@/lib/api-contract";
import { toChatThreadId } from "@/lib/chat-thread-ref";

GlobalRegistrator.register({ url: "https://app.example.test/chat/thread" });
const originalFetch = globalThis.fetch;
// Every read the test needs is seeded; anything else answers empty.
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});

const { act, cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { localRunnersOptions, modelOptionsOptions } =
  await import("@/features/chat/queries");
const benchmarks = await import("@stll/ai-catalog/benchmarks");
const { useState } = await import("react");
const { ChatComposerChips } =
  await import("@/components/chat/chat-model-selector");
const { setChatAnonymized } = await import("@/lib/chat-anonymized-store");
const desktopBridge = await import("@/lib/desktop-bridge");
const { localAgentsSettings } =
  await import("@/__fixtures__/local-agents-settings");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { aiAvailabilityOptions } =
  await import("@/lib/organization/ai-config-queries");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");

afterEach(async () => {
  await act(async () => cleanup());
  mock.restore();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type LocalRunnersResponse =
  WebApiRoutes["chat"]["local-runners"]["get"]["response"][200];

const ORGANIZATION_ID = "org-local-run";
const MEMBER = {
  activeOrganizationId: ORGANIZATION_ID,
  email: "member@example.test",
  id: "user-local-run",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const LOCAL_TARGET = {
  kind: "local",
  harness: "codex",
  model: "gpt-5-codex",
  approvals: "ask",
  reasoningEffort: null,
} as const satisfies ChatRunTarget;

const READINESS: LocalRunnersResponse = {
  status: "enabled",
  runners: [
    {
      desktopId: "desktop-1",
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
      ],
    },
  ],
  maxApprovals: "full_auto",
};

const CLOUD_MODEL = {
  value: "openai::gpt-5",
  displayName: "GPT-5",
  modelId: "gpt-5",
  provider: "openai",
  iconProvider: "openai",
  defaultReasoningEffort: null,
  reasoningEfforts: null,
} as const;

/** An organization's Azure deployment, offered under the name Azure knows. */
const AZURE_DEPLOYMENT = {
  value: "azure_foundry::contracts-gpt",
  displayName: "contracts-gpt",
  modelId: "contracts-gpt",
  provider: "azure_foundry",
  iconProvider: "azure_foundry",
  defaultReasoningEffort: null,
  reasoningEfforts: null,
} as const;

type RunOnOptions = {
  offers: "choice" | "cloud_only";
  select: (target: ChatRunTarget) => void;
  target: ChatRunTarget | null;
};

const runOnOf = ({ offers, select, target }: RunOnOptions): ChatRunOn => {
  if (offers === "cloud_only") {
    return { type: "cloud_only" };
  }
  return target === null
    ? { type: "unread", select }
    : { type: "choice", selected: target, startedInCloud: null, select };
};

const renderChips = (
  /** `null`: where the chat runs is not read. */
  initial: ChatRunTarget | null,
  /** `unreadable`: reading the member's computers fails. */
  readiness: LocalRunnersResponse | "unreadable" = READINESS,
  cloudOptions: readonly (typeof CLOUD_MODEL | typeof AZURE_DEPLOYMENT)[] = [
    CLOUD_MODEL,
  ],
  {
    disabled = false,
    localAgents = "enabled",
    offers = "choice",
    state = { type: "ready" },
  }: {
    /** The chat is not ready for a pick yet. */
    disabled?: boolean;
    /** Whether the member may run turns on a computer; `unread`: the
     *  settings that say so cannot be read. */
    localAgents?: "enabled" | "hidden" | "unread";
    /** `cloud_only`: a chat about a file only stella's models can work on. */
    offers?: "choice" | "cloud_only";
    state?: StoredChoiceState;
  } = {},
) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (localAgents !== "unread") {
    queryClient.setQueryData(
      organizationSettingsOptions({
        organizationId: ORGANIZATION_ID,
        userId: MEMBER.id,
      }).queryKey,
      localAgentsSettings(localAgents),
    );
  }
  if (readiness !== "unreadable") {
    queryClient.setQueryData(
      localRunnersOptions(ORGANIZATION_ID).queryKey,
      readiness,
    );
  }
  queryClient.setQueryData(modelOptionsOptions(ORGANIZATION_ID).queryKey, {
    options: [...cloudOptions],
    defaultValue: CLOUD_MODEL.value,
    benchmarkOptions: [],
    benchmarkMetadata: {
      benchmarkName: benchmarks.MODEL_BENCHMARK_NAME,
      licence: benchmarks.MODEL_BENCHMARK_LICENCE,
      publishDate: benchmarks.MODEL_BENCHMARK_PUBLISH_DATE,
      sourceUrl: benchmarks.MODEL_BENCHMARK_SOURCE_URL,
      typicalCallInputTokens: benchmarks.TYPICAL_CALL_INPUT_TOKENS,
      typicalCallOutputTokens: benchmarks.TYPICAL_CALL_OUTPUT_TOKENS,
    },
  });
  const chosen: ChatRunTarget[] = [];
  /** The composer's owner, reduced to holding the newest pick. */
  const Composer = () => {
    const [target, setTarget] = useState(initial);
    const [selection, selectModel] = useState<
      Parameters<ComposerModelsMenuProps["selectModel"]>[0]
    >({
      model: null,
      reasoningEffort: null,
    });
    const select = (next: ChatRunTarget) => {
      chosen.push(next);
      setTarget(next);
    };
    return (
      <ChatComposerChips
        disabled={disabled}
        models={{
          activeOrganizationId: ORGANIZATION_ID,
          threadRef: {
            scope: "global",
            threadId: toChatThreadId("thread-local-run"),
          },
          state,
          selectedModel: selection.model,
          selectedReasoningEffort: selection.reasoningEffort,
          selectModel,
          runTarget: runOnOf({ offers, select, target }),
        }}
      />
    );
  };
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={MEMBER}>
            <Composer />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { chosen, queryClient };
};

const openMenu = async (label: string) => {
  const trigger = await screen.findByRole("button", { name: label });
  await act(async () => {
    fireEvent.click(trigger);
  });
  return await screen.findByRole("menu");
};

const closeMenu = async () => {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
  });
};

const waitForMenuClosed = async () => {
  await waitFor(() => expect(screen.queryByRole("menu") === null).toBe(true));
};

const choose = async (menu: HTMLElement, name: string) => {
  const item = within(menu)
    .getAllByRole("menuitemradio")
    .find((candidate) =>
      // A permission mode is an icon named by its label; a checked row
      // starts with its indicator's "Selected" title.
      (
        candidate.getAttribute("aria-label") ??
        candidate.textContent.replace(/^Selected/u, "")
      ).startsWith(name),
    );
  if (item === undefined) {
    throw new Error(`no ${name} choice`);
  }
  await act(async () => {
    fireEvent.click(item);
  });
};

const CLOUD_PLACE = "Runs on: Cloud";
const CODEX_PLACE = "Runs on: Your computer, Codex";
const AUTO_LABEL = messages.chat.modelSelector.autoLabel;
const SEARCH = messages.organization.aiConfig.modelIdPlaceholder;

/**
 * A model row's name: its text without the selected mark and the maker's
 * mark, which is titled for assistive technology ("OpenAI").
 */
const modelRowName = (item: HTMLElement) =>
  item.textContent.replace(/^Selected/u, "").replace(/^OpenAI/u, "");

test("a chip that cannot be used yet stays focusable, says why and opens nothing", async () => {
  renderChips(LOCAL_TARGET, READINESS, [CLOUD_MODEL], { disabled: true });
  const chip = await screen.findByRole("button", { name: CODEX_PLACE });
  expect(chip.matches(":disabled")).toBe(false);
  expect(chip.getAttribute("aria-disabled")).toBe("true");
  chip.focus();
  expect(document.activeElement).toBe(chip);
  await act(async () => {
    fireEvent.click(chip);
  });
  expect(screen.queryByRole("menu")).toBeNull();
});

test.each([
  ["the computer", LOCAL_TARGET],
  ["a place that is not read", null],
])(
  "a chat that only stella's models can work on says Cloud and offers no choice, whatever the member's place is: %s",
  async (_name, target) => {
    renderChips(target, READINESS, [CLOUD_MODEL], { offers: "cloud_only" });
    expect(await screen.findByText(CLOUD_PLACE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: CLOUD_PLACE })).toBeNull();
    expect(screen.queryByText(/Your computer/u)).toBeNull();
    expect(screen.queryByText(messages.chat.runOn.checkFailed)).toBeNull();
  },
);

/**
 * Counts the reads of the member's computers; each answers `READINESS`. The
 * organization's settings cannot be read.
 */
const countRunnerReads = () => {
  const served = globalThis.fetch;
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      if (pathname.endsWith("/organization-settings")) {
        return Response.json({ message: "unavailable" }, { status: 503 });
      }
      if (!pathname.endsWith("/chat/local-runners")) {
        return await served(input, init);
      }
      reads.push(pathname);
      return Response.json(READINESS);
    },
    { preconnect: () => undefined },
  );
  return {
    reads,
    restore: () => {
      globalThis.fetch = served;
    },
  };
};

test.each([
  ["cloud_only", "enabled", 1],
  ["cloud_only", "hidden", 0],
  ["choice", "enabled", 1],
  ["choice", "hidden", 0],
  ["cloud_only", "unread", 1],
  ["choice", "unread", 1],
] as const)(
  "a chat in the cloud (%s) reads the member's computers unless the member is known not to use them: %s",
  async (offers, localAgents, expected) => {
    const { reads, restore } = countRunnerReads();
    try {
      renderChips(
        { kind: "cloud", approvals: "ask" },
        "unreadable",
        [CLOUD_MODEL],
        { localAgents, offers },
      );
      expect(
        await screen.findByRole("button", { name: AUTO_LABEL }),
      ).toBeTruthy();
      await waitFor(() => {
        expect(
          document.querySelectorAll('[data-composer-chip="run-on"]').length,
        ).toBe(expected);
      });
      expect(reads).toHaveLength(expected);
    } finally {
      restore();
    }
  },
);

test("the model chip names the reasoning effort once one is chosen", async () => {
  renderChips({ ...LOCAL_TARGET, reasoningEffort: "high" });
  expect(
    await screen.findByRole("button", { name: "GPT-5 Codex | High" }),
  ).toBeTruthy();
});

test("the cloud account identifies organization-funded usage only when configured", async () => {
  const { queryClient } = renderChips({
    kind: "cloud",
    approvals: "full_auto",
  });
  queryClient.setQueryData(
    aiAvailabilityOptions({
      organizationId: ORGANIZATION_ID,
      userId: MEMBER.id,
    }).queryKey,
    {
      available: true,
      unavailableReason: null,
      providerConfiguration: "allowed",
      deferredServiceTierAvailable: false,
      instanceProvisioned: false,
      mockAnswers: false,
      computer: { status: "none" },
      computerActionKinds: [],
      orgConfigured: true,
    },
  );
  const places = await openMenu(CLOUD_PLACE);
  expect(
    within(places).getByText(messages.chat.runOn.organizationKey),
  ).toBeTruthy();
  expect(
    within(places).getByText(messages.chat.runOn.usageBilling),
  ).toBeTruthy();
});

test("the where chip switches the place, and the model chip lists that place's models", async () => {
  const { chosen } = renderChips({ kind: "cloud", approvals: "ask" });
  expect(await screen.findByRole("button", { name: AUTO_LABEL })).toBeTruthy();

  const places = await openMenu(CLOUD_PLACE);
  expect(
    within(places).getByText(messages.chat.runOn.cloudDescription),
  ).toBeTruthy();
  expect(
    within(places).queryByText(messages.chat.runOn.organizationKey),
  ).toBeNull();
  // Only the chosen place says what it is.
  expect(within(places).queryByText(messages.chat.runOn.localScope)).toBeNull();
  await choose(places, messages.chat.runOn.yourComputer);
  await choose(places, "Codex");
  expect(chosen).toEqual([LOCAL_TARGET]);
  // Picking a place closes the menu.
  await waitForMenuClosed();

  // On the computer: the agent's models and none of stella's, in the same
  // picker, search included. Auto is stella's routing, so it is not offered
  // here. This agent marks no default, so none is called recommended.
  expect(await screen.findByRole("button", { name: CODEX_PLACE })).toBeTruthy();
  const localModels = await openMenu("GPT-5 Codex");
  expect(within(localModels).getByPlaceholderText(SEARCH)).toBeTruthy();
  expect(
    within(localModels).getAllByRole("menuitemradio").map(modelRowName),
  ).toEqual(["GPT-5 Codex"]);
  expect(within(localModels).queryByText(CLOUD_MODEL.displayName)).toBeNull();
  expect(within(localModels).queryByText(AUTO_LABEL)).toBeNull();
  await closeMenu();

  await choose(await openMenu(CODEX_PLACE), messages.chat.runOn.cloud);
  expect(chosen).toEqual([LOCAL_TARGET, { kind: "cloud", approvals: "ask" }]);
  await waitForMenuClosed();
  const cloudModels = await openMenu(AUTO_LABEL);
  expect(within(cloudModels).getByPlaceholderText(SEARCH)).toBeTruthy();
  expect(within(cloudModels).getByText(CLOUD_MODEL.displayName)).toBeTruthy();
});

test("the computer's agents say whether they can take a turn, and what to do when not", async () => {
  const { chosen } = renderChips(
    { kind: "cloud", approvals: "ask" },
    {
      ...READINESS,
      runners: READINESS.runners.map((runner) => ({
        ...runner,
        harnesses: [
          ...runner.harnesses,
          { id: "claude-code", state: "needs_login", version: "2.1.309" },
        ],
      })),
    },
  );
  const places = await openMenu(CLOUD_PLACE);
  await choose(places, messages.chat.runOn.yourComputer);
  expect(within(places).queryByText("Claude Code")).toBeNull();
  await act(async () => {
    fireEvent.click(within(places).getByText(messages.chat.runOn.connectAgent));
  });
  const claude = within(places)
    .getAllByRole("menuitem")
    .find((item) => item.textContent.startsWith("Claude Code"));
  // Not a place to run: choosing it opens its sign-in in stella desktop.
  expect(claude?.getAttribute("role")).toBe("menuitem");
  expect(claude?.textContent).toContain(messages.chat.runOn.hintSignIn);
  const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(
    () => undefined,
  );
  await act(async () => {
    if (claude !== undefined) {
      fireEvent.click(claude);
    }
  });
  expect(open).toHaveBeenCalledWith(
    "stella://settings/agents?harness=claude-code",
  );
  expect(chosen).toEqual([LOCAL_TARGET]);
});

test("a chat on a computer that is offline says so on the where chip", async () => {
  renderChips(LOCAL_TARGET, {
    ...READINESS,
    runners: READINESS.runners.map((runner) => ({
      ...runner,
      connected: false,
    })),
  });
  const offline = `${CODEX_PLACE}. ${messages.chat.localRun.stateOffline}`;
  const places = await openMenu(offline);
  const items = within(places).getAllByRole("menuitem");
  // Each agent says to open stella desktop, and choosing it does so.
  expect(items.map((item) => item.getAttribute("aria-disabled"))).toEqual([
    null,
    null,
  ]);
  expect(items.at(0)?.textContent).toContain(messages.chat.runOn.hintOffline);
});

test("an agent starts on the model it marks as its default, offered first", async () => {
  const { chosen } = renderChips(
    { kind: "cloud", approvals: "ask" },
    {
      ...READINESS,
      runners: READINESS.runners.map((runner) => ({
        ...runner,
        harnesses: [
          {
            id: "codex",
            state: "ready",
            version: "0.50.0",
            capabilities: ["approvals"],
            approvalModes: ["ask"],
            models: [
              { id: "gpt-5-codex", label: "GPT-5 Codex", reasoningEfforts: [] },
              {
                id: "gpt-6.1-sol",
                label: "GPT-6.1 Sol",
                isDefault: true,
                reasoningEfforts: [],
              },
            ],
          },
        ],
      })),
    },
  );
  const places = await openMenu(CLOUD_PLACE);
  await choose(places, messages.chat.runOn.yourComputer);
  await choose(places, "Codex");
  expect(chosen).toEqual([{ ...LOCAL_TARGET, model: "gpt-6.1-sol" }]);
  await waitForMenuClosed();
  // The default is the agent's Recommended model, as stella's are listed;
  // the rest wait under All models.
  const models = await openMenu("GPT-6.1 Sol");
  const rows = () =>
    within(models).getAllByRole("menuitemradio").map(modelRowName);
  expect(within(models).getByText(messages.common.recommended)).toBeTruthy();
  expect(rows()).toEqual(["GPT-6.1 Sol"]);
  await act(async () => {
    fireEvent.click(
      within(models).getByRole("menuitem", {
        name: new RegExp(messages.chat.modelSelector.allModels, "u"),
      }),
    );
  });
  expect(rows()).toEqual(["GPT-6.1 Sol", "GPT-5 Codex"]);
  // Search covers every model the agent offers, folded or not.
  await act(async () => {
    fireEvent.change(within(models).getByPlaceholderText(SEARCH), {
      target: { value: "5 codex" },
    });
  });
  expect(rows()).toEqual(["GPT-5 Codex"]);
});

test("Codex recommends offered Astra and Sol together without switching the current model", async () => {
  const { chosen } = renderChips(
    { ...LOCAL_TARGET, model: "gpt-6.2-sol" },
    {
      ...READINESS,
      runners: READINESS.runners.map((runner) => ({
        ...runner,
        harnesses: runner.harnesses.map((harness) => ({
          ...harness,
          models: [
            {
              id: "gpt-6.3-astra",
              label: "GPT-6.3 Astra",
              reasoningEfforts: [],
            },
            {
              id: "gpt-6.2-sol",
              label: "GPT-6.2 Sol",
              isDefault: true,
              reasoningEfforts: [],
            },
            {
              id: "gpt-6.2-astra",
              label: "GPT-6.2 Astra",
              reasoningEfforts: [],
            },
          ],
        })),
      })),
    },
  );
  const menu = await openMenu("GPT-6.2 Sol");
  expect(within(menu).getAllByRole("menuitemradio").map(modelRowName)).toEqual([
    "GPT-6.3 Astra",
    "GPT-6.2 Sol",
  ]);
  expect(chosen).toEqual([]);
});

test("a member without computer access can still choose browser permissions", async () => {
  const { chosen } = renderChips(
    { kind: "cloud", approvals: "ask" },
    { status: "hidden", maxApprovals: "full_auto" },
  );
  expect(await screen.findByRole("button", { name: AUTO_LABEL })).toBeTruthy();
  expect(screen.queryByRole("button", { name: CLOUD_PLACE })).toBeNull();
  const menu = await openMenu(messages.chat.localRun.permissions);
  expect(within(menu).queryByText(messages.chat.runOn.yourComputer)).toBeNull();
  await choose(menu, "Auto");
  expect(chosen).toEqual([{ kind: "cloud", approvals: "full_auto" }]);
});

/** Reading the member's computers answers with a server error. */
const failRunnerReads = () => {
  const served = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      return pathname.endsWith("/chat/local-runners")
        ? Response.json({ message: "unavailable" }, { status: 503 })
        : await served(input, init);
    },
    { preconnect: () => undefined },
  );
  return () => {
    globalThis.fetch = served;
  };
};

test("a failed read of the computers keeps the where chip, says so, and offers a retry", async () => {
  const restore = failRunnerReads();
  try {
    renderChips({ kind: "cloud", approvals: "ask" }, "unreadable");
    const places = await openMenu(CLOUD_PLACE);
    expect(
      await within(places).findByText(messages.chat.runOn.checkFailed),
    ).toBeTruthy();
    expect(
      within(places).getByRole("menuitem", { name: messages.common.retry }),
    ).toBeTruthy();
  } finally {
    restore();
  }
});

test("a chat on the computer whose read failed says so on both chips, claiming nothing else", async () => {
  const restore = failRunnerReads();
  try {
    renderChips(LOCAL_TARGET, "unreadable");
    const failed = `${CODEX_PLACE}. ${messages.chat.runOn.checkFailed}`;
    expect(await screen.findByRole("button", { name: failed })).toBeTruthy();
    const models = await openMenu("gpt-5-codex");
    expect(
      await within(models).findByText(messages.chat.runOn.checkFailed),
    ).toBeTruthy();
    expect(
      within(models).queryByText(messages.chat.localRun.stateUnavailable),
    ).toBeNull();
  } finally {
    restore();
  }
});

test("a choice that could not be read says so with a retry, and where turns run can still be picked", async () => {
  const retry = mock(async () => await Promise.reject(new Error("Not read")));
  const { chosen } = renderChips(null, READINESS, [CLOUD_MODEL], {
    state: {
      type: "failed",
      view: { type: "error", error: new Error("Not read"), retry },
    },
  });
  // The model stella would answer with is the thread's to say, and unread.
  expect(screen.queryByText(messages.chat.modelSelector.autoLabel)).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(
    messages.common.loadFailed,
  );
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.retry }),
    );
  });
  expect(retry).toHaveBeenCalledTimes(1);

  // No place is claimed: the chip says so, and its menu marks none.
  expect(screen.queryByRole("button", { name: CLOUD_PLACE })).toBeNull();
  const menu = await openMenu(messages.chat.runOn.checkFailed);
  for (const place of within(menu).getAllByRole("menuitemradio")) {
    expect(place.getAttribute("aria-checked")).toBe("false");
  }
  await choose(menu, "Codex");
  expect(chosen).toEqual([LOCAL_TARGET]);
  // The agent's own model is known from the pick; the thread stays unread.
  expect(
    await screen.findByRole("button", { name: "GPT-5 Codex" }),
  ).toBeDefined();
  expect(screen.getByRole("alert")).toBeDefined();
});

test("a permission pick keeps the where menu open for another choice", async () => {
  const claude = {
    kind: "local",
    harness: "claude-code",
    model: "sonnet",
    approvals: "ask",
    reasoningEffort: null,
  } as const satisfies ChatRunTarget;
  const { chosen } = renderChips(claude, {
    ...READINESS,
    runners: READINESS.runners.map((runner) => ({
      ...runner,
      harnesses: [
        ...runner.harnesses,
        {
          id: "claude-code",
          state: "ready",
          version: "2.1.309",
          capabilities: ["approvals"],
          approvalModes: ["ask", "auto"],
          models: [{ id: "sonnet", label: "Sonnet", reasoningEfforts: [] }],
        },
      ],
    })),
  });
  const places = await openMenu("Runs on: Your computer, Claude Code");
  await choose(places, "Auto");
  expect(chosen).toEqual([{ ...claude, approvals: "auto" }]);
  expect(screen.queryByRole("menu") === null).toBe(false);
});

test("Auto and named models are exclusive choices and search only offers matching models", async () => {
  renderChips({ kind: "cloud", approvals: "ask" });
  const menu = await openMenu(AUTO_LABEL);
  const automatic = within(menu).getByRole("menuitemradio", { checked: true });
  expect(automatic.textContent).toContain(AUTO_LABEL);
  await act(async () => {
    fireEvent.click(automatic);
  });
  await waitForMenuClosed();

  const picker = await openMenu(AUTO_LABEL);
  await act(async () => {
    fireEvent.change(within(picker).getByPlaceholderText(SEARCH), {
      target: { value: CLOUD_MODEL.displayName },
    });
  });
  const match = within(picker).getByRole("menuitemradio");
  expect(match.textContent).toContain(CLOUD_MODEL.displayName);
  expect(
    within(picker).queryByText(messages.chat.consult.combineModels),
  ).toBeNull();
  await act(async () => {
    fireEvent.click(match);
  });
  await waitForMenuClosed();

  const manual = await openMenu("GPT-5 | Default");
  expect(
    within(manual).getByRole("menuitemradio", { checked: true }).textContent,
  ).toContain(CLOUD_MODEL.displayName);
  await choose(manual, AUTO_LABEL);
  await waitForMenuClosed();
  expect(await screen.findByRole("button", { name: AUTO_LABEL })).toBeTruthy();
});

test("an Azure deployment is offered in the cloud picker under its deployment name", async () => {
  renderChips({ kind: "cloud", approvals: "ask" }, READINESS, [
    CLOUD_MODEL,
    AZURE_DEPLOYMENT,
  ]);
  const cloudModels = await openMenu(AUTO_LABEL);
  const row = within(cloudModels)
    .getAllByRole("menuitemradio")
    .find((item) => item.textContent.includes(AZURE_DEPLOYMENT.displayName));
  expect(row).toBeDefined();
  // Its own route: no "via" line, and no reasoning-effort submenu.
  expect(row?.textContent).not.toContain("via");
  expect(
    within(cloudModels).getByText(AZURE_DEPLOYMENT.displayName),
  ).toBeTruthy();
});

test("the model menu opens the one-shot picker from the model chip", async () => {
  renderChips({ kind: "cloud", approvals: "ask" });
  const name = messages.chat.consult.combineModels;
  expect(screen.queryByRole("button", { name })).toBeNull();
  const menu = await openMenu(AUTO_LABEL);
  const item = within(menu).getByRole("menuitem", { name });
  await act(async () => {
    fireEvent.click(item);
  });
  const picker = await screen.findByRole("dialog", { name });
  expect(
    within(picker).getByText(messages.chat.consult.oneShotHint),
  ).toBeTruthy();
  const threadRef = {
    scope: "global",
    threadId: toChatThreadId("thread-local-run"),
  } as const;
  await act(async () => setChatAnonymized(threadRef, true));
  expect(screen.queryByRole("dialog", { name }) === null).toBe(true);
  await act(async () => setChatAnonymized(threadRef, false));
  expect(screen.queryByRole("dialog", { name }) === null).toBe(true);
  await waitForMenuClosed();
});
