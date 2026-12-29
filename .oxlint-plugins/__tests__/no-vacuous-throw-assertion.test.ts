import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule";

test("rejects async throw callbacks even with named errors or negation", async () => {
  expect(
    await lintSingleRule(
      "no-vacuous-throw-assertion",
      [
        'expect(async () => parse(bad)).toThrow("invalid identifier");',
        "expect(async function () { parse(bad); }).toThrowError(TypeError);",
        'expect(async () => parse(good)).not.toThrow("invalid identifier");',
        'expect(() => { void load(); }).toThrow("invalid identifier");',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3]);
});

test("rejects unnamed throw assertions through synchronous and promise chains", async () => {
  expect(
    await lintSingleRule(
      "no-vacuous-throw-assertion",
      [
        "expect(() => parse(bad)).toThrow();",
        "expect(() => parse(bad)).toThrowError();",
        "expect(load()).rejects.toThrow();",
        "expect(load()).resolves.toThrowError();",
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4]);
});

test("rejects the base class as the name of a throw", async () => {
  expect(
    await lintSingleRule(
      "no-vacuous-throw-assertion",
      [
        "expect(() => parse(bad)).toThrow(Error);",
        "expect(load()).rejects.toThrowError(Error);",
        "expect(() => parse(good)).not.toThrow(Error);",
      ].join("\n"),
    ),
  ).toEqual([1, 2]);
});

test("rejects a captured rejection that is only shown to exist", async () => {
  expect(
    await lintSingleRule(
      "no-vacuous-throw-assertion",
      [
        "expect(await rejectionOf(load())).toBeInstanceOf(Error);",
        "expect(await rejectionOf(load())).toBeDefined();",
        "expect(await rejectionOf(load())).toBeTruthy();",
        "expect(await rejectionOf(load())).not.toBeNull();",
        "expect(await rejectionOf(load())).not.toBeUndefined();",
        "expect(rejectionOf(load())).resolves.toBeDefined();",
        "const settled: unknown = await rejectionOf(load());",
        "expect(settled).toBeInstanceOf(Error);",
        "const pending = rejectionOf(load());",
        "expect(await pending).toBeDefined();",
        "const twice = await rejectionOf(load());",
        "expect(twice).toBeDefined();",
        "expect(twice).toBeInstanceOf(Error);",
        "expect(await rejectionOf(load())).not.toBeFalsy();",
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 4, 5, 6, 8, 10, 12, 13, 14]);
});

test("allows a rejection with its reason, a narrowing step and other values", async () => {
  expect(
    await lintSingleRule(
      "no-vacuous-throw-assertion",
      [
        'expect(await rejectionOf(load())).toMatchObject({ message: "gone" });',
        "expect(await rejectionOf(load())).toBeInstanceOf(TypeError);",
        "expect(await rejectionOf(load())).toBe(refusal);",
        "expect(await rejectionOf(load())).toBeNull();",
        "const failure = await rejectionOf(load());",
        "expect(failure).toBeInstanceOf(Error);",
        'expect(failure).toHaveProperty("message", "gone");',
        "expect(await load()).toBeDefined();",
        "const report = await load();",
        "expect(report).toBeInstanceOf(Error);",
        "const { code } = await rejectionOf(load());",
        "expect(code).toBeDefined();",
      ].join("\n"),
    ),
  ).toEqual([]);
});

test("allows named errors, negated assertions and unrelated methods", async () => {
  expect(
    await lintSingleRule(
      "no-vacuous-throw-assertion",
      [
        'expect(() => parse(bad)).toThrow("invalid identifier");',
        "expect(() => parse(bad)).toThrow(/invalid/u);",
        "expect(load()).rejects.toThrow(TypeError);",
        "expect(() => parse(good)).not.toThrow();",
        "expect(load()).resolves.not.toThrowError();",
        "policy.toThrow();",
      ].join("\n"),
    ),
  ).toEqual([]);
});
