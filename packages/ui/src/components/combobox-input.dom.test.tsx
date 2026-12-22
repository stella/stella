import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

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
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { Combobox, ComboboxInput } = await import("./combobox");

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

const renderInput = (
  defaultValue: string | null,
  defaultInputValue?: string,
) => {
  const view = render(
    <Combobox
      defaultInputValue={defaultInputValue}
      defaultValue={defaultValue}
      items={ITEMS}
    >
      <ComboboxInput aria-label="City" triggerLabel="Show options" />
    </Combobox>,
  );
  const input = view.getByRole("combobox", { name: "City" });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected an input");
  }
  return input;
};

const selected = (input: HTMLInputElement) =>
  input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0);

/** A press as a browser makes it: focus first, then the caret, then a click. */
const press = (input: HTMLInputElement, caret: readonly [number, number]) => {
  fireEvent.pointerDown(input);
  act(() => input.focus());
  input.setSelectionRange(...caret);
  fireEvent.click(input);
};

describe("a single-select field showing its choice", () => {
  test("selects it on keyboard focus", () => {
    const input = renderInput("Prague");
    act(() => input.focus());
    expect(selected(input)).toBe("Prague");
  });

  test("selects it on the click that focuses the field", () => {
    const input = renderInput("Prague");
    press(input, [6, 6]);
    expect(selected(input)).toBe("Prague");
  });

  test("keeps a caret placed by a later click and a dragged selection", () => {
    const input = renderInput("Prague");
    press(input, [1, 3]);
    expect(selected(input)).toBe("ra");
    press(input, [2, 2]);
    expect(selected(input)).toBe("");
  });
});

test("text that is no choice yet is left as typed", () => {
  const input = renderInput(null, "Pra");
  press(input, [3, 3]);
  expect(selected(input)).toBe("");
});
