import { act, createRef, useImperativeHandle } from "react";
import type { PropsWithChildren, Ref } from "react";

import { plugin } from "bun";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { IntlProvider } from "use-intl";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import type { handoffSession } from "@/state/keyboard-dictation";

registerDomEnvironment({ url: "http://localhost/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { createRoot } = await import("react-dom/client");
const events: string[] = [];
let reader = true;
const Box = ({ children }: PropsWithChildren) => <div>{children}</div>;
const Action = ({
  children,
  onPress,
}: PropsWithChildren<{ onPress: () => void }>) => (
  <button type="button" onClick={onPress}>
    {children}
  </button>
);
plugin({
  name: "native-handoff",
  setup: (build) => {
    build.onResolve(
      { filter: /^@stll\/ui\/(?:decision-bar|button|text|loader)$/u },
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
void mock.module("react-native", () => ({
  AppState: { addEventListener: () => ({ remove: () => undefined }) },
  Pressable: Action,
  ActivityIndicator: () => null,
  StyleSheet: { create: (value: unknown) => value },
  Text: ({ children }: PropsWithChildren) => <span>{children}</span>,
  Platform: { OS: "ios" },
  BackHandler: {},
  useColorScheme: () => "light",
  useWindowDimensions: () => ({ width: 375, fontScale: 1 }),
  View: ({
    children,
    ref,
    accessibilityLabel,
  }: PropsWithChildren<{
    ref?: Ref<HTMLDivElement>;
    accessibilityLabel?: string;
  }>) => (
    <div ref={ref} aria-label={accessibilityLabel}>
      {children}
    </div>
  ),
  ScrollView: ({ children }: PropsWithChildren) => (
    <section>{children}</section>
  ),
  AccessibilityInfo: {
    isScreenReaderEnabled: async () => reader,
    addEventListener: () => ({ remove: () => undefined }),
    sendAccessibilityEvent: (node: HTMLElement, kind: string) =>
      events.push(`${kind} ${node.getAttribute("aria-label") ?? ""}`),
    announceForAccessibilityWithOptions: (
      words: string,
      options: { queue: boolean },
    ) => events.push(`${options.queue ? "queued" : "interrupt"} ${words}`),
  },
}));
const jobId = "df856ffd-58f8-45a6-a0e3-1ed777d52506";
let nativePhase: Phase | "other" = "off";
let onStatus: (() => void) | undefined;
void mock.module("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {
        variant: "development",
        keyboardDictation: { appGroup: "test" },
      },
    },
  },
}));
void mock.module("expo-linking", () => ({}));
const keyboard = {
  configure: () => true,
  status: () => {
    const phase = nativePhase === "other" ? "recording" : nativePhase;
    return {
      active: phase !== "off" && phase !== "failed",
      phase: phase === "off" || phase === "failed" ? "ready" : phase,
      failedStartJobId: phase === "failed" ? jobId : undefined,
      keepWarmSeconds: 0,
      jobId: nativePhase === "other" ? "another" : jobId,
    };
  },
  addListener: (event: string, listener: () => void) => {
    if (event === "onStatus") {
      onStatus = listener;
    }
    return {
      remove: () => {
        onStatus = undefined;
      },
    };
  },
};
void mock.module("expo", () => ({
  requireOptionalNativeModule: (name: string) =>
    name === "KeyboardDictation" ? keyboard : null,
}));
void mock.module("expo-router", () => ({ DarkTheme: {}, DefaultTheme: {} }));
void mock.module("react-native-safe-area-context", () => ({
  SafeAreaView: Box,
}));
void mock.module("uniwind", () => ({
  withUniwind: (component: unknown) => component,
}));
const { useKeyboardHandoffStatus } = await import("./use-keyboard-status");
const { KeyboardHandoffBody } = await import("./keyboard-handoff-body");
type Session = ReturnType<typeof handoffSession>;
type Phase = Extract<Session, { type: "warm" }>["phase"] | "failed" | "off";
// Hold the next native paint until all changes for that frame have committed.
const pending = new Map<number, FrameRequestCallback>();
let handle = 0;
const frame = () => {
  const callbacks = [...pending.values()];
  pending.clear();
  for (const paint of callbacks) {
    paint(0);
  }
};
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  mock.restore();
  pending.clear();
  events.length = 0;
  reader = true;
  nativePhase = "off";
});
afterAll(unregisterDomEnvironment);
const mount = () => {
  spyOn(globalThis, "requestAnimationFrame").mockImplementation((callback) => {
    handle += 1;
    pending.set(handle, callback);
    return handle;
  });
  spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
    if (typeof id === "number") {
      pending.delete(id);
    }
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
  };
  return { host, root };
};

