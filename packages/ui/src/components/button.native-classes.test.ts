import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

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

  test("secondary rest and press fills resolve to different colours in light and dark", () => {
    const mobileTheme = readFileSync(
      path.resolve(
        import.meta.dirname,
        "../../../../apps/mobile/ui-theme.gen.css",
      ),
      "utf-8",
    );
    const tokens = look("secondary", false).pressable.split(/\s+/u);
    const restBg = tokens.find((token) => token.startsWith("bg-"));
    const pressBg = tokens.find((token) => token.startsWith("active:bg-"));
    expect(restBg).toBeDefined();
    expect(pressBg).toBeDefined();

    const resolveBg = (scheme: "light" | "dark", bgUtility: string): string => {
      const block = new RegExp(
        `@variant ${scheme} \\{([\\s\\S]*?)\\}`,
        "u",
      ).exec(mobileTheme)?.[1];
      expect(block).toBeDefined();
      const raw = bgUtility.replace(/^(?:active:)?bg-/u, "");
      const [name, pct] = raw.split("/");
      const hex = new RegExp(
        `--color-${name ?? ""}:\\s*(#[0-9a-fA-F]+);`,
        "u",
      ).exec(block ?? "")?.[1];
      expect(hex).toBeDefined();
      const normalized = (hex ?? "").slice(1);
      const r = Number.parseInt(normalized.slice(0, 2), 16);
      const g = Number.parseInt(normalized.slice(2, 4), 16);
      const b = Number.parseInt(normalized.slice(4, 6), 16);
      const baseAlpha =
        normalized.length === 8
          ? Number.parseInt(normalized.slice(6, 8), 16)
          : 255;
      const fullPercent = 100;
      const alpha =
        pct === undefined
          ? baseAlpha
          : Math.round((baseAlpha * Number(pct)) / fullPercent);
      return `${r},${g},${b},${alpha}`;
    };

    for (const scheme of ["light", "dark"] as const) {
      expect(resolveBg(scheme, restBg ?? "")).not.toBe(
        resolveBg(scheme, pressBg ?? ""),
      );
    }
  });
});
