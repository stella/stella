import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

test("reports raw matter visibility comparisons against string literals and constants", async () => {
  expect(
    await lintSingleRule(
      "no-raw-matter-visibility",
      [
        'import { MATTER_VISIBILITY } from "@stll/api-contract/matter-visibility";',
        'const assigned = matter.visibility === "assigned_only";',
        'const organization = "organization" !== matter["visibility"];',
        "const all = matter.visibility === MATTER_VISIBILITY.allMembers;",
      ].join("\n"),
      {
        cwd: "scratch",
        sourcePath: "apps/api/src/handlers/workspaces/example.ts",
      },
    ),
  ).toEqual([2, 3, 4]);
});

test("accepts effectiveMatterVisibility comparisons and unrelated visibility domains", async () => {
  expect(
    await lintSingleRule(
      "no-raw-matter-visibility",
      [
        'import { effectiveMatterVisibility } from "@/api/lib/workspaces/matter-visibility";',
        'const allowed = effectiveMatterVisibility(matter) === "admins_and_assigned";',
        'const personal = annotation.visibility === "private";',
      ].join("\n"),
      {
        cwd: "scratch",
        sourcePath: "apps/api/src/handlers/workspaces/example.ts",
      },
    ),
  ).toEqual([]);
});

test("exempts the matter-visibility owner module", async () => {
  expect(
    await lintSingleRule(
      "no-raw-matter-visibility",
      'const assigned = matter.visibility === "assigned_only";',
      {
        cwd: "scratch",
        sourcePath: "apps/api/src/lib/workspaces/matter-visibility.ts",
      },
    ),
  ).toEqual([]);
});
