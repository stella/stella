import { describe, expect, test } from "bun:test";

import { nativeButtonClassNames } from "./button.native-classes";
import { BUTTON_PLAIN_VARIANT, type ButtonVariant } from "./button.shared";

const look = (variant: ButtonVariant, selected: boolean) =>
  nativeButtonClassNames({ inactive: false, selected, variant });

describe("native Button className", () => {
  test.each([
    ["plain", undefined, "border-0", "border-2"],
    ["plain", undefined, "active:opacity-70", "active:opacity-80"],
    ["secondary", "icon-xl", "size-9", "size-11"],
    ["ghost", "icon-xs", "rounded-full", "rounded-md"],
    ["ghost", "row", "px-3 py-2", "py-3"],
  ] as const)("on %s %s, %s replaces %s", (variant, size, own, shared) => {
    const classes = (className?: string) =>
      nativeButtonClassNames({
        className,
        inactive: false,
        selected: false,
        size,
        variant,
      }).pressable.split(" ");

    expect(classes()).toContain(shared);
    expect(classes(own)).not.toContain(shared);
    expect(classes(own)).toEqual(expect.arrayContaining(own.split(" ")));
  });
});

describe("native Button selected", () => {
  test("a selected plain button colours the border it always keeps", () => {
    const unselected = look(BUTTON_PLAIN_VARIANT, false).pressable;
    const selected = look(BUTTON_PLAIN_VARIANT, true).pressable;

    expect(unselected).toContain("border-2");
    expect(unselected).toContain("border-transparent");
    expect(selected).toContain("border-2");
    expect(selected).toContain("border-primary");
    expect(selected).not.toContain("border-transparent");
    expect(selected).not.toBe(unselected);
  });

  test("a plain button does not dim when disabled", () => {
    expect(
      nativeButtonClassNames({
        inactive: true,
        selected: false,
        variant: BUTTON_PLAIN_VARIANT,
      }).pressable,
    ).not.toContain("opacity-64");
  });
});
