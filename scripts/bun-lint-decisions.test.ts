import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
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
  const dir = await mkdtemp(path.join(tmpdir(), "lint-policy-"));
  try {
    await Promise.all([
      symlink(
        path.join(root, ".oxlint-plugins"),
        path.join(dir, ".oxlint-plugins"),
      ),
      symlink(path.join(root, "node_modules"), path.join(dir, "node_modules")),
      symlink(path.join(root, "scripts"), path.join(dir, "scripts")),
      Bun.write(
        path.join(dir, "oxlint.config.ts"),
        `export { default } from ${JSON.stringify(path.join(root, "oxlint.config.ts"))};\n`,
      ),
    ]);
    const file = path.join(dir, "example.test.tsx");
    await Bun.write(
      file,
      [
        'import {test, expect} from "bun:test";',
        'import * as fc from "fast-check";',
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
    const source = path.join(dir, "example.ts");
    await Bun.write(
      source,
      'const padding = " ".repeat(width - label.length);',
    );
    const result = Bun.spawnSync(
      lintCommand({ typeAware: false }, [
        "--format=json",
        "example.test.tsx",
        "example.ts",
      ]),
      { cwd: dir },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    const report = v.parse(
      v.object({ diagnostics: v.array(v.object({ code: v.string() })) }),
      JSON.parse(result.stdout.toString()),
    );
    const codes = report.diagnostics.map(({ code }) => code);
    expect(
      codes.filter((code) => code.includes("no-negative-repeat-count")),
    ).toHaveLength(1);
    for (const rule of [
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

test("every narrow config runs Bun's Oxlint reader on a real file", () => {
  // Bun selects the reader by basename even with --flavor=oxlint. The
  // ESLint reader can exit successfully after ignoring the entire input.
  for (const config of ["design", "result-boundary", "tailwind"] as const) {
    const result = Bun.spawnSync(
      lintCommand({ config }, ["--format=json", "apps/playground/src/App.tsx"]),
      { cwd: path.resolve(import.meta.dirname, "..") },
    );
    expect(
      result.exitCode === 0 || result.exitCode === 1,
      result.stderr.toString(),
    ).toBeTrue();
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      number_of_files: 1,
      number_of_rules: expect.any(Number),
    });
  }
});

test("the nested design config still enforces repository-relative overrides", async () => {
  const root = path.resolve(import.meta.dirname, "..");
  const dir = await mkdtemp(path.join(tmpdir(), "lint-policy-"));
  try {
    await Promise.all([
      mkdir(path.join(dir, "lint/design"), { recursive: true }),
      mkdir(path.join(dir, "apps/desktop/src"), { recursive: true }),
      symlink(
        path.join(root, ".oxlint-plugins"),
        path.join(dir, ".oxlint-plugins"),
      ),
      symlink(path.join(root, "node_modules"), path.join(dir, "node_modules")),
    ]);
    await Bun.write(
      path.join(dir, "lint/design/oxlint.config.ts"),
      `export { default } from ${JSON.stringify(path.join(root, "lint/design/oxlint.config.ts"))};\n`,
    );
    await Bun.write(
      path.join(dir, "apps/desktop/src/example.tsx"),
      'export const content = <div className="overflow-auto" />;',
    );
    const result = Bun.spawnSync(
      lintCommand({ config: "design" }, [
        "--format=json",
        "apps/desktop/src/example.tsx",
      ]),
      { cwd: dir, env: { ...process.env, STELLA_GUARD_SCOPE: "all" } },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "no-raw-overflow-scroll(no-raw-overflow-scroll)",
        }),
      ]),
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
