import { createRef, useState } from "react";
import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { containedHandler } from "../hooks/use-contained-handler";

GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { EntityActions } = await import("./entity-actions");
const { Menu, MenuAnchor, MenuItem, MenuPopup } = await import("./menu");

// A menu stays until its closing motion ends; a test ends it by hand.
let motion = Promise.withResolvers<null>();
const originalGetAnimations = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "getAnimations",
);
beforeEach(() => {
  motion = Promise.withResolvers<null>();
  Object.defineProperty(Element.prototype, "getAnimations", {
    configurable: true,
    value: () => [{ finished: motion.promise, pending: false }],
  });
});
afterEach(() => {
  cleanup();
  if (originalGetAnimations === undefined) {
    Reflect.deleteProperty(Element.prototype, "getAnimations");
    return;
  }
  Object.defineProperty(
    Element.prototype,
    "getAnimations",
    originalGetAnimations,
  );
});
afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  await unregisterDomEnvironment();
});

type FinalFocus = ComponentProps<typeof MenuPopup>["finalFocus"];

const composer = createRef<HTMLTextAreaElement>();
const opener = createRef<HTMLButtonElement>();

const Page = ({ finalFocus }: { finalFocus: FinalFocus }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        onClick={containedHandler(opener, () => setOpen(true))}
        ref={opener}
        type="button"
      >
        Open
      </button>
      <textarea aria-label="Composer" dir="ltr" ref={composer} />
      <Menu onOpenChange={setOpen} open={open}>
        <MenuAnchor />
        <MenuPopup finalFocus={finalFocus}>
          <MenuItem>New chat</MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
};

const focusedLabel = () => {
  const active = document.activeElement;
  return active?.getAttribute("aria-label") ?? active?.textContent;
};

/** Picks the only item; `during` runs while the menu is still closing. */
const pick = async (during: () => void) => {
  const item = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('[role="menuitem"]');
    if (found === null) {
      throw new TypeError("The menu shows no item");
    }
    return found;
  });
  await act(async () => {
    fireEvent.click(item);
  });
  expect(item.isConnected).toBe(true);
  act(during);
  await act(async () => {
    motion.resolve(null);
  });
  await waitFor(() => expect(item.isConnected).toBe(false));
};

const focusComposer = () => composer.current?.focus();

const NAMED: readonly { form: string; finalFocus: FinalFocus }[] = [
  { form: "a callback", finalFocus: () => opener.current },
  { form: "a ref", finalFocus: opener },
];

describe("a menu that returns the focus to a named element", () => {
  for (const { finalFocus, form } of NAMED) {
    test(`leaves a field that took the caret meanwhile, named by ${form}`, async () => {
      const page = render(<Page finalFocus={finalFocus} />);
      fireEvent.click(page.getByText("Open"));
      await pick(focusComposer);
      expect(focusedLabel()).toBe("Composer");
    });

    test(`returns the focus when no field took it, named by ${form}`, async () => {
      const page = render(<Page finalFocus={finalFocus} />);
      fireEvent.click(page.getByText("Open"));
      await pick(() => undefined);
      expect(focusedLabel()).toBe("Open");
    });
  }

  const CLOSINGS = [
    {
      closing: "a field took the caret",
      during: focusComposer,
      to: "Composer",
    },
    { closing: "no field took it", during: () => undefined, to: "Open" },
  ] as const;
  for (const { closing, during, to } of CLOSINGS) {
    test(`runs the caller's function once when ${closing}`, async () => {
      // One that moves the focus itself, as an editor's own focus action does.
      const finalFocus = mock(() => {
        opener.current?.focus();
        return opener.current;
      });
      const page = render(<Page finalFocus={finalFocus} />);
      fireEvent.click(page.getByText("Open"));
      await pick(during);
      expect(finalFocus).toHaveBeenCalledTimes(1);
      expect(focusedLabel()).toBe(to);
    });
  }

  test("leaves a field that took the caret from an object's context menu", async () => {
    const page = render(
      <>
        <textarea aria-label="Composer" dir="ltr" ref={composer} />
        <EntityActions actions={[{ label: "New chat" }]} label="Actions">
          <button type="button">Row</button>
        </EntityActions>
      </>,
    );
    const row = page.getByText("Row");
    row.focus();
    fireEvent.contextMenu(row, { clientX: 10, clientY: 10 });
    await pick(focusComposer);
    expect(focusedLabel()).toBe("Composer");
  });
});
