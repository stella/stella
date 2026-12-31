import type { PropsWithChildren } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { plugin } from "bun";
import { expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { IntlProvider } from "use-intl";

import messages from "@/i18n/langs/en.json";

plugin({
  name: "dictation-button",
  setup: (build) => {
    build.onResolve({ filter: /^@stll\/ui\/button$/u }, () => ({
      path: fileURLToPath(
        new URL(
          "../../../../packages/ui/src/components/button.native.tsx",
          import.meta.url,
        ),
      ),
    }));
  },
});
void mock.module("react-native", () => ({
  Pressable: ({
    children,
    accessibilityLabel,
  }: PropsWithChildren<{ accessibilityLabel: string }>) => (
    <button aria-label={accessibilityLabel} type="button">
      {children}
    </button>
  ),
  Text: () => null,
  ActivityIndicator: () => null,
  useColorScheme: () => "light",
}));
void mock.module("expo-router", () => ({ DarkTheme: {}, DefaultTheme: {} }));
void mock.module("lucide-react-native", () => ({
  createLucideIcon: () => () => null,
  XIcon: () => "cross",
  Trash2Icon: () => "trash",
}));
const { CancelDictation } = await import("./cancel-dictation");

test("Quick dictation reserves the cross for closing the sheet", () => {
  const render = (standalone: boolean) =>
    renderToStaticMarkup(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <CancelDictation
          disabled={false}
          standalone={standalone}
          onCancel={mock(() => undefined)}
        />
      </IntlProvider>,
    );
  expect(render(true)).toContain(
    'aria-label="Discard dictation" type="button">trash',
  );
  expect(render(false)).toContain(
    'aria-label="Cancel dictation" type="button">cross',
  );
});
