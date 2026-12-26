import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { nextMacrotask } from "@stll/concurrency/event-loop";

import type { OnboardingSnapshot } from "../src/onboarding/onboarding-types";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { emit } = await import("@tauri-apps/api/event");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { default: OnboardingApp } =
  await import("../src/onboarding/OnboardingApp");
const { BRAND_CLAIM } = await import("@stll/brand/claim");
const { ACTIVITY_OFF } = await import("./onboarding-activity-native");
const { DICTATION_OFF } = await import("./onboarding-dictation-native");

afterEach(async () => {
  await act(nextMacrotask);
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await nextMacrotask();
  await GlobalRegistrator.unregister();
});

const onboarding = defaultMessages.onboarding;

const CONNECT = {
  activityAvailable: false,
  clipboardAvailable: true,
  activityPermissions: [],
  dictationAvailable: false,
  dictationPermissions: [],
  linked: false,
  mode: { type: "tour" },
  step: "connect",
  steps: ["welcome", "connect", "tryIt", "done"],
  trayLocation: null,
  trayMenu: [],
  menuBarIcons: {
    battery: null,
    controlCenter: null,
    search: null,
    wifi: null,
  },
  taskbarDate: null,
} satisfies OnboardingSnapshot;
const TRY_IT = { ...CONNECT, step: "tryIt" } satisfies OnboardingSnapshot;

type FlowCommand = "onboarding_get_snapshot" | "onboarding_advance";

/** Shows the connect step, then holds every flow command until answered. */
const renderAtConnect = async () => {
  const sent: {
    args: unknown;
    command: FlowCommand;
    answer: (snapshot: OnboardingSnapshot | null) => void;
  }[] = [];
  mockIPC(
    async (command, args) => {
      if (
        command !== "onboarding_get_snapshot" &&
        command !== "onboarding_advance"
      ) {
        return null;
      }
      const { promise, resolve } =
        Promise.withResolvers<OnboardingSnapshot | null>();
      sent.push({ answer: resolve, args, command });
      return await promise;
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <OnboardingApp />
    </DesktopIntlProvider>,
  );
  await act(nextMacrotask);
  const answerLatest = async (snapshot: OnboardingSnapshot | null) => {
    await act(async () => {
      sent.at(-1)?.answer(snapshot);
      await nextMacrotask();
    });
  };
  const accountChanged = async () => {
    await act(async () => {
      await emit("desktop-account-changed");
      await nextMacrotask();
    });
  };
  const skip = async () => {
    fireEvent.click(view.getByRole("button", { name: onboarding.skip }));
    await act(nextMacrotask);
  };
  const tryAgain = async () => {
    fireEvent.click(view.getByRole("button", { name: onboarding.tryAgain }));
    await act(nextMacrotask);
  };
  await answerLatest(CONNECT);
  return {
    accountChanged,
    alert: () => view.queryByRole("alert")?.textContent,
    answerLatest,
    commands: () => sent.map(({ command }) => command),
    sent,
    skip,
    title: () => view.getByRole("heading", { level: 1 }).textContent,
    tryAgain,
  };
};

type OpenWindowOptions = {
  /** The native command that fails, until `allow` is called. */
  refused?: string;
  /** What the native flow answers to a step change. */
  next?: OnboardingSnapshot;
};

/** Opens the window at `snapshot` and records what it asks of the native
 *  flow after that. */
const openWindow = async (
  snapshot: OnboardingSnapshot,
  { refused, next = snapshot }: OpenWindowOptions = {},
) => {
  const asked: { args?: unknown; command: string }[] = [];
  let current = snapshot;
  let failing = refused;
  mockIPC(
    async (command, args) => {
      if (command === "onboarding_get_snapshot") {
        return current;
      }
      if (command === "permissions_get_snapshot") {
        return { rows: [] };
      }
      if (command === "dictation_get_snapshot") {
        return { ...DICTATION_OFF, destinationChosen: true, enabled: true };
      }
      if (command === "activity_get_setup") {
        return { ...ACTIVITY_OFF, recordingStatus: "recording" };
      }
      if (command === "onboarding_advance") {
        asked.push({ args, command });
        return next;
      }
      if (command === "onboarding_open_settings") {
        // Recorded once settings are open: nothing may close the window before.
        await nextMacrotask();
      }
      if (command.startsWith("onboarding_")) {
        asked.push({ command });
      }
      return command === failing
        ? await Promise.reject(new Error("refused"))
        : null;
    },
    { shouldMockEvents: true },
  );
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <OnboardingApp />
    </DesktopIntlProvider>,
  );
  await act(nextMacrotask);
  const click = async (name: string) => {
    fireEvent.click(await view.findByRole("button", { name }));
    await act(nextMacrotask);
  };
  /** The native flow moves the open window to something else. */
  const showInstead = async (replacement: OnboardingSnapshot) => {
    current = replacement;
    await act(async () => {
      await emit("onboarding-changed");
      await nextMacrotask();
    });
  };
  const accountChanged = async () => {
    current = { ...current };
    await act(async () => {
      await emit("desktop-account-changed");
      await nextMacrotask();
    });
  };
  const allow = () => {
    failing = undefined;
  };
  return { accountChanged, allow, asked, click, showInstead, view };
};

