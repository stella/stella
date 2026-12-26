import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const messages = (await import("@/i18n/langs/en.json")).default;
const { useKeyboardShortcutsDialogStore } =
  await import("@/lib/keyboard-shortcuts-dialog-store");
const { GuideSupportFooter } = await import("./guide-help-drawer");

afterEach(() => {
  cleanup();
  useKeyboardShortcutsDialogStore.getState().setOpen(false);
});
afterAll(async () => await unregisterDomEnvironment());

test("the keyboard shortcuts open from the help drawer, which makes room for them", () => {
  let left = 0;
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <GuideSupportFooter
        onLeave={() => {
          left += 1;
        }}
      />
    </IntlProvider>,
  );

  fireEvent.click(
    view.getByRole("button", {
      name: messages.navigation.shortcutsDialog.title,
    }),
  );
  expect(useKeyboardShortcutsDialogStore.getState().isOpen).toBe(true);
  expect(left).toBe(1);
});
