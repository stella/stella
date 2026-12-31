// Astro template class lint runner with shrink-only baseline enforcement for
// `@stll/oxlint-plugin/template-classes/astro`.
//
// Modes:
//   bun scripts/lint-astro-templates.ts          check apps/landing/src/**/*.astro against baseline
//   bun scripts/lint-astro-templates.ts --write  regenerate scripts/astro-template-baseline.json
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
const PARSE_ERROR_RULE = "template-classes/parse-error";

type AstroRolloutFilterOptions = {
  changedLines?: ReadonlyMap<string, ReadonlySet<number>>;
  rollouts?: readonly GuardRollout[];
};

/**
 * During the `ui-style-astro-templates` first-week rollout, style findings are
 * enforced only on lines changed against the merge base. Parse errors stay
 * unconditional.
 */
export const filterAstroFindingsForRollout = (
  findings: readonly TemplateFinding[],
  options: AstroRolloutFilterOptions = {},
): TemplateFinding[] =>
  findings.filter(
    (finding) =>
      finding.rule === PARSE_ERROR_RULE ||
      guardEnforcesLine({
        guard: "ui-style-astro-templates",
        file: finding.file,
        line: finding.line,
        ...options,
      }),
  );

if (import.meta.main) {
  const writeMode = process.argv.includes("--write");
  const files = [
    ...new Bun.Glob(ASTRO_GLOB).scanSync({ cwd: REPO_ROOT }),
  ].toSorted(compareCodeUnit);

  if (writeMode) {
    const hits = await scanAstroFiles({ rootDir: REPO_ROOT, files });
    const counts = new Map<string, number>();
    for (const hit of hits) {
      const key = `${hit.file}\0${hit.rule}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const rows = [...counts.entries()]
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
    writeFileSync(BASELINE_FILE, `${JSON.stringify(rows, null, 2)}\n`);
    console.log(
      `Wrote ${rows.length} baseline rows to ${BASELINE_PATHS.astroTemplates}.`,
    );
    process.exit(0);
  }

  const findings = filterAstroFindingsForRollout(
    await scanAstroFiles({
      rootDir: REPO_ROOT,
      files,
      baselineFile: BASELINE_PATHS.astroTemplates,
    }),
  );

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
