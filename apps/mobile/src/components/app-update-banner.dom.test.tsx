import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import * as v from "valibot";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { KeptDictations } from "@/state/kept-dictations";
import { device } from "@/test-support/device-modules";

registerDomEnvironment({ url: "http://localhost:3000/" });

let restarts = 0;
void mock.module("expo-updates", () => ({
  reloadAsync: async () => {
    restarts += 1;
    await Promise.resolve();
  },
  useUpdates: () => ({ isUpdatePending: true }),
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { IntlProvider } = await import("use-intl");
const { SessionProvider } = await import("@/connection/session-provider");
const { AppUpdateBanner } = await import("@/components/app-update-banner");
const { KeptDictationsProvider, useKeptDictations } =
  await import("@/components/kept-dictations");
const { default: messages } = await import("@/i18n/langs/en.json");
const { signInForTest } = await import("@/test-support/sign-in");

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const realFetch = globalThis.fetch;
beforeEach(async () => {
  restarts = 0;
  device.asked.length = 0;
  await signInForTest();
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  await unregisterDomEnvironment();
});

/** The web controls drawn here know no native handlers; React holds them. */
const handlersOf = (element: Element | null): unknown =>
  Object.entries(element ?? {}).find(([key]) =>
    key.startsWith("__reactProps$"),
  )?.[1];

const Holder = ({ hold }: { hold: (kept: KeptDictations | null) => void }) => {
  hold(useKeptDictations());
  return null;
};

const show = async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const stores: (KeptDictations | null)[] = [];
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <SessionProvider>
          <KeptDictationsProvider>
            <Holder
              hold={(kept) => {
                stores.push(kept);
              }}
            />
            <AppUpdateBanner />
          </KeptDictationsProvider>
        </SessionProvider>
      </IntlProvider>,
    );
  });
  return {
    hold: () => stores.at(-1)?.hold(),
    restart: async () => {
      await act(async () => {
        v.parse(
          v.object({ onPress: v.function() }),
          handlersOf(container.querySelector("button")),
        ).onPress();
      });
    },
    close: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
};

test("a restart that loses a dictation asks first", async () => {
  const screen = await show();
  expect(screen.hold()).toBeDefined();
  await screen.restart();
  expect(device.asked).toEqual([messages.updates.restartDictationMessage]);
  // The test's phone says yes to a question that deletes something.
  expect(restarts).toBe(1);
  await screen.close();
});

test("with no dictation in hand it restarts without asking", async () => {
  const screen = await show();
  screen.hold()?.();
  await screen.restart();
  expect(device.asked).toEqual([]);
  expect(restarts).toBe(1);
  await screen.close();
});
