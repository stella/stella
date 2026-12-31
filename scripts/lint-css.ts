// CSS lint runner with shrink-only baseline enforcement for `@stll/oxlint-plugin`
// `stll/*` UI style rules.
//
// Modes:
//   bun scripts/lint-css.ts          check CSS files against stylelint.config.mjs and baseline
//   bun scripts/lint-css.ts --write  regenerate scripts/stylelint-baseline.json (stll/* rules only)
import { panic } from "better-result";
import { writeFileSync } from "node:fs";
import path from "node:path";
import stylelint from "stylelint";

import { compareCodeUnit } from "@stll/collation";
import {
  checkStylelintBaseline,
  type StylelintBaselineFinding,
  type StylelintJsonFileResult,
} from "@stll/oxlint-plugin/stylelint-ui-styles";
import { repoRelativePath } from "@stll/portable-path";

import { BASELINE_PATHS } from "./baseline-paths.ts";
import type { GuardRollout } from "./guard-rollout-policy.ts";
import { guardEnforcesLine } from "./guard-rollouts.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const CONFIG_FILE = path.join(REPO_ROOT, "stylelint.config.mjs");
const BASELINE_FILE = path.join(REPO_ROOT, BASELINE_PATHS.stylelint);
const CSS_GLOBS = ["apps/**/*.css", "packages/**/*.css"];
const BASELINABLE_RULE_PREFIX = "stll/";
const CSS_ROLLOUT_ID = "ui-style-css";

export type StylelintBaselineRow = {
  rule: string;
  file: string;
  count: number;
  reason: string;
};

/**
 * Build canonical baseline rows for `stll/*` findings only. Any finding from a
 * non-`stll/*` rule (colours, `vh`, transitions, syntax/option errors) aborts
 * `--write` so existing CSS guards can never be baselined away.
 */
export const buildStylelintBaselineRows = (
  results: readonly StylelintJsonFileResult[],
  rootDir: string = REPO_ROOT,
): StylelintBaselineRow[] => {
  const counts = new Map<string, number>();
  const blocked: string[] = [];

  for (const fileResult of results) {
    const rel =
      fileResult.source === undefined
        ? "<unknown>"
        : repoRelativePath(rootDir, fileResult.source);
    for (const invalid of fileResult.invalidOptionWarnings ?? []) {
      blocked.push(`${rel}:1 [invalid-option] ${invalid.text}`);
    }
    for (const parseError of fileResult.parseErrors ?? []) {
      blocked.push(
        `${rel}:${parseError.line ?? 1} [parse-error] ${parseError.text ?? "Stylelint parse error"}`,
      );
    }
    for (const warning of fileResult.warnings) {
      if (!warning.rule.startsWith(BASELINABLE_RULE_PREFIX)) {
        blocked.push(
          `${rel}:${warning.line} [${warning.rule}] ${warning.text}`,
        );
        continue;
      }
      const key = `${rel}\0${warning.rule}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  if (blocked.length > 0) {
    panic(
      `Refusing to write ${BASELINE_PATHS.stylelint}: non-stll/* CSS rule(s) reported findings:\n  ${blocked.join("\n  ")}`,
    );
  }

  return [...counts.entries()]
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
};

type StylelintRolloutFilterOptions = {
  changedLines?: ReadonlyMap<string, ReadonlySet<number>>;
  rollouts?: readonly GuardRollout[];
};

const isCssFullScope = (rollouts?: readonly GuardRollout[]): boolean =>
  guardEnforcesLine({
    guard: CSS_ROLLOUT_ID,
    file: "__probe__.css",
    line: 0,
    changedLines: new Map(),
    ...(rollouts === undefined ? {} : { rollouts }),
  });

/**
 * During the `ui-style-css` first-week rollout, `stll/*` violation findings are
 * enforced only on lines changed against the merge base. Baseline maintenance
 * findings (`stale-baseline`, `unscanned-baseline`), syntax/option errors, and
 * all existing CSS rules (colours, `vh`, transitions) stay strict on every line.
 */
export const filterStylelintFindingsForRollout = (
  findings: readonly StylelintBaselineFinding[],
  options: StylelintRolloutFilterOptions = {},
): StylelintBaselineFinding[] =>
  findings.filter(
    (finding) =>
      finding.kind !== "violation" ||
      !finding.rule.startsWith(BASELINABLE_RULE_PREFIX) ||
      guardEnforcesLine({
        guard: CSS_ROLLOUT_ID,
        file: finding.file,
        line: finding.line,
        ...options,
      }),
  );

type EvaluateStylelintFindingsOptions = StylelintRolloutFilterOptions & {
  results: readonly StylelintJsonFileResult[];
  rootDir?: string;
  baselineFile?: string;
};

/**
 * Evaluate Stylelint results against the baseline and rollout policy. During a
 * changed-lines rollout, any `stll/*` violation on a changed line is reported
 * before any baseline exception is spent, so a new violation above an old one
 * cannot consume the old hit's allowance and pass.
 */
export const evaluateStylelintFindings = ({
  results,
  rootDir = REPO_ROOT,
  baselineFile = BASELINE_PATHS.stylelint,
  changedLines,
  rollouts,
}: EvaluateStylelintFindingsOptions): StylelintBaselineFinding[] => {
  const baselineFindings = checkStylelintBaseline({
    rootDir,
    baselineFile,
    results,
  });
  if (isCssFullScope(rollouts)) {
    return baselineFindings;
  }

  const enforced: StylelintBaselineFinding[] = baselineFindings.filter(
    (finding) =>
      finding.kind !== "violation" ||
      !finding.rule.startsWith(BASELINABLE_RULE_PREFIX),
  );

  for (const fileResult of results) {
    if (fileResult.source === undefined) {
      continue;
    }
    const rel = repoRelativePath(rootDir, fileResult.source);
    for (const warning of fileResult.warnings) {
      if (!warning.rule.startsWith(BASELINABLE_RULE_PREFIX)) {
        continue;
      }
      if (
        guardEnforcesLine({
          guard: CSS_ROLLOUT_ID,
          file: rel,
          line: warning.line,
          ...(changedLines === undefined ? {} : { changedLines }),
          ...(rollouts === undefined ? {} : { rollouts }),
        })
      ) {
        enforced.push({
          file: rel,
          line: warning.line,
          rule: warning.rule,
          text: warning.text,
          kind: "violation",
        });
      }
    }
  }

  return enforced;
};

if (import.meta.main) {
  const writeMode = process.argv.includes("--write");

  const result = await stylelint.lint({
    cwd: REPO_ROOT,
    files: CSS_GLOBS,
    ignorePath: ".gitignore",
    configFile: CONFIG_FILE,
  });

  if (writeMode) {
    const rows = buildStylelintBaselineRows(result.results, REPO_ROOT);
    writeFileSync(BASELINE_FILE, `${JSON.stringify(rows, null, 2)}\n`);
    console.log(
      `Wrote ${rows.length} baseline rows to ${BASELINE_PATHS.stylelint}.`,
    );
    process.exit(0);
  }

  const findings = evaluateStylelintFindings({
    results: result.results,
    rootDir: REPO_ROOT,
    baselineFile: BASELINE_PATHS.stylelint,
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
}
