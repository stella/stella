// Astro template class lint runner with shrink-only baseline enforcement for
// `@stll/oxlint-plugin/template-classes/astro`.
//
// Modes:
//   bun scripts/lint-astro-templates.ts          check apps/landing/src/**/*.astro against baseline
//   bun scripts/lint-astro-templates.ts --write  regenerate scripts/astro-template-baseline.json
import { panic } from "better-result";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import type { TemplateFinding } from "@stll/oxlint-plugin";
import { scanAstroFiles } from "@stll/oxlint-plugin/template-classes/astro";

import { BASELINE_PATHS } from "./baseline-paths.ts";
import type { GuardRollout } from "./guard-rollout-policy.ts";
import { guardEnforcesLine } from "./guard-rollouts.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const BASELINE_FILE = path.join(REPO_ROOT, BASELINE_PATHS.astroTemplates);
const ASTRO_GLOB = "apps/landing/src/**/*.astro";
const ASTRO_ROLLOUT_ID = "ui-style-astro-templates";

export type AstroBaselineRow = {
  rule: string;
  file: string;
  count: number;
  reason: string;
};

/**
 * Build canonical baseline rows for Astro template style violations only.
 * Non-violation findings (parse errors, invalid options) abort `--write` so
 * broken templates can never be baselined away.
 */
export const buildAstroBaselineRows = (
  hits: readonly TemplateFinding[],
): AstroBaselineRow[] => {
  const counts = new Map<string, number>();
  const blocked: string[] = [];

  for (const hit of hits) {
    if (hit.kind !== "violation") {
      blocked.push(`${hit.file}:${hit.line} [${hit.rule}] ${hit.text}`);
      continue;
    }
    const key = `${hit.file}\0${hit.rule}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  if (blocked.length > 0) {
    panic(
      `Refusing to write ${BASELINE_PATHS.astroTemplates}: non-violation Astro finding(s) reported:\n  ${blocked.join("\n  ")}`,
    );
  }

  return [...counts.entries()]
    .map(([key, count]) => {
      const sep = key.indexOf("\0");
      return {
        rule: key.slice(sep + 1),
        file: key.slice(0, sep),
        count,
        reason:
          "Legacy Astro template utility predating UI style ownership adoption.",
      };
    })
    .toSorted(
      (left, right) =>
        compareCodeUnit(left.rule, right.rule) ||
        compareCodeUnit(left.file, right.file),
    );
};

type AstroRolloutFilterOptions = {
  changedLines?: ReadonlyMap<string, ReadonlySet<number>>;
  rollouts?: readonly GuardRollout[];
};

const isAstroFullScope = (rollouts?: readonly GuardRollout[]): boolean =>
  guardEnforcesLine({
    guard: ASTRO_ROLLOUT_ID,
    file: "__probe__.astro",
    line: 0,
    changedLines: new Map(),
    ...(rollouts === undefined ? {} : { rollouts }),
  });

/**
 * During the `ui-style-astro-templates` first-week rollout, style violations
 * are enforced only on lines changed against the merge base. Baseline
 * maintenance findings (`stale-baseline`, `unscanned-baseline`) and
 * parse/option errors stay unconditional.
 */
export const filterAstroFindingsForRollout = (
  findings: readonly TemplateFinding[],
  options: AstroRolloutFilterOptions = {},
): TemplateFinding[] =>
  findings.filter(
    (finding) =>
      finding.kind !== "violation" ||
      guardEnforcesLine({
        guard: ASTRO_ROLLOUT_ID,
        file: finding.file,
        line: finding.line,
        ...options,
      }),
  );

type EvaluateAstroFindingsOptions = AstroRolloutFilterOptions & {
  rawFindings: readonly TemplateFinding[];
  baselineFindings: readonly TemplateFinding[];
};

/**
 * Evaluate Astro template findings against the baseline and rollout policy.
 * During a changed-lines rollout, any violation on a changed line is reported
 * before any baseline exception is spent.
 */
export const evaluateAstroFindings = ({
  rawFindings,
  baselineFindings,
  changedLines,
  rollouts,
}: EvaluateAstroFindingsOptions): TemplateFinding[] => {
  if (isAstroFullScope(rollouts)) {
    return [...baselineFindings];
  }

  const nonViolations = baselineFindings.filter(
    (finding) => finding.kind !== "violation",
  );
  const changedViolations = rawFindings.filter(
    (finding) =>
      finding.kind === "violation" &&
      guardEnforcesLine({
        guard: ASTRO_ROLLOUT_ID,
        file: finding.file,
        line: finding.line,
        ...(changedLines === undefined ? {} : { changedLines }),
        ...(rollouts === undefined ? {} : { rollouts }),
      }),
  );
  return [...nonViolations, ...changedViolations];
};

if (import.meta.main) {
  const writeMode = process.argv.includes("--write");
  const files = [
    ...new Bun.Glob(ASTRO_GLOB).scanSync({ cwd: REPO_ROOT }),
  ].toSorted(compareCodeUnit);

  if (writeMode) {
    const hits = await scanAstroFiles({ rootDir: REPO_ROOT, files });
    const rows = buildAstroBaselineRows(hits);
    writeFileSync(BASELINE_FILE, `${JSON.stringify(rows, null, 2)}\n`);
    console.log(
      `Wrote ${rows.length} baseline rows to ${BASELINE_PATHS.astroTemplates}.`,
    );
    process.exit(0);
  }

  const [rawFindings, baselineFindings] = await Promise.all([
    scanAstroFiles({ rootDir: REPO_ROOT, files }),
    scanAstroFiles({
      rootDir: REPO_ROOT,
      files,
      baselineFile: BASELINE_PATHS.astroTemplates,
    }),
  ]);
  const findings = evaluateAstroFindings({ rawFindings, baselineFindings });

  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(
        `${finding.file}:${finding.line} [${finding.rule}] ${finding.text}`,
      );
    }
    console.error(
      `\nAstro template lint failed with ${findings.length} finding(s). ` +
        "Fix new findings, or run `bun scripts/lint-astro-templates.ts --write` when counts drop.",
    );
    process.exit(1);
  }
}