const DONE = {
  ...CONNECT,
  linked: true,
  step: "done",
} satisfies OnboardingSnapshot;
const INTRODUCES_DICTATION = {
  ...DONE,
  dictationAvailable: true,
  mode: { feature: "dictation", type: "introduce" },
} satisfies OnboardingSnapshot;
const INTRODUCES_ACTIVITY = {
  ...DONE,
  activityAvailable: true,
  mode: { feature: "activityTimeline", type: "introduce" },
} satisfies OnboardingSnapshot;
const PERMISSION_OFF = {
  ...DONE,
  mode: { permissions: ["microphone"], type: "fix" },
} satisfies OnboardingSnapshot;

type Leaving = {
  leaving: string;
  snapshot: OnboardingSnapshot;
  refused?: string;
  clicks: string[];
  asked: string[];
};

const WAYS_TO_LEAVE: Leaving[] = [
  {
    leaving: "Done on the last step finishes setup",
    snapshot: DONE,
    clicks: [onboarding.done],
    asked: ["onboarding_complete"],
  },
  {
    leaving: "Open settings on the last step opens them and finishes setup",
    snapshot: DONE,
    clicks: [onboarding.openSettings],
    asked: ["onboarding_open_settings", "onboarding_complete"],
  },
  {
    leaving: "setup finishes even when settings do not open",
    snapshot: DONE,
    refused: "onboarding_open_settings",
    clicks: [onboarding.openSettings],
    asked: ["onboarding_open_settings", "onboarding_complete"],
  },
  {
    leaving: "Not now closes the permission notice",
    snapshot: PERMISSION_OFF,
    clicks: [onboarding.notNow],
    asked: ["onboarding_dismiss"],
  },
  {
    leaving: "Done closes the permission notice",
    snapshot: PERMISSION_OFF,
    clicks: [onboarding.done],
    asked: ["onboarding_dismiss"],
  },
  {
    leaving: "Open settings after introducing dictation closes the window too",
    snapshot: INTRODUCES_DICTATION,
    clicks: [onboarding.continue, onboarding.continue, onboarding.openSettings],
    asked: ["onboarding_open_settings", "onboarding_dismiss"],
  },
  {
    leaving: "the dictation introduction closes even when settings do not open",
    snapshot: INTRODUCES_DICTATION,
    refused: "onboarding_open_settings",
    clicks: [onboarding.continue, onboarding.continue, onboarding.openSettings],
    asked: ["onboarding_open_settings", "onboarding_dismiss"],
  },
  {
    leaving: "Open activity after introducing it goes to the Activity window",
    snapshot: INTRODUCES_ACTIVITY,
    clicks: [onboarding.continue, onboarding.openActivity],
    asked: ["onboarding_open_activity"],
  },
];

test.each(WAYS_TO_LEAVE)(
  "$leaving",
  async ({ snapshot, clicks, asked, refused }) => {
    const opened = await openWindow(
      snapshot,
      refused === undefined ? {} : { refused },
    );

    for (const name of clicks) {
      await opened.click(name);
    }

    expect(opened.asked.map(({ command }) => command)).toEqual(asked);
    expect(opened.view.queryByRole("alert")).toBeNull();
  },
);

const REFUSED_WAYS_TO_LEAVE = [
  {
    button: "Done on the last step",
    snapshot: DONE,
    before: [],
    name: onboarding.done,
    refused: "onboarding_complete",
  },
  {
    button: "Open settings on the last step",
    snapshot: DONE,
    before: [],
    name: onboarding.openSettings,
    refused: "onboarding_complete",
  },
  {
    button: "Not now on the permission notice",
    snapshot: PERMISSION_OFF,
    before: [],
    name: onboarding.notNow,
    refused: "onboarding_dismiss",
  },
  {
    button: "Open settings on the dictation introduction",
    snapshot: INTRODUCES_DICTATION,
    before: [onboarding.continue, onboarding.continue],
    name: onboarding.openSettings,
    refused: "onboarding_dismiss",
  },
  {
    button: "Open activity on its introduction",
    snapshot: INTRODUCES_ACTIVITY,
    before: [onboarding.continue],
    name: onboarding.openActivity,
    refused: "onboarding_open_activity",
  },
];

