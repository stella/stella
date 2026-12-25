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
