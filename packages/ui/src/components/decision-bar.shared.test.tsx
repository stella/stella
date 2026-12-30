import { expect, test } from "bun:test";

import { decisionActions } from "./decision-bar.shared";

test("the way back can stand alone, but an empty decision has no valid props", () => {
  const cancel = <button type="button">Cancel</button>;
  const primary = <button type="button">Save</button>;
  // @ts-expect-error Neither a main action nor a way back.
  expect(decisionActions({}, false)).toEqual([]);
  // @ts-expect-error Neither conditional slot guarantees a control.
  expect(decisionActions({ main: false, cancel: null }, true)).toEqual([]);
  for (const stacked of [false, true]) {
    expect(decisionActions({ cancel }, stacked)).toEqual([
      { id: "cancel", control: cancel },
    ]);
    expect(decisionActions({ main: primary }, stacked)).toEqual([
      { id: "main", control: primary },
    ]);
  }
});
