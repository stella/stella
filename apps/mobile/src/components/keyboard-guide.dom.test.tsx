import { plugin } from "bun";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { reportTrialResult } from "@/state/keyboard-guide";
import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });
const { act, useEffect } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

plugin({
  name: "keyboard-native-fields",
  setup: (build) => {
    build.onResolve(
      { filter: /^@stll\/ui\/(?:button|textarea|separator)$/u },
      ({ path }) => ({
        path: fileURLToPath(
          new URL(
            `../../../../packages/ui/src/components/${path.slice("@stll/ui/".length)}.native.tsx`,
            import.meta.url,
          ),
        ),
      }),
    );
  },
});
const rn = await import("react-native");
const idle = () => undefined;
const app = device.appStateListeners;
const status = new Set<() => void>();
let added: boolean | undefined = false;
let recording = false;
let ready = false;
let olderBuild = false;
let permissionFails = false;
const openSettings = mock(async () => undefined);
void mock.module("expo-linking", () => ({ openSettings }));
let installed = false;
let confirmed = false;
let received: string = "";
let change: (value: string) => void = idle;
let focus: () => void = idle;
const jobId = "9a00900e-26ea-40a8-88e6-d54075884e02";
const answer = "The meeting starts at ten.";
const close = mock(() => {
  confirmed = false;
  ready = false;
});
class Still {
  setValue() {}
  interpolate() {
    return 0;
  }
}
void mock.module("react-native", () => ({
  ...rn,
  Animated: { Value: Still, View: rn.View },
  Keyboard: { isVisible: () => false, addListener: () => ({ remove: idle }) },
  AccessibilityInfo: {
    addEventListener: () => ({ remove: idle }),
    isReduceMotionEnabled: async () => true,
  },
  TextInput: ({
    value,
    onChangeText,
    onFocus,
  }: {
    value: string;
    onChangeText: (v: string) => void;
    onFocus: () => void;
  }) => {
    change = onChangeText;
    focus = onFocus;
    received = value;
    return <span>{value}</span>;
  },
}));
void mock.module("expo-audio", () => ({
  getRecordingPermissionsAsync: async () => {
    if (permissionFails) {
      throw new Error("Permission could not be read");
    }
    return { granted: true };
  },
  requestRecordingPermissionsAsync: async () => ({ granted: true }),
}));
void mock.module("expo-router", () => ({
  useFocusEffect: (fn: () => () => void) => useEffect(fn, [fn]),
}));
void mock.module("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {
        variant: "development",
        keyboardDictation: { appGroup: "group.keyboard" },
      },
    },
  },
}));
void mock.module("expo", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "KeyboardDictation"
      ? {
          configure: () => true,
          keyboardAdded: () => added,
          addListener: (event: string, cb: () => void) => {
            if (event === "onStatus") {
              status.add(cb);
            }
            return { remove: () => status.delete(cb) };
          },
          get startPractice() {
            if (olderBuild) {
              return undefined;
            }
            return () => {
              ready = true;
              return true;
            };
          },
          endPractice: close,
          end: close,
          cancelCapture: idle,
          status: () => ({
            active: recording,
            keepWarmSeconds: 0,
            keyboardSeenAt: installed ? Number.MAX_SAFE_INTEGER : undefined,
            phase: recording ? "recording" : "ready",
            jobId: recording ? jobId : undefined,
            inserted: confirmed
              ? { jobId, at: Number.MAX_SAFE_INTEGER }
              : undefined,
          }),
        }
      : null,
}));
const { KeyboardGuide } = await import("./keyboard-guide");
const { endKeyboardSession, readKeyboardStatus } =
  await import("@/native/keyboard-dictation");
const container = document.createElement("div");
let cleanup = idle;
const mount = async (seen = false) => {
  const root = createRoot(container);
  cleanup = () => {
    root.unmount();
    return undefined;
  };
  await act(async () =>
    root.render(
      <IntlProvider timeZone="UTC" locale="en" messages={messages}>
        <KeyboardGuide seen={seen}>QWERTZ</KeyboardGuide>
      </IntlProvider>,
    ),
  );
};
const press = async (label: string) => {
  const button = [...container.querySelectorAll("button")].find((el) =>
    el.textContent.includes(label),
  );
  if (!button) {
    throw new Error(`Missing ${label}`);
  }
  await act(async () => button.click());
};
const ring = async () =>
  await act(async () => {
    for (const update of status) {
      update();
    }
  });
