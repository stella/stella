import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { TOUCH_HIT_AREA_CLASS_NAME } from "./touch-hit-area";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const SOURCE_ROOTS = ["packages/ui/src", "apps/web/src"];

// A coarse-pointer hit area is an absolute `::after`. Without placement it
// sits at its static position, after the control's inline-start padding, so
// on a start-aligned row it runs past the control's end and the panel around
// it scrolls sideways on a phone. A single edge (`top-0`, `left-0`) is no
// better: a layer held by one edge grows its minimum size away from that
// edge. Each axis is placed by both of its edges (an inset other than
// `auto`) or centred: a half offset plus the matching half translate back,
// reversed under RTL when the offset is logical (`start-1/2`).
const ABSOLUTE_HIT_AREA = "pointer-coarse:after:absolute";
// A class token ends at whitespace, a quote, a backtick (\x60) or the line.
const END = String.raw`(?=[\s"'\x60]|$)`;
const NOT_AUTO = String.raw`(?!auto${END})\S`;
const token = (pattern: string) => new RegExp(pattern + END, "u");
const AXIS_PLACEMENT = {
  horizontal: {
    inset: new RegExp(
      String.raw`pointer-coarse:after:-?inset-(?!y-)(?:x-)?${NOT_AUTO}`,
      "u",
    ),
    physical: token(String.raw`pointer-coarse:after:left-1/2`),
    logical: token(String.raw`pointer-coarse:after:start-1/2`),
    translate: token(String.raw`pointer-coarse:after:-translate-x-1/2`),
    reversed: token(String.raw`pointer-coarse:rtl:after:translate-x-1/2`),
  },
  vertical: {
    inset: new RegExp(
      String.raw`pointer-coarse:after:-?inset-(?!x-)(?:y-)?${NOT_AUTO}`,
      "u",
    ),
    physical: token(String.raw`pointer-coarse:after:top-1/2`),
    logical: null,
    translate: token(String.raw`pointer-coarse:after:-translate-y-1/2`),
    reversed: null,
  },
} as const;

const unplacedAxes = (classes: string) =>
  Object.entries(AXIS_PLACEMENT).flatMap(([axis, placement]) => {
    const centred =
      placement.translate.test(classes) &&
      (placement.physical.test(classes) ||
        (placement.logical !== null &&
          placement.reversed !== null &&
          placement.logical.test(classes) &&
          placement.reversed.test(classes)));
    return placement.inset.test(classes) || centred ? [] : [axis];
  });

const sourceFiles = () =>
  SOURCE_ROOTS.flatMap((root) =>
    [
      ...new Bun.Glob("**/*.{ts,tsx}").scanSync({
        cwd: path.join(REPO_ROOT, root),
      }),
    ]
      .filter((file) => !/\.(?:test|spec)\.tsx?$/u.test(file))
      .map((file) => path.join(root, file)),
  );

describe("touch hit areas", () => {
  test("the shared hit area is centred on its control in both axes", () => {
    expect(TOUCH_HIT_AREA_CLASS_NAME).toContain(ABSOLUTE_HIT_AREA);
    // Centred, not merely inset: the class must not lean on a caller's insets.
    expect(TOUCH_HIT_AREA_CLASS_NAME).not.toMatch(/after:-?inset-/u);
    expect(unplacedAxes(TOUCH_HIT_AREA_CLASS_NAME)).toEqual([]);
  });

  test.each([
    [
      "a logical start offset without the RTL reversal",
      "pointer-coarse:after:absolute pointer-coarse:after:start-1/2 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:top-1/2 pointer-coarse:after:-translate-y-1/2",
      ["horizontal"],
    ],
    [
      "an auto inset",
      "pointer-coarse:after:absolute pointer-coarse:after:inset-auto",
      ["horizontal", "vertical"],
    ],
    [
      "no placement",
      "pointer-coarse:after:absolute",
      ["horizontal", "vertical"],
    ],
    [
      "one edge",
      "pointer-coarse:after:absolute pointer-coarse:after:top-0",
      ["horizontal", "vertical"],
    ],
    [
      "a vertical centre only",
      "pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:-translate-y-1/2",
      ["horizontal"],
    ],
    [
      "a half offset without the translate back",
      "pointer-coarse:after:absolute pointer-coarse:after:left-1/2 pointer-coarse:after:top-1/2 pointer-coarse:after:-translate-y-1/2",
      ["horizontal"],
    ],
    [
      "insets on both axes",
      "pointer-coarse:after:absolute pointer-coarse:after:-inset-x-3 pointer-coarse:after:-inset-y-5",
      [],
    ],
    [
      "one inset for all sides",
      "pointer-coarse:after:absolute pointer-coarse:after:-inset-3",
      [],
    ],
  ])("%s is judged by its unplaced axes", (_name, classes, axes) => {
    expect(unplacedAxes(classes)).toEqual(axes);
  });

  test("every absolute hit area is placed in both axes", () => {
    const files = sourceFiles();
    // The scan reaches the files that carry hit areas at all.
    expect(files).toContain("packages/ui/src/lib/touch-hit-area.ts");
    const unplaced = files.flatMap((file) =>
      readFileSync(path.join(REPO_ROOT, file), "utf-8")
        .split("\n")
        .flatMap((line, index) => {
          if (!line.includes(ABSOLUTE_HIT_AREA)) {
            return [];
          }
          const axes = unplacedAxes(line);
          return axes.length === 0
            ? []
            : [`${file}:${String(index + 1)} (${axes.join(", ")})`];
        }),
    );
    expect(
      unplaced,
      "use TOUCH_HIT_AREA_CLASS_NAME from @stll/ui/touch-hit-area",
    ).toEqual([]);
  });
});
