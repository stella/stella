import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { sha256Hex } from "@stll/sha256/bun";

import { lintCommand } from "./lint-command";
import { bunLintDecisions } from "./oxlint-presets/bun-lint-decisions";
import { builtinRules } from "./oxlint-rule-ids";

// The 803 IDs shared with the previous engine are outside this catalogue.
// A new native rule belongs in the decision map, leaving this set unchanged.
const SHARED_RULES_DIGEST =
  "c997397c2553a5c75b3ff62fa3f8fb3f218366b86498359f5f0c20ad263c6965";

test("every additional Bun lint rule has an explicit decision", () => {
  const rules = builtinRules();
  const remaining = new Set(rules.map(({ id }) => id));
  expect(remaining.size).toBe(rules.length);
  for (const [id, decision] of bunLintDecisions) {
    expect(decision.reason.trim(), id).not.toBe("");
    expect(remaining.delete(id), `Unknown native rule ${id}`).toBe(true);
  }
  expect(
    sha256Hex([...remaining].toSorted(compareCodeUnit).join("\n")),
    "Bun lint catalogue changed. Compare bun lint --no-script --rules --format=json across versions and review additions in bun-lint-decisions.ts.",
  ).toBe(SHARED_RULES_DIGEST);
});

test("the repository config activates native syntax, JSX and test rules in one pass", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const dir = await mkdtemp(path.join(root, "lint-policy-"));
  try {
    const file = path.join(dir, "example.test.tsx");
    await Bun.write(
      file,
      [
        'import {test, expect} from "bun:test";',
        'import fc from "fast-check";',
        'import {spawn} from "node:child_process";',
        "fc.assert(fc.property(fc.integer(), n => n < Math.random()));",
        'const padding = " ".repeat(width - label.length);',
        "const nested = <button><button>hello</button></button>;",
        'const count = text.split(",").length;',
        'const child = spawn("example");',
        'const native = require("./native.node");',
        `expect(text).toMatchInlineSnapshot(\`a \${text}\`);`,
      ].join("\n"),
    );
    const result = Bun.spawnSync(
      lintCommand({ typeAware: false }, ["--format=json", file]),
      { cwd: root },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    const report = v.parse(
      v.object({ diagnostics: v.array(v.object({ code: v.string() })) }),
      JSON.parse(result.stdout.toString()),
    );
    const codes = report.diagnostics.map(({ code }) => code);
    for (const rule of [
      "no-negative-repeat-count",
      "jsx-no-forbidden-nesting",
      "no-array-just-to-count",
      "no-unhandled-emitter-errors",
      "no-eager-native-addon",
      "fast-check-no-unseeded-random",
      "no-interpolation-in-snapshots",
    ]) {
      expect(
        codes.some((code) => code.includes(rule)),
        codes.join(", "),
      ).toBe(true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
