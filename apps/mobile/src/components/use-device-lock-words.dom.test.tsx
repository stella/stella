import { act } from "react";

import { panic } from "better-result";
import { afterAll, expect, mock, test } from "bun:test";
import { IntlProvider } from "use-intl";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/cs.json";

registerDomEnvironment({ url: "http://localhost/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterAll(unregisterDomEnvironment);
const { createRoot } = await import("react-dom/client");
let resume: (state: string) => void = () => undefined;
let available = true;
const bridge: { canAuthenticate: () => boolean; lockMethod?: () => string } = {
  canAuthenticate: () => available,
};
void mock.module("expo", () => ({ requireOptionalNativeModule: () => bridge }));
void mock.module("react-native", () => ({
  AppState: {
    addEventListener: (_event: string, callback: typeof resume) => {
      resume = callback;
      return {
        remove: () => {
          resume = () => undefined;
        },
      };
    },
  },
}));
const { useDeviceLockWords } = await import("./use-device-lock-words");

test("the lock and prompt follow the phone when the app returns", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  let prompt = "";
  const Probe = () => {
    const lock = useDeviceLockWords();
    return (
      <button
        type="button"
        onClick={() => {
          prompt = lock.reason();
        }}
      >
        {lock.title}|{lock.hint}
      </button>
    );
  };
  try {
    await act(async () =>
      root.render(
        <IntlProvider locale="cs" messages={messages} timeZone="UTC">
          <Probe />
        </IntlProvider>,
      ),
    );
    const press = () => host.querySelector("button")?.click();
    press();
    expect(host.textContent).toBe(
      `${messages.devicePrivacy.appLock}|${messages.devicePrivacy.lockedHint}`,
    );
    expect(prompt).toBe(messages.devicePrivacy.unlockReason);
    const foreground = async () => act(async () => resume("active"));
    for (const [key, label, name] of [
      ["face", "Face ID", "pomocí Face ID"],
      ["touch", "Touch ID", "pomocí Touch ID"],
      ["passcode", "kód", "kódem"],
      ["fingerprint", "otisk prstu", "otiskem prstu"],
      ["screen", "zámek obrazovky", "zámkem obrazovky"],
    ] as const) {
      bridge.lockMethod = () => key;
      // A prompt started in the same foreground event must already use the new method.
      press();
      expect(prompt).toBe(`Ověřte se ${name}.`);
      await foreground();
      expect(host.textContent).toBe(`Vyžadovat ${label}|${prompt}`);
    }
    for (const lockMethod of [
      () => panic("lock method unavailable"),
      () => "unknown",
      () => "future",
    ]) {
      bridge.lockMethod = () => "face";
      await foreground();
      bridge.lockMethod = lockMethod;
      press();
      expect(prompt).toBe(messages.devicePrivacy.unlockReason);
      await foreground();
      expect(host.textContent).toBe(
        `${messages.devicePrivacy.appLock}|${messages.devicePrivacy.lockedHint}`,
      );
    }
    available = false;
    await foreground();
    expect(host.textContent).toBe(`|${messages.devicePrivacy.lockedHint}`);
  } finally {
    await act(async () => root.unmount());
  }
});
