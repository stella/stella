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
    const row = itemsAt(propertyAt(top, "rows").places, 0);
    expect(propertyAt(row, "label").declared).toBe(true);
    expect(propertyAt(row, "rows").declared).toBe(false);
  });

  test("is declared by any branch", () => {
    const target = propertyAt(top, "target").places;
    expect(propertyAt(target, "matter").declared).toBe(true);
    expect(propertyAt(target, "file").declared).toBe(true);
    expect(propertyAt(target, "other").declared).toBe(false);
  });

  test("is declared beside the branches of an intersection", () => {
    const schema = {
      type: "object",
      properties: { matter: {} },
      allOf: [{ type: "object", properties: { file: {} } }],
    };
    const both = [{ root: schema, schema }];
    expect(propertyAt(both, "matter").declared).toBe(true);
    expect(propertyAt(both, "file").declared).toBe(true);
  });

  test("is declared in the place of a tuple it stands at", () => {
    const named = (name: string) => ({
      type: "object",
      properties: { [name]: {} },
    });
    const schema = {
      type: "array",
      prefixItems: [named("matter"), named("file")],
      items: named("label"),
    };
    const declaredAt = (index: number) =>
      ["matter", "file", "label"].filter(
        (key) =>
          propertyAt(itemsAt([{ root: schema, schema }], index), key).declared,
      );
    expect([0, 1, 2].map(declaredAt)).toEqual([
      ["matter"],
      ["file"],
      ["label"],
    ]);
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
