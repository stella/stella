import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { OVERLAY_MOTION_CLASS_NAMES } from "./overlay-motion";

// Base UI marks an overlay's enter and exit frames with these attributes.
const ENTER_EXIT_VARIANTS = new Set([
  "data-starting-style",
  "data-ending-style",
]);
// Utilities that move or resize a surface rather than fade it.
const TRAVEL_UTILITY =
  /^-?(?:scale|translate|rotate|skew)(?:-|$)|^transform-\[/u;
const SWIPE_MOVEMENT = /var\(--toast-swipe-movement-[xy]\)/u;

const SOURCE_ROOT = path.join(import.meta.dir, "..");
const OWNER = path.join(SOURCE_ROOT, "lib", "overlay-motion.ts");

/** Splits `a:b-[x:y]:c` into its variants and utility, ignoring `:` inside brackets. */
const splitClass = (token: string) => {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const character of token) {
    if (character === "[" || character === "(") {
      depth += 1;
    }
    if (character === "]" || character === ")") {
      depth -= 1;
    }
    if (character === ":" && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += character;
    }
  }
  return { variants: parts, utility: current };
};

/** Class tokens in `text` that move an overlay on its enter or exit frame. */
const enterExitTravel = (text: string) =>
  text.split(/[\s"'`]+/u).filter((token) => {
    const { variants, utility } = splitClass(token);
    return (
      variants.some((variant) => ENTER_EXIT_VARIANTS.has(variant)) &&
      TRAVEL_UTILITY.test(utility)
    );
  });

const isMotionSafe = (token: string) =>
  splitClass(token).variants.includes("motion-safe");

const sourceFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(entryPath);
    }
    return /\.tsx?$/u.test(entry.name) &&
      !/\.(?:test|spec)\.tsx?$/u.test(entry.name)
      ? [entryPath]
      : [];
  });

describe("overlay motion", () => {
  test("the scanner recognises enter and exit travel", () => {
    expect(
      enterExitTravel(
        'className="data-starting-style:scale-98 max-sm:data-ending-style:-translate-y-4 data-[position*=top]:data-starting-style:transform-[translateY(calc(-100%-var(--x)))] data-starting-style:opacity-0 hover:scale-105 data-instant:duration-0"',
      ),
    ).toEqual([
      "data-starting-style:scale-98",
      "max-sm:data-ending-style:-translate-y-4",
      "data-[position*=top]:data-starting-style:transform-[translateY(calc(-100%-var(--x)))]",
    ]);
  });

  test("only the owner names enter and exit travel", () => {
    const strays = sourceFiles(SOURCE_ROOT)
      .filter((file) => file !== OWNER)
      .flatMap((file) =>
        enterExitTravel(readFileSync(file, "utf-8")).map(
          (token) => `${file}: ${token}`,
        ),
      );
    // Take the class from OVERLAY_MOTION_CLASS_NAMES in lib/overlay-motion.ts
    // (add a key there for a new overlay) so it is gated on motion-safe.
    expect(strays).toEqual([]);
  });

  test("every owned travel class runs only when motion is welcome", () => {
    const owned = Object.values(OVERLAY_MOTION_CLASS_NAMES).flatMap((value) =>
      enterExitTravel(
        typeof value === "string" ? value : Object.values(value).join(" "),
      ),
    );
    // The sample has to reach every overlay the owner serves.
    expect(owned.length).toBeGreaterThanOrEqual(30);
    const ungated = owned.filter((token) => !isMotionSafe(token));
    // A swipe exit continues the reader's own gesture from where the finger
    // let go, so it is the one travel allowed under reduced motion.
    expect(ungated.length).toBe(8);
    for (const token of ungated) {
      expect(token).toMatch(SWIPE_MOVEMENT);
      expect(splitClass(token).variants).toContain("data-ending-style");
    }
    expect(OVERLAY_MOTION_CLASS_NAMES.toastSwipeExit.split(" ")).toEqual(
      ungated,
    );
  });

  test("each overlay keeps a fade under reduced motion", () => {
    for (const value of [
      OVERLAY_MOTION_CLASS_NAMES.dialogPopup,
      OVERLAY_MOTION_CLASS_NAMES.sheetPopup,
      OVERLAY_MOTION_CLASS_NAMES.anchoredPopup,
      OVERLAY_MOTION_CLASS_NAMES.anchoredPopupEnter,
      OVERLAY_MOTION_CLASS_NAMES.toastFadeOnlyWhenReduced,
    ]) {
      expect(value.split(" ")).toContain("motion-reduce:transition-opacity");
    }
    // The stacked toast only travels in when motion is welcome, so it fades in
    // when it is not.
    expect(
      OVERLAY_MOTION_CLASS_NAMES.toastFadeOnlyWhenReduced.split(" "),
    ).toContain("motion-reduce:data-starting-style:opacity-0");
  });
});