test.each([
  "starting",
  "recording",
  "ready",
  "transcribing",
  "failed",
  "other",
  "off",
] as const)(
  "a started handoff reads %s before the delayed native status event",
  async (next) => {
    const { host, root } = mount();
    nativePhase = "off";
    const start = createRef<() => void>();
    const Handoff = () => {
      const { session, refresh, onOutcome } = useKeyboardHandoffStatus();
      useImperativeHandle(
        start,
        () => () => onOutcome({ type: "started", jobId }),
      );
      return (
        <KeyboardHandoffBody
          session={session}
          refresh={refresh}
          onCancel={() => false}
          onStop={() => false}
        />
      );
    };
    await act(async () =>
      root.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <Handoff />
        </IntlProvider>,
      ),
    );
    nativePhase = next;
    expect(start.current).not.toBeNull();
    await act(async () => start.current?.());
    frame();
    const before = host.textContent;
    const spoken = [...events];
    expect(onStatus).toBeDefined();
    await act(async () => onStatus?.());
    frame();
    expect(before).toBe(host.textContent);
    expect(before.includes(messages.keyboardDictation.micOff)).toBe(
      next === "off" || next === "other",
    );
    const expected: string[] = [];
    if (next === "failed") {
      expected.push(`queued ${messages.keyboardDictation.micFailed}`);
    } else if (next === "off") {
      expected.push(`queued ${messages.keyboardDictation.micOff}`);
    }
    expect(spoken).toEqual(expected);
    expect(events).toEqual(expected);
  },
);

const fixture = async () => {
  const { host, root } = mount();
  let phase: Phase = "starting";
  const render = () => {
    const session: Session =
      phase === "failed" || phase === "off"
        ? { type: phase }
        : { type: "warm", jobId: "test", phase, warmUntil: 0 };
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <KeyboardHandoffBody
          session={session}
          onStop={() => accepted}
          onCancel={() => accepted}
          refresh={render}
        />
      </IntlProvider>,
    );
  };
  let accepted = true;
  const show = async (next: Phase) => {
    phase = next;
    await act(async () => render());
  };
  await show("starting");
  return {
    host,
    show,
    press: async (name: string, next: Phase, ok = true) => {
      accepted = ok;
      const button = [...host.querySelectorAll("button")].find(
        (b) => b.textContent === name,
      );
      expect(button).toBeDefined();
      if (ok) {
        phase = next;
      }
      await act(async () => button?.click());
    },
  };
};

test("the keyboard keeps its scroll area, spoken status and text throughout a take", async () => {
  const { host, show } = await fixture();
  const scroll = host.querySelector("section");
  const words = host.querySelector("span");
  const status = words?.parentElement;
  expect(scroll).not.toBeNull();
  expect(words).not.toBeNull();
  for (const phase of [
    "recording",
    "transcribing",
    "ready",
    "off",
    "starting",
    "failed",
  ] as const) {
    await show(phase);
    expect(host.querySelector("section")).toBe(scroll);
    expect(host.querySelector("span")).toBe(words);
    expect(host.querySelector("span")?.parentElement).toBe(status);
    if (phase === "recording") {
      expect(status?.getAttribute("aria-label")).toBe(
        messages.quickDictation.activityRecording,
      );
      expect(words?.textContent).toBe(messages.keyboardDictation.recordingHere);
      frame();
      expect(events).toEqual([]);
    }
  }
});

test.each([
  ["Stop", "transcribing", messages.keyboard.transcribing],
  ["Cancel", "off", messages.keyboardDictation.micOff],
] as const)(
  "%s gives focus once to the drawn status without also speaking",
  async (name, next, label) => {
    const { show, press } = await fixture();
    await show("recording");
    await press(name, next);
    frame();
    await show(next);
    frame();
    expect(events).toEqual([`focus ${label}`]);
  },
);

test("a failed press or a press with unchanged status cannot claim a later update", async () => {
  const { show, press } = await fixture();
  await show("recording");
  await press("Stop", "recording", false);
  await show("transcribing");
  frame();
  await show("recording");
  await press("Stop", "recording");
  await show("off");
  frame();
  expect(events).toEqual([
    `queued ${messages.keyboard.transcribing}`,
    `queued ${messages.keyboardDictation.micOff}`,
  ]);
});

test("the newest status cancels a pending focus or announcement, closing cancels both", async () => {
  const { show, press } = await fixture();
  await show("recording");
  await press("Stop", "transcribing");
  await show("failed");
  await show("off");
  frame();
  expect(events).toEqual([`queued ${messages.keyboardDictation.micOff}`]);
  await show("recording");
  await press("Cancel", "off");
  await cleanup?.();
  cleanup = undefined;
  frame();
  expect(events).toHaveLength(1);
});

test("with the screen reader off there is no focus move or speech", async () => {
  reader = false;
  const { show, press } = await fixture();
  await show("recording");
  await press("Stop", "transcribing");
  frame();
  await show("ready");
  frame();
  expect(events).toEqual([]);
});
