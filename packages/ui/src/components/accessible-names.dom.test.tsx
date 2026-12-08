import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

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

afterEach(() => {
  cleanup();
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
