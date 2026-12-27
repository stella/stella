import { describe, expect, test } from "bun:test";

import { itemsAt, propertyAt } from "./declared-property";

const root = {
  type: "object",
  properties: {
    rows: { type: "array", items: { $ref: "#/$defs/row" } },
    values: { type: "object", additionalProperties: { type: "string" } },
    target: {
      anyOf: [
        { type: "object", properties: { matter: { type: "string" } } },
        { allOf: [{ type: "object", properties: { file: {} } }] },
      ],
    },
  },
  $defs: { row: { type: "object", properties: { label: {} } } },
};
const top = [{ root, schema: root }];

describe("a property of an object read against a schema", () => {
  test("is declared where the schema names it", () => {
    expect(propertyAt(top, "rows").declared).toBe(true);
    expect(propertyAt(top, "label").declared).toBe(false);
    const row = itemsAt(propertyAt(top, "rows").places);
    expect(propertyAt(row, "label").declared).toBe(true);
    expect(propertyAt(row, "rows").declared).toBe(false);
  });

  test("is declared by any branch", () => {
    const target = propertyAt(top, "target").places;
    expect(propertyAt(target, "matter").declared).toBe(true);
    expect(propertyAt(target, "file").declared).toBe(true);
    expect(propertyAt(target, "other").declared).toBe(false);
  });

  test("is data where the schema only admits it", () => {
    const { places } = propertyAt(top, "values");
    const value = propertyAt(places, "anything");
    expect(value.declared).toBe(false);
    expect(value.places).toEqual([{ root, schema: { type: "string" } }]);
    expect(propertyAt([], "anything")).toEqual({ declared: false, places: [] });
    expect(propertyAt(top, "toString").declared).toBe(false);
  });
});
