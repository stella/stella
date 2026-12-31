// CSS lint runner with shrink-only baseline enforcement for `@stll/oxlint-plugin`
// `stll/*` UI style rules.
//
// Modes:
//   bun scripts/lint-css.ts          check CSS files against stylelint.config.mjs and baseline
//   bun scripts/lint-css.ts --write  regenerate scripts/stylelint-baseline.json
import { writeFileSync } from "node:fs";
import path from "node:path";
import stylelint from "stylelint";

import { compareCodeUnit } from "@stll/collation";
import { checkStylelintBaseline } from "@stll/oxlint-plugin/stylelint-ui-styles";
import { repoRelativePath } from "@stll/portable-path";

import { BASELINE_PATHS } from "./baseline-paths.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CONFIG_FILE = path.join(REPO_ROOT, "stylelint.config.mjs");
const BASELINE_FILE = path.join(REPO_ROOT, BASELINE_PATHS.stylelint);
const CSS_GLOBS = ["apps/**/*.css", "packages/**/*.css"];

const writeMode = process.argv.includes("--write");

const result = await stylelint.lint({
  cwd: REPO_ROOT,
  files: CSS_GLOBS,
  ignorePath: ".gitignore",
  configFile: CONFIG_FILE,
});

if (writeMode) {
  const counts = new Map<string, number>();
  for (const fileResult of result.results) {
    if (fileResult.source === undefined) {
      continue;
    }
    const rel = repoRelativePath(REPO_ROOT, fileResult.source);
    for (const warning of fileResult.warnings) {
      const rule = warning.rule.includes("/")
        ? warning.rule
        : `stylelint/${warning.rule}`;
      const key = `${rel}\0${rule}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const rows = [...counts.entries()]
    .map(([key, count]) => {
      const sep = key.indexOf("\0");
      return {
        rule: key.slice(sep + 1),
        file: key.slice(0, sep),
        count,
        reason: "Legacy CSS value predating UI style ownership adoption.",
      };
    })
    .toSorted(
      (left, right) =>
        compareCodeUnit(left.rule, right.rule) ||
        compareCodeUnit(left.file, right.file),
    );
  writeFileSync(BASELINE_FILE, `${JSON.stringify(rows, null, 2)}\n`);
  console.log(
    `Wrote ${rows.length} baseline rows to ${BASELINE_PATHS.stylelint}.`,
  );
  process.exit(0);
}

const findings = checkStylelintBaseline({
  rootDir: REPO_ROOT,
  baselineFile: BASELINE_PATHS.stylelint,
  results: result.results,
});

if (findings.length > 0) {
  for (const finding of findings) {
    console.error(
      `${finding.file}:${finding.line} [${finding.rule}] ${finding.text}`,
    );
  }
  console.error(
    `\nStylelint baseline check failed with ${findings.length} finding(s). ` +
      "Fix new findings, or run `bun scripts/lint-css.ts --write` when counts drop.",
  );
  process.exit(1);
}
