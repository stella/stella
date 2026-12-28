import { describe, expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const lint = async (source: string) =>
  await lintSingleRule("control-state-owner", source, {
    sourcePath: "source.dom.test.tsx",
  });

describe("control-state-owner", () => {
  test.each([
    'expect(control.hasAttribute("disabled")).toBe(false);',
    'expect(control.getAttribute("disabled")).toBeNull();',
    'expect(control.getAttribute("aria-disabled")).toBeNull();',
    'expect(control.getAttribute("aria-disabled")).toBe(null);',
    'expect(control.getAttribute("aria-disabled")).not.toBe("true");',
    'expect(control?.getAttribute("aria-disabled")).not.toBe("true");',
    'const isOn = control.getAttribute("aria-disabled") !== "true";',
    'const isOn = control.getAttribute("aria-disabled") === null;',
    'const isOn = !control.getAttribute("aria-disabled");',
    'expect(control.getAttribute("aria-disabled")).toBeFalsy();',
    'expect(control.getAttribute("aria-disabled")).not.toBeTruthy();',
    'expect(control.hasAttribute("aria-disabled")).toBe(false);',
    'expect(control.hasAttribute("aria-disabled")).toBeFalsy();',
    'const isOn = !control.hasAttribute("aria-disabled");',
    'const isOn = control.hasAttribute("aria-disabled") === false;',
    "expect(control.disabled).toBe(false);",
    "expect(control?.disabled).toBe(false);",
    "await pressWhenEnabled(() => control);",
  ])("reports %s", async (source) => {
    expect(await lint(source)).toEqual([1]);
  });

  test.each([
    "expect(isDisabledControl(control)).toBe(false);",
    'expect(control.getAttribute("aria-disabled")).toBe("true");',
    'expect(control.getAttribute("aria-disabled")).not.toBeNull();',
    'const isOff = control.getAttribute("aria-disabled") === "true";',
    'expect(control.matches(":disabled")).toBe(false);',
    'expect(control.hasAttribute("data-disabled")).toBe(false);',
    'expect(control.closest("fieldset")?.disabled).toBe(false);',
    'await pressWhenEnabled(() => screen.getByRole("button"));',
    "await pressWhenEnabled(() => send());",
    "await pressWhenEnabled(send);",
  ])("accepts %s", async (source) => {
    expect(await lint(source)).toEqual([]);
  });

  test("leaves a field called disabled alone outside DOM tests", async () => {
    expect(
      await lintSingleRule(
        "control-state-owner",
        "expect(options.disabled).toBe(true);",
        { sourcePath: "source.test.ts" },
      ),
    ).toEqual([]);
  });
});
