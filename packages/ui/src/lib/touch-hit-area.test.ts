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
// edge. Each axis is placed by both of its edges (an inset) or centred (half
// offset plus the matching half translate back).
const ABSOLUTE_HIT_AREA = "pointer-coarse:after:absolute";
const AXIS_PLACEMENT = {
  horizontal: {
    inset: /pointer-coarse:after:-?inset-(?!y-)/u,
    offset: /pointer-coarse:after:left-1\/2(?=[\s"'`]|$)/u,
    translate: /pointer-coarse:after:-translate-x-1\/2(?=[\s"'`]|$)/u,
  },
  vertical: {
    inset: /pointer-coarse:after:-?inset-(?!x-)/u,
    offset: /pointer-coarse:after:top-1\/2(?=[\s"'`]|$)/u,
    translate: /pointer-coarse:after:-translate-y-1\/2(?=[\s"'`]|$)/u,
  },
} as const;

const unplacedAxes = (classes: string) =>
  Object.entries(AXIS_PLACEMENT).flatMap(([axis, placement]) =>
    placement.inset.test(classes) ||
    (placement.offset.test(classes) && placement.translate.test(classes))
      ? []
      : [axis],
  );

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
    for (const placement of Object.values(AXIS_PLACEMENT)) {
      expect(TOUCH_HIT_AREA_CLASS_NAME).toMatch(placement.offset);
      expect(TOUCH_HIT_AREA_CLASS_NAME).toMatch(placement.translate);
    }
  });

  test.each([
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
  ])("%s leaves %p unplaced", (_name, classes, axes) => {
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
