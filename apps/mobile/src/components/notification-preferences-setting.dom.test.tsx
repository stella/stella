import "@/test-support/settings-expo.test-helper";
import {
  act,
  type PropsWithChildren,
  type Ref,
  useImperativeHandle,
} from "react";

import { plugin } from "bun";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { IntlProvider } from "use-intl";

import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/de.json";
import type {
  NotificationPreferencesStore,
  NotificationPreferencesView,
} from "@/state/notification-preferences";
import { createPhonePushStore } from "@/state/phone-push";

registerDomEnvironment({ url: "http://localhost/" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterAll(unregisterDomEnvironment);
const { createRoot } = await import("react-dom/client");

plugin({
  name: "notification-native-controls",
  setup(build) {
    build.onResolve(
      {
        filter:
          /^@stll\/ui\/(?:button|text|dotted-detail|switch|loader|separator)$/u,
      },
      ({ path }) => ({
        path: fileURLToPath(
          new URL(
            `../../../../packages/ui/src/components/${path.slice(path.lastIndexOf("/") + 1)}.native.tsx`,
            import.meta.url,
          ),
        ),
      }),
    );
  },
});
let scale = 1;
const scrollTo = mock(() => undefined);
beforeEach(() => {
  scrollTo.mockClear();
});
void mock.module("react-native", () => ({
  useWindowDimensions: () => ({ width: 320, height: 680, fontScale: scale }),
  useColorScheme: () => "light",
  Linking: {},
  Platform: { OS: "ios" },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: () => undefined }),
  },
  ActivityIndicator: () => null,
  View: ({
    children,
    className,
  }: PropsWithChildren<{ className?: string }>) => (
    <div className={className}>{children}</div>
  ),
  Text: ({ children }: PropsWithChildren) => <span>{children}</span>,
  Switch: () => <input type="checkbox" />,
  Pressable: ({
    accessibilityRole,
    accessibilityState,
    children,
    onPress,
  }: PropsWithChildren<{
    accessibilityRole?: "tab" | "button";
    accessibilityState?: { selected?: boolean };
    onPress: () => void;
  }>) => (
    <button
      type="button"
      role={accessibilityRole}
      aria-selected={accessibilityState?.selected}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  ScrollView: ({
    children,
    ref,
  }: PropsWithChildren<{ ref: Ref<{ scrollTo: typeof scrollTo }> }>) => {
    useImperativeHandle(ref, () => ({ scrollTo }));
    return <div>{children}</div>;
  },
}));
const { NotificationPreferencesSetting } =
  await import("./notification-preferences-setting");
const view: NotificationPreferencesView = {
  status: "ready",
  notices: [],
  pushDeviceRegistered: false,
  rows: [
    {
      kind: NOTIFICATION_KIND.COMMENT,
      channels: { in_app: true, email: true, push: true },
    },
  ],
  saving: new Set(),
  unconfirmed: new Set(),
};
const store: NotificationPreferencesStore = {
  subscribe: () => () => undefined,
  read: () => view,
  retry: async () => undefined,
  refresh: async () => undefined,
  toggle: async () => undefined,
};

const render = async (fontScale: number) => {
  scale = fontScale;

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <IntlProvider locale="de" timeZone="UTC" messages={messages}>
        <NotificationPreferencesSetting
          phonePush={createPhonePushStore(null)}
          store={store}
        />
      </IntlProvider>,
    ),
  );
  const button = (name: string) => {
    const item = [...host.querySelectorAll("button")].find(
      (el) => el.textContent === name,
    );
    if (!item) {
      throw new Error(name);
    }
    return item;
  };
  return {
    host,
    button,
    close: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
};

const words = messages.notifications.preferences;
test.each([1, 1.5])(
  "changing channel keeps the focused tab at font scale %s",
  async (fontScale) => {
    const screen = await render(fontScale);
    try {
      const tab = screen.button(words.channel.email);
      tab.focus();
      await act(async () => tab.click());
      expect(tab.getAttribute("aria-selected")).toBe("true");
      expect(
        screen.button(words.channel.inApp).getAttribute("aria-selected"),
      ).toBe("false");
      expect(screen.button(words.channel.email)).toBe(tab);
      expect(document.activeElement).toBe(tab);
      expect(scrollTo).toHaveBeenCalledTimes(fontScale === 1 ? 1 : 0);
    } finally {
      await screen.close();
    }
  },
);

test("expanded help stays outside the row holding the title and switch", async () => {
  const screen = await render(1.5);
  try {
    const title = screen.button(words.kinds.comment.title);
    const control = screen.host.querySelector("input");
    const row = title.parentElement;
    expect(row?.contains(control)).toBe(true);
    expect(row?.classList.contains("flex-wrap")).toBe(false);
    await act(async () => title.click());
    expect(screen.host.textContent).toContain(words.kinds.comment.description);
    expect(row?.textContent).toBe(words.kinds.comment.title);
    expect(row?.contains(control)).toBe(true);
  } finally {
    await screen.close();
  }
});
