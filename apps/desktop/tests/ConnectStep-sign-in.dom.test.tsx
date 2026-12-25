import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { nextMacrotask } from "@stll/concurrency/event-loop";

import type { OnboardingSnapshot } from "../src/onboarding/onboarding-types";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { ConnectStep } = await import("../src/onboarding/ConnectStep");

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

const NOT_CONNECTED = {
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

const openStep = (snapshot: OnboardingSnapshot) => {
  let continued = 0;
  const view = render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <ConnectStep
        onBack={undefined}
        onContinue={() => {
          continued += 1;
        }}
        snapshot={snapshot}
      />
    </DesktopIntlProvider>,
  );
  return { continued: () => continued, view };
};

test("a person who is not connected can skip the step", () => {
  mockIPC(() => null, { shouldMockEvents: true });
  const { continued, view } = openStep(NOT_CONNECTED);

  expect(view.queryByRole("button", { name: onboarding.continue })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: onboarding.skip }));
  expect(continued()).toBe(1);
});

test("a connected person whose account could not be read tries again, sees it and goes on", async () => {
  const answers: unknown[] = [
    { name: 7 },
    { name: "Tereza Horáková", organization: "Horáková & Vrba" },
  ];
  mockIPC(
    (command) =>
      command === "onboarding_get_account" ? answers.shift() : null,
    { shouldMockEvents: true },
  );
  const { continued, view } = openStep({ ...NOT_CONNECTED, linked: true });

  await view.findByText(onboarding.connectAccountUnread);
  fireEvent.click(view.getByRole("button", { name: onboarding.tryAgain }));
  await view.findByText("Tereza Horáková");
  view.getByText("Horáková & Vrba");
  expect(view.queryByText(onboarding.connectAccountUnread)).toBeNull();

  expect(view.queryByRole("button", { name: onboarding.skip })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: onboarding.continue }));
  expect(continued()).toBe(1);
});

test("a person can start signing in again while the window waits, or after the browser did not open", async () => {
  const answers = [
    async () => null,
    async () => await Promise.reject(new Error("no browser")),
    async () => null,
  ];
  let opened = 0;
  mockIPC(
    async (command) => {
      if (command !== "open_stella_account") {
        return null;
      }
      const answer = answers[opened];
      opened += 1;
      return await answer?.();
    },
    { shouldMockEvents: true },
  );
  const { view } = openStep(NOT_CONNECTED);
  const signIn = () =>
    fireEvent.click(
      view.getByRole("button", { name: onboarding.connectSignIn }),
    );
  expect(view.queryByText(onboarding.connectWaiting)).toBeNull();

  signIn();
  await view.findByText(onboarding.connectWaiting);
  expect(opened).toBe(1);

  // The browser window may be closed by now, so the action stays usable.
  signIn();
  await view.findByText(onboarding.connectFailed);
  expect(view.queryByText(onboarding.connectWaiting)).toBeNull();
  expect(opened).toBe(2);

  signIn();
  await view.findByText(onboarding.connectWaiting);
  expect(view.queryByText(onboarding.connectFailed)).toBeNull();
  expect(opened).toBe(3);
});
