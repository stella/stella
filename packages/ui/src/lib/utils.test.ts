import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { assertProperty } from "@stll/property-testing";

import { withNativeTextForeground } from "../components/text-native-classes";
import { type ClassValue, cn, cx as joinClasses } from "./utils";

const readThemeTokens = (
  prefix: "text" | "shadow" | "inset-shadow",
): string[] => {
  const stylesDir = path.resolve(import.meta.dirname, "../styles");
  const names = new Set<string>();
  const tokenPattern = new RegExp(`--${prefix}-([a-z0-9-]+)\\s*:`, "gu");
  for (const entry of readdirSync(stylesDir)) {
    if (!entry.endsWith(".css")) {
      continue;
    }
    const css = readFileSync(path.join(stylesDir, entry), "utf-8");
    for (const block of css.matchAll(
      /@theme(?:\s+(?:inline|static))?\s*\{([^}]*)\}/gu,
    )) {
      const body = block[1] ?? "";
      for (const match of body.matchAll(tokenPattern)) {
        const name = match[1];
        if (name !== undefined && !name.includes("--")) {
          names.add(name);
        }
      }
    }
  }
  return [...names].toSorted();
};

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

  test("cn treats every @stll/ui @theme text, shadow, and inset-shadow token as a size, not a colour", () => {
    const textTokens = readThemeTokens("text");
    const shadowTokens = readThemeTokens("shadow");
    const insetShadowTokens = readThemeTokens("inset-shadow");

    expect(textTokens.length).toBeGreaterThan(0);
    expect(shadowTokens.length).toBeGreaterThan(0);
    expect(insetShadowTokens.length).toBeGreaterThan(0);

    for (const name of textTokens) {
      const utility = `text-${name}`;
      const lengthVar = `text-[length:var(--text-${name})]`;
      for (const sizeClass of [utility, lengthVar]) {
        expect(cn("text-muted-foreground", sizeClass)).toBe(
          `text-muted-foreground ${sizeClass}`,
        );
        expect(cn(sizeClass, "text-muted-foreground")).toBe(
          `${sizeClass} text-muted-foreground`,
        );
        expect(cn("text-sm", sizeClass)).toBe(sizeClass);
        expect(cn(sizeClass, "text-sm")).toBe("text-sm");
      }
    }

    for (const name of shadowTokens) {
      const utility = `shadow-${name}`;
      expect(cn(utility, "shadow-none")).toBe("shadow-none");
      expect(cn(`before:${utility}`, "before:shadow-none")).toBe(
        "before:shadow-none",
      );
      expect(cn(utility, "shadow-black/20")).toBe(`${utility} shadow-black/20`);
    }

    for (const name of insetShadowTokens) {
      const utility = `inset-shadow-${name}`;
      expect(cn(utility, "inset-shadow-none")).toBe("inset-shadow-none");
      expect(cn(utility, "inset-shadow-black/20")).toBe(
        `${utility} inset-shadow-black/20`,
      );
    }

    for (const name of textTokens) {
      expect(withNativeTextForeground(`text-${name}`)).toBe(
        `text-foreground text-${name}`,
      );
      expect(
        withNativeTextForeground(`text-${name} text-muted-foreground`),
      ).toBe(`text-${name} text-muted-foreground`);
    }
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
