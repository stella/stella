import { expect, mock, test } from "bun:test";

import { unreadBadge } from "@/state/unread-badge";

const Nothing = () => null;
void mock.module("react-native", () => ({
  NativeModules: {},
  Platform: {
    OS: "ios",
    select: (values: Record<string, unknown>) => values["ios"],
  },
  StyleSheet: { create: (styles: unknown) => styles },
  View: Nothing,
}));
void mock.module("expo", () => ({
  requireNativeModule: () => ({}),
  requireNativeView: () => Nothing,
  requireOptionalNativeModule: () => null,
}));
void mock.module("expo-modules-core", () => ({
  requireNativeModule: () => ({}),
  requireNativeViewManager: () => Nothing,
  requireOptionalNativeModule: () => null,
}));
void mock.module("expo-linking", () => ({}));
void mock.module("react-native-screens", () => ({}));
void mock.module("react-native-safe-area-context", () => ({}));

// The router's own reading of a tab, which decides what the bar is told.
const { NativeTabTrigger, convertTabPropsToOptions } =
  await import("expo-router/build/native-tabs/NativeTabTrigger.js");

test.each([
  { count: 0, shown: undefined },
  { count: 1, shown: "1" },
  { count: 99, shown: "99" },
  { count: 100, shown: "99+" },
])("the bar shows $shown for $count unread", ({ count, shown }) => {
  const options = convertTabPropsToOptions({
    children: <NativeTabTrigger.Badge {...unreadBadge(count)} />,
  });
  expect(options.badgeValue).toBe(shown);
});
