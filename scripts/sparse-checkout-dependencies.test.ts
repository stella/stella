import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  relativeImports,
  siblingReferences,
  sparseCheckoutProblems,
  sparseCheckouts,
} from "./sparse-checkout-dependencies";

const root = path.resolve(import.meta.dir, "..");

const workflowFiles = (): string[] =>
  [
    ...new Bun.Glob(".github/workflows/*.yml").scanSync({ cwd: root }),
    ...new Bun.Glob(".github/actions/*/action.yml").scanSync({ cwd: root }),
  ].toSorted();

test("sibling references resolve relative to the referencing script", () => {
  expect(
    siblingReferences(
      "scripts/a.sh",
      [
        `x="\${GH_RETRY_SCRIPT:-$(dirname "\${BASH_SOURCE[0]}")/gh-retry.sh}"`,
        'bash "$script_dir/b.sh"',
        `source "$(dirname -- "\${BASH_SOURCE[0]}")/../lib/c.sh"`,
        'jq -f "$script_dir/gate.jq"',
        'bun "$script_dir/gate.ts"',
        'r="$(dirname "$0")/d.sh"',
      ].join("\n"),
    ),
  ).toEqual([
    "scripts/gh-retry.sh",
    "scripts/b.sh",
    "lib/c.sh",
    "scripts/gate.jq",
    "scripts/gate.ts",
    "scripts/d.sh",
  ]);
});

test("relative runtime imports resolve relative to the importing script", () => {
  expect(
    relativeImports(
      "scripts/a.ts",
      [
        "#!/usr/bin/env bun",
        'import { b } from "./b";',
        'import type { C } from "./c";',
        'import data from "../lib/d.json" with { type: "json" };',
        'import { e } from "better-result";',
        'const f = await import("./f.ts");',
        "export const g: C = { b, data, e, f };",
      ].join("\n"),
    ).toSorted(),
  ).toEqual(["lib/d.json", "scripts/b.ts", "scripts/f.ts"]);
});

test("every sparse checkout includes the scripts its listed scripts call", () => {
  const read = (file: string) => {
    const absolute = path.join(root, file);
    return existsSync(absolute) && !statSync(absolute).isDirectory()
      ? readFileSync(absolute, "utf-8")
      : null;
  };
  const checkouts = sparseCheckouts(workflowFiles(), read);
  expect(checkouts.length).toBeGreaterThan(0);
  expect(sparseCheckoutProblems(checkouts, read)).toEqual([]);
});