test.each(REFUSED_WAYS_TO_LEAVE)(
  "$button says when the window could not close, and each new try is answered",
  async ({ snapshot, before, name, refused }) => {
    const { allow, asked, click, view } = await openWindow(snapshot, {
      refused,
    });
    const tries = () => asked.filter(({ command }) => command === refused);
    for (const earlier of before) {
      await click(earlier);
    }
    expect(view.queryByRole("alert")).toBeNull();

    await click(name);
    const first = await view.findByRole("alert");
    expect(first.textContent).toBe(
      "This window could not be closed. Try again, or restart stella desktop.",
    );
    expect(tries()).toHaveLength(1);

    // The next try takes the message away, and its refusal adds a new one.
    await click(name);
    const second = await view.findByRole("alert");
    expect(second.textContent).toBe(first.textContent);
    expect(second).not.toBe(first);
    expect(tries()).toHaveLength(2);

    allow();
    await click(name);
    expect(view.queryByRole("alert")).toBeNull();
    expect(tries()).toHaveLength(3);
  },
);

test("the message that the window could not close goes once setup starts again in it", async () => {
  const { click, showInstead, view } = await openWindow(DONE, {
    refused: "onboarding_complete",
  });
  await click(onboarding.done);
  await view.findByRole("alert");

  await showInstead(CONNECT);

  view.getByRole("heading", { name: onboarding.connectTitle });
  expect(view.queryByRole("alert")).toBeNull();
});

test("the message that the window could not close stays while the same step is refreshed, and goes with a step back inside the introduction", async () => {
  const { accountChanged, click, showInstead, view } = await openWindow(
    INTRODUCES_DICTATION,
    { refused: "onboarding_dismiss" },
  );
  await click(onboarding.continue);
  await click(onboarding.continue);
  await click(onboarding.openSettings);
  await view.findByRole("alert");

  await accountChanged();
  view.getByRole("alert");
  // The clipboard shortcut reports a change even where it changes nothing.
  await showInstead({ ...INTRODUCES_DICTATION });
  view.getByRole("alert");

  await click(onboarding.back);
  view.getByRole("button", { name: onboarding.continue });
  expect(view.queryByRole("alert")).toBeNull();
});

test("the opening leads to the first step by itself, and nothing leads back to it", async () => {
  const { asked, view } = await openWindow(
    { ...CONNECT, step: "welcome" },
    { next: CONNECT },
  );
  const sentence = view.getByRole("heading", { name: BRAND_CLAIM.en });
  expect(sentence.closest("[inert]")).toBeNull();

  // The end of the opening's own animation moves the tour on.
  fireEvent.animationEnd(sentence, { animationName: "opening-whole-length" });
  await view.findByRole("heading", { name: onboarding.connectTitle });

  // It lies over the step until it has slid away, so it must let go of it.
  expect(sentence.closest("[inert]")).not.toBeNull();
  expect(asked).toEqual([
    {
      args: { from: "welcome", input: "continue" },
      command: "onboarding_advance",
    },
  ]);
  expect(view.queryByRole("button", { name: onboarding.back })).toBeNull();
});

test("Back on a later step returns to the step before", async () => {
  const { asked, click, view } = await openWindow(TRY_IT, { next: CONNECT });

  await click(onboarding.back);

  expect(asked).toEqual([
    { args: { from: "tryIt", input: "back" }, command: "onboarding_advance" },
  ]);
  view.getByRole("heading", { name: onboarding.connectTitle });
});

test("a step change waits for the refresh under way, so its older answer cannot undo the step", async () => {
  const flow = await renderAtConnect();
  expect(flow.title()).toBe(onboarding.connectTitle);

  await flow.accountChanged();
  await flow.skip();
  expect(flow.commands()).toEqual([
    "onboarding_get_snapshot",
    "onboarding_get_snapshot",
  ]);

  await flow.answerLatest(CONNECT);
  expect(flow.sent.at(-1)).toMatchObject({
    args: { from: "connect", input: "continue" },
    command: "onboarding_advance",
  });
  await flow.answerLatest(TRY_IT);
  expect(flow.title()).toBe(onboarding.tryTitle);
});

test.each([
  { failing: "a refresh", start: "accountChanged" },
  { failing: "a step change", start: "skip" },
] as const)(
  "after $failing gives no readable answer, Try again brings the step back",
  async ({ start }) => {
    const flow = await renderAtConnect();

    await flow[start]();
    await flow.answerLatest(null);
    expect(flow.alert()).toBe(onboarding.errorLoad);

    await flow.tryAgain();
    expect(flow.commands().at(-1)).toBe("onboarding_get_snapshot");
    await flow.answerLatest(CONNECT);
    expect(flow.title()).toBe(onboarding.connectTitle);
    expect(flow.alert()).toBeUndefined();
  },
);

test("a refresh asked for during a step change reads the step after it", async () => {
  const flow = await renderAtConnect();

  await flow.skip();
  await flow.accountChanged();
  expect(flow.commands()).toEqual([
    "onboarding_get_snapshot",
    "onboarding_advance",
  ]);

  await flow.answerLatest(TRY_IT);
  expect(flow.commands()).toEqual([
    "onboarding_get_snapshot",
    "onboarding_advance",
    "onboarding_get_snapshot",
  ]);
  await flow.answerLatest(TRY_IT);
  expect(flow.title()).toBe(onboarding.tryTitle);
});
