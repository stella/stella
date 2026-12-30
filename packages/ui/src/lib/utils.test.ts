import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { type ClassValue, cn, cx as joinClasses } from "./utils";

const tokenArb = fc.stringMatching(/^[a-z][a-z0-9_-]{0,8}$/u);

const classValueArb: fc.Arbitrary<ClassValue> = fc.letrec<{
  value: ClassValue;
}>((tie) => ({
  value: fc.oneof(
    tokenArb,
    fc.constant(""),
    fc.constant(0),
    fc.integer({ min: 1, max: 99 }),
    fc.constant(Number.NaN),
    fc.boolean(),
    fc.constant(null),
    fc.constant(undefined),
    fc.dictionary(
      tokenArb,
      fc.oneof(fc.boolean(), fc.constant(0), fc.constant(1)),
    ),
    fc.array(tie("value"), { maxLength: 4 }),
  ),
})).value;

const referenceFlatten = (input: ClassValue): string[] => {
  if (!input) {
    return [];
  }
  if (typeof input === "string" || typeof input === "number") {
    return [String(input)];
  }
  if (typeof input === "object") {
    if (Array.isArray(input)) {
      return input.flatMap(referenceFlatten);
    }
    const keys: string[] = [];
    for (const key in input) {
      if (input[key]) {
        keys.push(key);
      }
    }
    return keys;
  }
  return [];
};

describe("cx (clsx compatibility)", () => {
  const truthy = (): boolean => true;
  const falsy = (): boolean => false;

  test("strings", () => {
    expect(joinClasses("")).toBe("");
    expect(joinClasses("foo")).toBe("foo");
    expect(joinClasses(truthy() && "foo")).toBe("foo");
    expect(joinClasses(falsy() && "foo")).toBe("");
    expect(joinClasses("foo", "bar", "baz")).toBe("foo bar baz");
  });

  test("numbers and falsy primitives", () => {
    expect(joinClasses(1)).toBe("1");
    expect(joinClasses(12, 34)).toBe("12 34");
    expect(joinClasses(0)).toBe("");
    expect(joinClasses(Number.NaN)).toBe("");
    expect(joinClasses(null, undefined, false, true, "", 0, 1n)).toBe("");
    expect(joinClasses(0, 1, "a")).toBe("1 a");
  });

  test("objects including inherited enumerable keys", () => {
    expect(joinClasses({})).toBe("");
    expect(joinClasses({ foo: true })).toBe("foo");
    expect(joinClasses({ foo: true, bar: false })).toBe("foo");
    expect(joinClasses({ foo: "hiya", bar: 1 })).toBe("foo bar");
    expect(joinClasses({ foo: 1, bar: 0, baz: 1 })).toBe("foo baz");
    expect(joinClasses({ "-foo": 1, "--bar": 1 })).toBe("-foo --bar");

    const proto = { inherited: true, skipped: false };
    const obj: Record<string, unknown> = Object.assign(Object.create(proto), {
      own: true,
    });
    expect(joinClasses(obj)).toBe("own inherited");
  });

  test("arrays and deeply nested mixtures", () => {
    expect(joinClasses([])).toBe("");
    expect(joinClasses(["foo"])).toBe("foo");
    expect(joinClasses(["foo", "bar"])).toBe("foo bar");
    expect(joinClasses(["foo", falsy() && "bar", truthy() && "baz"])).toBe(
      "foo baz",
    );
    expect(joinClasses(["foo", ["bar", ["", [[["baz"]]]]]])).toBe(
      "foo bar baz",
    );
    expect(
      joinClasses(
        "foo",
        [truthy() && "bar", { baz: false, bat: null }, ["hello", ["world"]]],
        "cya",
      ),
    ).toBe("foo bar hello world cya");
  });

  test("cn merges conflicting Tailwind classes", () => {
    expect(cn("px-2 py-1", "px-4")).toBe("py-1 px-4");
    expect(cn("text-sm", { "text-lg": true, hidden: false })).toBe("text-lg");
  });

  test("cn treats @stll/ui named shadows as shadow sizes, not shadow colours", () => {
    expect(cn("shadow-popup", "shadow-none")).toBe("shadow-none");
    expect(cn("shadow-float", "shadow-none")).toBe("shadow-none");
    expect(cn("before:shadow-edge", "before:shadow-none")).toBe(
      "before:shadow-none",
    );
    expect(cn("inset-shadow-edge", "inset-shadow-none")).toBe(
      "inset-shadow-none",
    );
    expect(cn("shadow-popup", "shadow-black/20")).toBe(
      "shadow-popup shadow-black/20",
    );
  });

  test("property: matches reference flatten, is idempotent, and produces clean spacing", async () => {
    await assertProperty(
      "property: matches reference flatten, is idempotent, and produces clean spacing",
      fc.property(fc.array(classValueArb, { maxLength: 6 }), (inputs) => {
        const result = joinClasses(...inputs);
        const expected = inputs.flatMap(referenceFlatten).join(" ");
        expect(result).toBe(expected);
        expect(joinClasses(result)).toBe(result);
        expect(result.startsWith(" ")).toBe(false);
        expect(result.endsWith(" ")).toBe(false);
        expect(result.includes("  ")).toBe(false);
      }),
    );
  });
});
