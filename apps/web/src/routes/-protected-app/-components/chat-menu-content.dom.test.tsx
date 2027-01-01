import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register();

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { Suspense, useState } = await import("react");
const { Menu, MenuItem, MenuPopup, MenuTrigger } =
  await import("@stll/ui/menu");
const { framePart } = await import("@/components/frame-part");
const { chatMenuFailure, ChatMenuPending } =
  await import("./chat-menu-content");
const en = (await import("@/i18n/langs/en.json")).default;
const ar = (await import("@/i18n/langs/ar.json")).default;

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("dir");
});

afterAll(async () => {
  await unregisterDomEnvironment();
});

for (const { locale, label, direction } of [
  { locale: "en", label: en.chat.newChat, direction: "ltr" },
  { locale: "ar", label: ar.chat.newChat, direction: "rtl" },
]) {
  test(`cold chat menu loading preserves the surrounding shell in ${locale}`, async () => {
    document.documentElement.dir = direction;
    let clicks = 0;
    const LoadedItem = () => (
      <MenuItem
        onClick={() => {
          clicks += 1;
        }}
      >
        {label}
      </MenuItem>
    );
    const chunk = Promise.withResolvers<{ default: typeof LoadedItem }>();
    let chunkRequested = false;
    const ColdItem = framePart(
      async () => {
        chunkRequested = true;
        return chunk.promise;
      },
      chatMenuFailure,
      () => <ChatMenuPending label={label} />,
    );
    const Shell = () => {
      const [open, setOpen] = useState(false);
      return (
        <Suspense fallback={<p data-testid="ancestor-loading" />}>
          <header data-testid="shell">
            <Menu open={open} onOpenChange={setOpen}>
              <MenuTrigger
                onContextMenu={(event) => {
                  event.preventDefault();
                  setOpen(true);
                }}
              >
                {label}
              </MenuTrigger>
              <MenuPopup>
                <ColdItem />
              </MenuPopup>
            </Menu>
          </header>
          <main data-testid="page-content">{label}</main>
        </Suspense>
      );
    };

    const view = render(<Shell />);
    expect(chunkRequested).toBe(false);
    fireEvent.contextMenu(view.getByRole("button", { name: label }));
    const fallback = await waitFor(() =>
      view.getByRole("menuitem", { name: label }),
    );
    expect(chunkRequested).toBe(true);
    expect(fallback.getAttribute("aria-disabled")).toBe("true");
    expect(view.queryByTestId("ancestor-loading")).toBeNull();
    expect(view.getByTestId("shell").style.display).not.toBe("none");
    expect(view.getByTestId("page-content").style.display).not.toBe("none");
    fireEvent.click(fallback);
    expect(clicks).toBe(0);

    await act(async () => {
      chunk.resolve({ default: LoadedItem });
      await chunk.promise;
    });
    const loadedItem = await waitFor(() => {
      const item = view.getByRole("menuitem", { name: label });
      expect(isDisabledControl(item)).toBe(false);
      return item;
    });
    expect(view.queryByTestId("ancestor-loading")).toBeNull();
    fireEvent.click(loadedItem);
    expect(clicks).toBe(1);
  });
}

test("the new chat menu can retry with the keyboard and Escape returns to its opener", async () => {
  const { IntlProvider } = await import("use-intl");
  let attempts = 0;
  const Item = framePart(async () => {
    attempts += 1;
    throw new TypeError("Failed to fetch dynamically imported module");
  }, chatMenuFailure);
  const view = render(
    <IntlProvider locale="en" messages={en}>
      <Menu>
        <MenuTrigger>{en.chat.newChat}</MenuTrigger>
        <MenuPopup>
          <Item />
        </MenuPopup>
      </Menu>
    </IntlProvider>,
    { onCaughtError: () => undefined },
  );
  const opener = view.getByRole("button");
  opener.focus();
  fireEvent.keyDown(opener, { key: "ArrowDown" });
  const retry = await view.findByRole("menuitem", { name: en.common.retry });
  const menu = view.getByRole("menu");
  fireEvent.keyDown(menu, { key: "ArrowDown" });
  await waitFor(() => expect(document.activeElement === retry).toBe(true));
  fireEvent.keyDown(retry, { key: "Enter" });
  await view.findByRole("menuitem", { name: en.common.reload });
  expect(attempts).toBe(2);
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() => expect(view.queryByRole("menu") === null).toBe(true));
  await waitFor(() => expect(document.activeElement === opener).toBe(true));
});