afterEach(async () => {
  await act(async () => cleanup());
  close.mockClear();
  olderBuild = false;
  permissionFails = false;
  openSettings.mockClear();
  added = false;
  installed = false;
  confirmed = false;
  recording = false;
  ready = false;
});
afterAll(async () => await unregisterDomEnvironment());
test("an existing keyboard goes to settings even without the new status", async () => {
  added = undefined;
  await mount(true);
  expect(container.textContent).not.toContain("Ready");
  expect(container.textContent).toContain("QWERTZ");
  expect(container.textContent).not.toContain("Set up");
});
test("a build without practice returns to settings instead of retrying", async () => {
  olderBuild = true;
  await mount();
  await press("Set up");
  await press("Next");
  expect(container.textContent).toContain("QWERTZ");
  expect(container.textContent).not.toContain("Try again");
  expect(ready).toBe(false);
});
test("sign-out closes the native session even with only an insertion receipt left", () => {
  confirmed = true;
  expect(readKeyboardStatus()?.inserted?.jobId).toBe(jobId);
  endKeyboardSession();
  expect(close).toHaveBeenCalledTimes(1);
  expect(readKeyboardStatus()?.inserted).toBeUndefined();
});
test("a removed keyboard shows the settings path before opening the phone settings", async () => {
  await mount(true);
  await press("Finish setup");
  expect(openSettings).not.toHaveBeenCalled();
  expect(container.textContent).toContain(
    "Keyboards › stella › Allow Full Access",
  );
  await press("Open Settings");
  expect(openSettings).toHaveBeenCalledTimes(1);
});
test("a failed permission read leaves the microphone unticked and all exits available", async () => {
  permissionFails = true;
  await mount();
  await press("Set up");
  expect(container.textContent).toContain("Continue");
  await press("Next");
  await act(async () => focus());
  expect(ready).toBe(false);
  expect(container.textContent).toContain("Try again");
  await press("Skip");
  expect(container.textContent).toContain("QWERTZ");
});
test("reduced motion presents all three instructions together without listening", async () => {
  await mount();
  await press("Set up");
  await press("Next");
  expect(container.textContent).toContain("Hold the bottom-left");
  expect(container.textContent).toContain("Choose stella");
  expect(container.textContent).toContain("On the keyboard, tap");
  expect(ready).toBe(false);
});
test("Not now, Next and Skip work without a keyboard tick", async () => {
  await mount();
  await press("Not now");
  await press("Show guide");
  await press("Set up");
  await press("What can the keyboard see?");
  expect(container.textContent).toContain(
    "Keeping the microphone ready does not send audio.",
  );
  await press("Don’t see Keyboards?");
  expect(container.textContent).toContain("Add New Keyboard");
  await press("Next");
  await act(async () => focus());
  expect(ready).toBe(true);
  expect(container.textContent).toContain(
    "Keeping the microphone ready does not send audio.",
  );
  expect(container.textContent).toContain("Choose stella");
  await press("Skip");
  expect(ready).toBe(false);
  expect(container.textContent).toContain("QWERTZ");
});
test("the trial follows the keyboard, and waits for Paste in its field", async () => {
  await mount();
  await press("Set up");
  await press("Next");
  await act(async () => focus());
  installed = true;
  recording = true;
  await ring();
  expect(container.textContent).not.toContain("Choose stella");
  await act(async () =>
    reportTrialResult({ jobId, outcome: { type: "text", text: answer } }),
  );
  confirmed = true;
  recording = false;
  await ring();
  expect(container.textContent).not.toContain("It works");
  await act(async () => change(answer));
  expect(received).toBe(answer);
  expect(container.textContent).toContain("It works");
  expect(ready).toBe(false);
});
test("lock releases the active microphone without waiting for unmount", async () => {
  await mount();
  await press("Set up");
  await press("Next");
  await act(async () => focus());
  expect(ready).toBe(true);
  await act(async () => {
    for (const notify of app) {
      notify("background");
    }
  });
  expect(ready).toBe(false);
  expect(close).toHaveBeenCalledTimes(1);
});
