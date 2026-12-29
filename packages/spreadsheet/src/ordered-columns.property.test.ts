import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { orderedColumns } from "./ordered-columns.ts";

test("replays the first occurrence of each visible column and appends new columns in schema order", async () => {
  await assertProperty(
    "replays the first occurrence of each visible column and appends new columns in schema order",
    fc.property(
      fc.uniqueArray(fc.integer({ min: 0, max: 32 })),
      fc.array(fc.integer({ min: 0, max: 40 })),
      (ids, order) => {
        const columns = Object.freeze(ids.map((id) => Object.freeze({ id })));
        const orderIds = Object.freeze(order);
        const result = orderedColumns({ columns, orderIds });
        const expected = [...new Set([...orderIds, ...ids])].filter((id) =>
          ids.includes(id),
        );
        expect(result.map((column) => column.id)).toEqual(expected);
        for (const column of result) {
          expect(columns.includes(column)).toBe(true);
        }
        expect(orderedColumns({ columns: result, orderIds })).toEqual(result);
      },
    ),
  );
});

test("an empty or older order preserves the current column type", () => {
  const columns = [{ id: "title", label: "Title" }] as const;
  const orderIds = ["removed", "title"];
  expect(orderedColumns({ columns, orderIds: [] }).at(0)?.label).toBe("Title");
  expect(orderedColumns({ columns, orderIds }).at(0)?.label).toBe("Title");
});
