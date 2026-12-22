import { expect, test } from "bun:test";

import { singleDeletedRow } from "./single-deletion";

test("only the requested row can provide the deletion audit payload", () => {
  const target = { id: "target", name: "Current name" };
  const other = { id: "other", name: "Unrelated name" };
  expect(singleDeletedRow([target].slice(1), target.id)).toBeNull();
  expect(singleDeletedRow([target], target.id)).toBe(target);
  for (const rows of [
    [other],
    [target, other],
    [other, target],
    [target, target],
  ]) {
    expect(() => singleDeletedRow(rows, target.id)).toThrow(
      "Single-row deletion affected an unexpected set of rows",
    );
  }
});
