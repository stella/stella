import type { PropsWithChildren } from "react";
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
  Pressable: Wrapper,
  ActivityIndicator: Wrapper,
  useWindowDimensions: () => ({ width, fontScale: 1 }),
}));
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
