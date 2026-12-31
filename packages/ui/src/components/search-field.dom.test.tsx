import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

// React DOM reads the DOM at import time, so it exists before anything loads.
GlobalRegistrator.register();
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { act, cleanup, fireEvent, render } =
  await import("@testing-library/react");
const { SearchField } = await import("./search-field");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const Search = () => {
  const [value, setValue] = useState("lease");
  return (
    <SearchField
      aria-label="Search"
      clearLabel="Clear search"
      onValueChange={setValue}
      value={value}
    />
  );
};

const field = (view: ReturnType<typeof render>): HTMLInputElement => {
  const input = view.getByRole("searchbox", { name: "Search" });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("The search field is no input");
  }
  return input;
};

test("clearing with the button leaves the focus in the field", () => {
  const view = render(<Search />);
  const input = field(view);
  const clear = view.getByRole("button", { name: "Clear search" });
  act(() => clear.focus());
  fireEvent.click(clear);
  expect(input.value).toBe("");
  expect(view.queryByRole("button", { name: "Clear search" })).toBeNull();
  expect(document.activeElement === input).toBe(true);
});

test("Escape clears the text first and leaves the focus in the field", () => {
  const view = render(<Search />);
  const input = field(view);
  act(() => input.focus());
  // `false`: the press is taken, so nothing around the field closes with it.
  expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
  expect(input.value).toBe("");
  expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(true);
  expect(document.activeElement === input).toBe(true);
});
