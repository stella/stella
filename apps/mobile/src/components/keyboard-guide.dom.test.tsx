import { Result } from "better-result";
import { plugin } from "bun";
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { DICTATION_LEARNED_FIXES_PATH } from "@stll/api-contract/dictation-learned-fixes";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { reportTrialResult } from "@/state/keyboard-guide";
import { device } from "@/test-support/device-modules";
import { NO_ANNOUNCED_FIELDS } from "@/test-support/request-fields";

registerDomEnvironment({ url: "http://localhost:3000/" });
const { act, useEffect } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

plugin({
  name: "keyboard-native-fields",
  setup: (build) => {
    build.onResolve(
      {
        filter:
          /^@stll\/ui\/(?:button|textarea|separator|dotted-detail|switch)$/u,
      },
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
  Switch: () => <input type="checkbox" />,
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
const { SettingChoices } = await import("./setting-choices");
const { DottedDetail } = await import("@stll/ui/dotted-detail");
const { KeyboardGuide } = await import("./keyboard-guide");
const { endKeyboardSession, readKeyboardStatus } =
  await import("@/native/keyboard-dictation");
const container = document.createElement("div");
let cleanup = idle;
const mount = async (seen = false, onDictation?: () => void) => {
  const root = createRoot(container);
  cleanup = () => {
    root.unmount();
    return undefined;
  };
  await act(async () =>
    root.render(
      <IntlProvider timeZone="UTC" locale="en" messages={messages}>
        <KeyboardGuide
          header={(badge) => <rn.View>{badge}</rn.View>}
          seen={seen}
          onDictation={onDictation}
        >
          QWERTZ
        </KeyboardGuide>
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
test("ready settings open dictation, phone settings or the guide independently", async () => {
  const openDictation = mock(() => undefined);
  added = true;
  await mount(true, openDictation);
  expect(container.textContent).toContain("Ready");
  expect(container.textContent).not.toContain("Finish setup");
  await press("Dictation");
  expect(openDictation).toHaveBeenCalledTimes(1);
  expect(openSettings).not.toHaveBeenCalled();
  await press("iPhone Settings");
  expect(openSettings).toHaveBeenCalledTimes(1);
  await press("Show guide");
  expect(container.textContent).toContain("Set up");
});
test("a choice reveals its detail before selection and closes on selection", async () => {
  const root = createRoot(container);
  cleanup = () => {
    root.unmount();
    return undefined;
  };
  const pick = mock((_id: string): void => undefined);
  await act(async () =>
    root.render(
      <SettingChoices
        title="Style"
        hint="Keeps your wording."
        hideHintWhenOpen
        selected="polished"
        detail="Text goes to the provider."
        rows={[
          { id: "polished", title: "Polished" },
          { id: "notes", title: "Notes" },
        ]}
        onPick={pick}
      />,
    ),
  );
  expect(container.textContent).not.toContain("Notes");
  expect(container.textContent).toContain("Keeps your wording.");
  await press("Style");
  expect(container.textContent).not.toContain("Keeps your wording.");
  expect(container.textContent).toContain("Text goes to the provider.");
  expect(pick).not.toHaveBeenCalled();
  await press("Notes");
  expect(pick).toHaveBeenCalledWith("notes");
  expect(container.textContent).not.toContain("Notes");
});

test("opening the microphone detail replaces the caption on the same button", async () => {
  const root = createRoot(container);
  cleanup = () => {
    root.unmount();
    return undefined;
  };
  await act(async () =>
    root.render(
      <DottedDetail
        size="settings"
        title="Microphone"
        hint="Waiting"
        detail="No audio is sent."
      >
        Microphone
      </DottedDetail>,
    ),
  );
  const trigger = container.querySelector("button");
  expect(container.textContent).toContain("Waiting");
  await press("Microphone");
  expect(container.querySelector("button")).toBe(trigger);
  expect(container.textContent).not.toContain("Waiting");
  expect(container.textContent).toContain("No audio is sent.");
  await press("Microphone");
  expect(container.querySelector("button")).toBe(trigger);
  expect(container.textContent).toContain("Waiting");
  expect(container.textContent).not.toContain("No audio is sent.");
});

test("switch help keeps the short hint in the same header when open", async () => {
  const root = createRoot(container);
  cleanup = () => {
    root.unmount();
    return undefined;
  };
  await act(async () =>
    root.render(
      <DottedDetail
        size="settings"
        title="Legal citations"
        hint="Section 2(1)"
        detail="Citations use legal formatting."
        trailing={<input type="checkbox" />}
      >
        Legal citations
      </DottedDetail>,
    ),
  );
  const trigger = container.querySelector("button");
  const control = container.querySelector("input");
  for (const expanded of [true, false]) {
    await press("Legal citations");
    expect(container.querySelector("button")).toBe(trigger);
    expect(trigger?.textContent).toContain("Section 2(1)");
    expect(trigger?.parentElement?.contains(control)).toBe(true);
    expect(trigger?.parentElement?.textContent).not.toContain(
      "Citations use legal formatting.",
    );
    expect(
      container.textContent.includes("Citations use legal formatting."),
    ).toBe(expanded);
  }
});

test("opening Dictation syncs learned fixes once even with the list closed", async () => {
  const { DictationSetting } = await import("./dictation-setting");
  const session = {
    signInId: "sign-in-1",
    serverUrl: "https://stella.example.test",
    issuer: "https://stella.example.test",
    tokenEndpoint: "https://stella.example.test/oauth2/token",
    clientId: "client-1",
    resource: "https://stella.example.test/v1",
    refreshToken: "refresh-1",
    userId: "user-1",
  };
  const source = {
    session: () => session,
    accessToken: async () => Result.ok("access-1"),
    invalidate: idle,
    requestFields: NO_ANNOUNCED_FIELDS,
  };
  let reads = 0;
  const previous = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) => {
      if (
        new URL(new Request(input).url).pathname ===
        DICTATION_LEARNED_FIXES_PATH
      ) {
        reads += 1;
        return Response.json({ generation: 1, fixes: [] });
      }
      return new Response(null, { status: 503 });
    },
    { preconnect: idle },
  );
  const root = createRoot(container);
  cleanup = () => {
    root.unmount();
    globalThis.fetch = previous;
  };
  await act(async () =>
    root.render(
      <IntlProvider timeZone="UTC" locale="en" messages={messages}>
        <DictationSetting session={session} source={source} />
      </IntlProvider>,
    ),
  );
  expect(container.textContent).toContain(
    messages.settings.dictationLearnedTitle,
  );
  expect(container.textContent).not.toContain(
    messages.settings.dictationLearnedEmpty,
  );
  expect(reads).toBe(1);
  await press(messages.settings.dictationLearnedTitle);
  expect(container.textContent).toContain(
    messages.settings.dictationLearnedEmpty,
  );
  expect(reads).toBe(1);
});
