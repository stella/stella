import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type {
  ConnectedAccount,
  OnboardingSnapshot,
} from "../src/onboarding/onboarding-types";

GlobalRegistrator.register({ url: "http://localhost/" });

const { cleanup, render } = await import("@testing-library/react");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");
const { ConnectStep } = await import("../src/onboarding/ConnectStep");

afterEach(() => {
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const CONNECTED = {
  activityAvailable: false,
  clipboardAvailable: true,
  activityPermissions: [],
  dictationAvailable: false,
  dictationPermissions: [],
  linked: true,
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

const FIRST = { name: "Tereza Horáková", organization: "Horáková & Vrba" };
const SECOND = { name: "Marek Vrba", organization: "Vrba & Partner" };

const connectStep = (snapshot: OnboardingSnapshot) => (
  <DesktopIntlProvider language="en" messages={defaultMessages}>
    <ConnectStep
      onBack={undefined}
      onContinue={() => undefined}
      snapshot={snapshot}
    />
  </DesktopIntlProvider>
);

test("another account never shows under the name of the one before it", async () => {
  const second = Promise.withResolvers<ConnectedAccount>();
  const answers = [Promise.resolve(FIRST), second.promise];
  mockIPC(
    async (command) =>
      command === "onboarding_get_account" ? await answers.shift() : null,
    { shouldMockEvents: true },
  );
  const { findByText, queryByText, rerender } = render(connectStep(CONNECTED));
  await findByText(FIRST.name);

  rerender(connectStep({ ...CONNECTED, linked: false }));
  await findByText(defaultMessages.onboarding.connectNotConnected);
  rerender(connectStep(CONNECTED));
  await findByText(defaultMessages.onboarding.connectConnected);
  expect(queryByText(FIRST.name)).toBeNull();

  second.resolve(SECOND);
  await findByText(SECOND.name);
  expect(queryByText(FIRST.name)).toBeNull();
});
