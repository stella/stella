import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

// React DOM decides at import time whether it can render portals (the sheet
// and the toast viewport are), so the DOM exists before anything loads it.
GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
globalThis.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
const { act, cleanup, render } = await import("@testing-library/react");
const {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxInput,
  ComboboxValue,
} = await import("./combobox");
const { AlertDialog, AlertDialogPopup, AlertDialogTitle } =
  await import("./alert-dialog");
const { CommandDialog, CommandDialogPopup } = await import("./command");
const { Dialog, DialogPopup, DialogTitle } = await import("./dialog");
const { Pagination, PaginationNext, PaginationPrevious } =
  await import("./pagination");
const { Sheet, SheetPopup, SheetTitle } = await import("./sheet");
const { ToastProvider, stellaToast } = await import("./toast");

afterAll(async () => {
  if (previousActEnvironment === undefined) {
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  } else {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  }
  await unregisterDomEnvironment();
});

const watchReports = () =>
  spyOn(globalThis, "reportError").mockImplementation(() => undefined);

afterEach(() => {
  cleanup();
  mock.restore();
});

const ITEMS = ["Prague", "Vienna"];

test("combobox trigger and clear buttons carry the consumer's names", () => {
  const view = render(
    <Combobox defaultValue="Prague" items={ITEMS}>
      <ComboboxInput
        aria-label="Město"
        clearLabel="Zrušit výběr"
        showClear
        triggerLabel="Zobrazit možnosti"
      />
    </Combobox>,
  );

  expect(
    view.getByRole("button", { name: "Zobrazit možnosti" }).dataset["slot"],
  ).toBe("combobox-trigger");
  expect(
    view.getByRole("button", { name: "Zrušit výběr" }).dataset["slot"],
  ).toBe("combobox-clear");
});

test("a combobox chip's remove button carries the consumer's name", () => {
  const view = render(
    <Combobox defaultValue={["Prague"]} items={ITEMS} multiple>
      <ComboboxChips>
        <ComboboxValue>
          {(values: string[]) =>
            values.map((value) => (
              <ComboboxChip key={value} removeLabel={`Odebrat ${value}`}>
                {value}
              </ComboboxChip>
            ))
          }
        </ComboboxValue>
        <ComboboxChipsInput aria-label="Města" />
      </ComboboxChips>
    </Combobox>,
  );

  expect(
    view.getByRole("button", { name: "Odebrat Prague" }).dataset["slot"],
  ).toBe("combobox-chip-remove");
});

test("pagination names its landmark and step links from props", () => {
  const view = render(
    <Pagination aria-label="Stránky výsledků">
      <PaginationPrevious href="#1" label="Předchozí" />
      <PaginationNext href="#3" label="Další" />
    </Pagination>,
  );

  expect(
    view.getByRole("navigation", { name: "Stránky výsledků" }),
  ).toBeDefined();
  expect(view.getByRole("link", { name: "Předchozí" })).toBeDefined();
  expect(view.getByRole("link", { name: "Další" })).toBeDefined();
});

test("the sheet's close button carries the consumer's name", () => {
  const view = render(
    <Sheet open>
      <SheetPopup closeLabel="Zavřít">
        <SheetTitle>Podrobnosti</SheetTitle>
      </SheetPopup>
    </Sheet>,
  );

  expect(view.getByRole("button", { name: "Zavřít" })).toBeDefined();
});

const NAMED_POPUPS = [
  {
    popup: "dialog",
    open: (title: ReactNode) => (
      <Dialog open>
        <DialogPopup>{title}</DialogPopup>
      </Dialog>
    ),
    role: "dialog",
    title: <DialogTitle>Podrobnosti</DialogTitle>,
  },
  {
    popup: "command dialog",
    open: (title: ReactNode) => (
      <CommandDialog open>
        <CommandDialogPopup>{title}</CommandDialogPopup>
      </CommandDialog>
    ),
    role: "dialog",
    title: <DialogTitle>Podrobnosti</DialogTitle>,
  },
  {
    popup: "alert dialog",
    open: (title: ReactNode) => (
      <AlertDialog open>
        <AlertDialogPopup>{title}</AlertDialogPopup>
      </AlertDialog>
    ),
    role: "alertdialog",
    title: <AlertDialogTitle>Podrobnosti</AlertDialogTitle>,
  },
  {
    popup: "sheet",
    open: (title: ReactNode) => (
      <Sheet open>
        <SheetPopup closeLabel="Zavřít">{title}</SheetPopup>
      </Sheet>
    ),
    role: "dialog",
    title: <SheetTitle>Podrobnosti</SheetTitle>,
  },
];

test.each(NAMED_POPUPS)(
  "a $popup is named by its title and not by a plain heading",
  ({ open, role, title }) => {
    const reported = watchReports();
    const view = render(open(title));
    expect(view.getByRole(role, { name: "Podrobnosti" })).toBeDefined();
    expect(reported).not.toHaveBeenCalled();
    view.unmount();

    render(open(<h2>Podrobnosti</h2>));
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported.mock.calls.at(0)?.at(0)).toMatchObject({
      _tag: "UnnamedDialogError",
    });
  },
);

test("an aria-label names a dialog without a title", () => {
  const reported = watchReports();
  const view = render(
    <Dialog open>
      <DialogPopup aria-label="Hledat" />
    </Dialog>,
  );
  expect(view.getByRole("dialog", { name: "Hledat" })).toBeDefined();
  expect(reported).not.toHaveBeenCalled();
});

test("every toast's close button carries the provider's name", async () => {
  const view = render(
    <ToastProvider closeLabel="Zavřít oznámení">{null}</ToastProvider>,
  );
  await act(async () => {
    stellaToast.info("Uloženo");
    for (let tick = 0; tick < 4; tick += 1) {
      await Promise.resolve();
    }
  });

  // The toast primitive marks its close button aria-hidden, which leaves it
  // without a computed accessible name, so the label is read directly.
  const close = view.baseElement.querySelector('[data-slot="toast-close"]');
  expect(close?.getAttribute("aria-label")).toBe("Zavřít oznámení");
  await act(async () => {
    stellaToast.dismiss();
  });
});
