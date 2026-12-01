import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { TOUCH_HIT_AREA_CLASS_NAME } from "./touch-hit-area";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const SOURCE_ROOTS = ["packages/ui/src", "apps/web/src"];

// A coarse-pointer hit area is an absolute `::after`. Without an inset it
// sits at its static position, after the control's inline-start padding, so
// on a start-aligned row it runs past the control's end and the panel around
// it scrolls sideways on a phone.
const ABSOLUTE_HIT_AREA = "pointer-coarse:after:absolute";
const PLACED_HIT_AREA =
  /pointer-coarse:after:-?(?:inset|top|bottom|left|right|start|end)(?:-|\b)/u;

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
  test("the shared hit area is centred on its control", () => {
    expect(TOUCH_HIT_AREA_CLASS_NAME).toContain(ABSOLUTE_HIT_AREA);
    expect(TOUCH_HIT_AREA_CLASS_NAME).toMatch(PLACED_HIT_AREA);
  });

  test("every absolute hit area states where it sits", () => {
    const files = sourceFiles();
    // The scan reaches the files that carry hit areas at all.
    expect(files).toContain("packages/ui/src/lib/touch-hit-area.ts");
    const unplaced = files.flatMap((file) =>
      readFileSync(path.join(REPO_ROOT, file), "utf-8")
        .split("\n")
        .flatMap((line, index) =>
          line.includes(ABSOLUTE_HIT_AREA) && !PLACED_HIT_AREA.test(line)
            ? [`${file}:${String(index + 1)}`]
            : [],
        ),
    );
    expect(
      unplaced,
      "use TOUCH_HIT_AREA_CLASS_NAME from @stll/ui/touch-hit-area",
    ).toEqual([]);
  });
});
