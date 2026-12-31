import type { PropsWithChildren, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { plugin } from "bun";
import { expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { IntlProvider } from "use-intl";

import messages from "@/i18n/langs/en.json";

let width = 390;
const Wrapper = ({ children }: PropsWithChildren) => <div>{children}</div>;
plugin({
  name: "native-decisions",
  setup: (build) => {
    build.onResolve(
      { filter: /^@stll\/ui\/(?:decision-bar|button)$/u },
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
  View: Wrapper,
  Text: Wrapper,
  Pressable: ({
    accessibilityLabel,
    children,
  }: PropsWithChildren<{ accessibilityLabel?: string }>) => (
    <button type="button">{accessibilityLabel ?? children}</button>
  ),
  Platform: { OS: "ios" },
  BackHandler: {},
  useColorScheme: () => "light",
  ActivityIndicator: Wrapper,
  useWindowDimensions: () => ({ width, fontScale: 1 }),
}));
void mock.module("expo-router", () => ({
  DarkTheme: {},
  DefaultTheme: {},
  useCanGoBack: () => false,
  useFocusEffect: () => undefined,
  useRouter: () => ({}),
  useNavigation: () => ({ isFocused: () => true }),
  Stack: {
    Screen: ({
      options,
    }: {
      options: { headerLeft: () => ReactNode; headerBackVisible: boolean };
    }) => (
      <header>
        {options.headerBackVisible ? "Back" : null}
        {options.headerLeft()}
      </header>
    ),
  },
}));
void mock.module("lucide-react-native", () => ({
  createLucideIcon: () => () => null,
  XIcon: () => "cross",
}));
const { KeyboardHandoffHeader } = await import("./keyboard-handoff-header");
const { handoffSession, parseKeyboardStatus } =
  await import("@/state/keyboard-dictation");
const { KeyboardCaptureButtons } = await import("./keyboard-capture-buttons");

test("Stop comes first in the phone stack and last in the wide row", () => {
  const render = () =>
    renderToStaticMarkup(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <KeyboardCaptureButtons
          onStop={mock(() => undefined)}
          onCancel={mock(() => undefined)}
        />
      </IntlProvider>,
    ).replaceAll(/<[^>]+>/gu, "");
  expect(render()).toBe("StopCancel");
  width = 640;
  expect(render()).toBe("CancelStop");
});

test("the keyboard sheet hides Close only while this job has Stop and Cancel", () => {
  const jobId = "0b9f6c2e-4d1a-4e8b-9c3f-2a7d5e6f8b10";
  const active = {
    active: true,
    keepWarmSeconds: 0,
    warmUntil: 1_800_000_000_000,
    jobId,
  };
  const render = (session?: ReturnType<typeof handoffSession>) =>
    renderToStaticMarkup(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <KeyboardHandoffHeader session={session} />
      </IntlProvider>,
    );
  const recording = parseKeyboardStatus({ ...active, phase: "recording" });
  expect(render(handoffSession(recording, jobId))).toBe("<header></header>");
  expect(render(handoffSession(recording, "another"))).toContain(
    messages.tabs.close,
  );
  for (const phase of ["starting", "transcribing", "ready"]) {
    const status = parseKeyboardStatus({ ...active, phase });
    expect(render(handoffSession(status, jobId))).toContain(
      messages.tabs.close,
    );
  }
  // No started session on a permission refusal or while waiting for permission.
  expect(render()).toContain(messages.tabs.close);
  expect(render({ type: "failed" })).toContain(messages.tabs.close);
  expect(render({ type: "off" })).toContain(messages.tabs.close);
});
