import { panic } from "better-result";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { isPathInside, repoRelativePath } from "@stll/portable-path";

import config from "../oxlint.config.ts";
import { repositoryGitEnv } from "../packages/scripts/src/git-tracked-paths";
import { localPluginRules } from "./check-oxlint-rule-coverage";
import { changedLineNumbers, comparisonBaseRef } from "./guard-rollouts";
import { lintCommand } from "./lint-command";
import { collectLintDirectives } from "./lint-suppressions";
import { LINTED_FILE_PATTERN, repoRoot } from "./oxlint-config-scopes";
import { sourceLineNumber } from "./source-line-number";

const timing = v.object({
  id: v.string(),
  file: v.string(),
  ms: v.number(),
  reports: v.number(),
  offers: v.array(v.string()),
  fixable: v.boolean(),
});
const diagnostic = v.object({
  code: v.string(),
  filename: v.string(),
  labels: v.array(
    v.object({ span: v.object({ line: v.number(), column: v.number() }) }),
  ),
});
const reportSchema = v.object({
  diagnostics: v.array(diagnostic),
  number_of_files: v.number(),
});
const review = v.object({
  key: v.string(),
  outcome: v.picklist(["actionable", "unhelpful", "uncertain"]),
  fix: v.optional(v.picklist(["accepted", "declined"])),
});

export const measurePlugin = async (moduleName: string, files: string[]) => {
  const specifier = `./.oxlint-plugins/${moduleName}.ts`;
  if (!config.jsPlugins.includes(specifier)) {
    return panic(`Unknown local plugin ${moduleName}`);
  }
  const original = path.resolve(repoRoot, specifier);
  const pluginRules = await localPluginRules(specifier.slice(2));
  const ids = new Set(
    pluginRules?.ruleIds ?? panic(`Missing plugin export in ${specifier}`),
  );
  if (!files.length) {
    return { ids, samples: [], diagnostics: [] };
  }
  const select = (rules: Record<string, unknown> = {}) =>
    Object.fromEntries(Object.entries(rules).filter(([id]) => ids.has(id)));
  const directory = mkdtempSync(path.join(tmpdir(), "lint-quality-"));
  const plugin = path.join(directory, "profile.ts");
  const output = path.join(directory, "observations.jsonl");
  // Match override globs relative to the same directory as the normal config.
  const configPath = path.join(repoRoot, `.${path.basename(directory)}.json`);
  try {
    writeFileSync(
      plugin,
      `import original from ${JSON.stringify(original)};
import {profilePlugin} from ${JSON.stringify(path.join(import.meta.dir, "lint-quality-plugin.ts"))};
export default profilePlugin(original,${JSON.stringify(output)});`,
    );
    writeFileSync(output, "");
    writeFileSync(
      configPath,
      JSON.stringify({
        categories: { correctness: "off" },
        jsPlugins: [plugin],
        ignorePatterns: config.ignorePatterns,
        settings: config.settings,
        rules: select(config.rules),
        overrides: config.overrides
          .map((scope) => ({
            files: scope.files,
            excludeFiles:
              "excludeFiles" in scope ? scope.excludeFiles : undefined,
            rules: select(scope.rules),
          }))
          .filter((scope) => Object.keys(scope.rules).length),
      }),
      { flag: "wx" },
    );
    try {
      const result = Bun.spawnSync(
        lintCommand({ mode: "config-only", configPath }, [
          "--threads=1",
          "-f",
          "json",
          ...files.map((file) => path.resolve(repoRoot, file)),
        ]),
        { cwd: repoRoot },
      );
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return panic(result.stderr.toString() + result.stdout.toString());
      }
      const report = v.parse(
        reportSchema,
        JSON.parse(result.stdout.toString()),
      );
      if (
        report.number_of_files !== files.length ||
        (result.exitCode === 1 && !report.diagnostics.length)
      ) {
        return panic(
          "Check lint targets for ignored files or configuration errors",
        );
      }
      const samples = readFileSync(output, "utf-8")
        .split("\n")
        .filter(Boolean)
        .map((line) => v.parse(timing, JSON.parse(line)));
      return { samples, diagnostics: report.diagnostics, ids };
    } finally {
      rmSync(configPath);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: repoRoot,
    env: repositoryGitEnv(),
    encoding: "utf-8",
    maxBuffer: 32 * 1024 * 1024,
  });

const directives = (file: string, text: string, lines: ReadonlySet<number>) =>
  collectLintDirectives(text, file).flatMap((directive) => {
    const line = sourceLineNumber(text, directive.pos);
    return lines.has(line)
      ? [...new Set(directive.rules.length ? directive.rules : ["*"])]
      : [];
  });

export const fileChanges = (
  file: string,
  { base, head, patch }: { base: string; head: string; patch: string },
) => {
  const added = changedLineNumbers(patch);
  return {
    added,
    introduced: directives(file, head, added),
    removed: directives(file, base, changedLineNumbers(patch, "base")),
  };
};

const changesSince = (file: string, base: string) => {
  const literal = `:(literal)${file}`;
  const head = existsSync(file) ? readFileSync(file, "utf-8") : "";
  const existed = git("ls-tree", "-z", base, "--", literal) !== "";
  if (!existed && !existsSync(file)) {
    return panic(`No source in either revision for ${file}`);
  }
  const original = existed ? git("show", `${base}:${file}`) : "";
  const patch =
    original === ""
      ? `@@ -0,0 +1,${head === "" ? 0 : sourceLineNumber(head, head.length) - Number(head.endsWith("\n"))} @@`
      : git(
          "diff",
          "--no-ext-diff",
          "--no-renames",
          "--unified=0",
          base,
          "--",
          literal,
        );
  return fileChanges(file, { base: original, head, patch });
};

type Measurement = Awaited<ReturnType<typeof measurePlugin>>;
type QualityInput = {
  measured: Measurement;
  changes: Map<string, ReturnType<typeof fileChanges>>;
  reviews?: v.InferOutput<typeof review>[];
};

export const qualityReport = ({
  measured,
  changes,
  reviews = [],
}: QualityInput) => {
  const relative = (file: string) =>
    repoRelativePath(repoRoot, path.resolve(repoRoot, file));
  const pending = new Map(reviews.map((item) => [item.key, item]));
  if (pending.size !== reviews.length) {
    return panic("Duplicate lint review key");
  }
  const rows = [...measured.ids].map((id) => {
    const samples = measured.samples.filter((sample) => sample.id === id);
    const files = new Set(samples.map((sample) => relative(sample.file)));
    const lines = [...files].reduce(
      (n, file) =>
        n +
        (changes.get(file)?.added.size ?? panic(`Missing changes for ${file}`)),
      0,
    );
    const reports = samples.reduce((n, s) => n + s.reports, 0);
    const offers = samples.reduce((n, s) => n + s.offers.length, 0);
    const locations = new Set(
      samples.flatMap((s) =>
        s.offers.map((location) => `${id}:${relative(s.file)}:${location}`),
      ),
    );
    const findings = [];
    const positions = new Map<string, number>();
    for (const entry of measured.diagnostics) {
      const rule = entry.code.replace(/^([^()]+)\(([^()]+)\).*$/u, "$1/$2");
      if (!measured.ids.has(rule)) {
        return panic(`Unexpected lint result ${entry.code}`);
      }
      if (rule !== id) {
        continue;
      }
      const file = relative(entry.filename);
      const span =
        entry.labels.at(0)?.span ?? panic("Diagnostic without a location");
      if (!files.has(file)) {
        return panic(`Missing timings for ${file}`);
      }
      if (!changes.get(file)?.added.has(span.line)) {
        continue;
      }
      const position = `${id}:${file}:${span.line}:${span.column}`;
      const ordinal = (positions.get(position) ?? 0) + 1;
      positions.set(position, ordinal);
      const key = `${position}:${ordinal}`;
      const feedback = pending.get(key);
      const offered = locations.has(position);
      if (feedback?.fix && !offered) {
        return panic(`No fix offered at ${key}`);
      }
      pending.delete(key);
      findings.push({
        key,
        offered,
        outcome: feedback?.outcome ?? "unreviewed",
        fix: feedback?.fix,
      });
    }
    const fixable = samples.some((s) => s.fixable);
    const count = (side: "introduced" | "removed") =>
      [...changes.values()].reduce(
        (n, change) => n + change[side].filter((rule) => rule === id).length,
        0,
      );
    const decisions = findings.filter((f) => f.fix);
    const accepted = decisions.filter((f) => f.fix === "accepted").length;

    return {
      id,
      files: files.size,
      visitorMs: files.size ? samples.reduce((n, s) => n + s.ms, 0) : null,
      changedLines: lines,
      diagnosticsPerThousandLines: lines
        ? (1000 * findings.length) / lines
        : null,
      suppressions: {
        introduced: count("introduced"),
        removed: count("removed"),
      },
      beforeSuppression: {
        reports,
        offers,
        refusals: fixable ? reports - offers : null,
        offerRate: fixable && reports ? offers / reports : null,
      },
      reviewed: {
        actionable: findings.filter((f) => f.outcome === "actionable").length,
        unhelpful: findings.filter((f) => f.outcome === "unhelpful").length,
        uncertain: findings.filter((f) => f.outcome === "uncertain").length,
        accepted,
        declined: decisions.length - accepted,
        acceptanceRate: decisions.length ? accepted / decisions.length : null,
      },
      findings,
    };
  });
  if (pending.size) {
    return panic("Review keys must match current changed-line findings");
  }
  return rows;
};

if (import.meta.main) {
  const {
    positionals,
    values: { reviews: feedback },
  } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: { reviews: { type: "string" } },
  });
  const [moduleName = "", ...targets] = positionals;
  if (!moduleName || !targets.length) {
    panic(
      "Usage: bun scripts/lint-quality.ts [--reviews file.json] <plugin> <file> ...",
    );
  }
  const files = [
    ...new Set(
      targets.map((file) => repoRelativePath(repoRoot, path.resolve(file))),
    ),
  ];
  if (
    files.some(
      (file) =>
        !isPathInside(repoRoot, path.resolve(file)) ||
        !LINTED_FILE_PATTERN.test(file),
    )
  ) {
    panic("Select repository source files");
  }
  const base = git("merge-base", comparisonBaseRef(), "HEAD").trim();
  const changes = new Map(
    files.map((file) => [file, changesSince(file, base)]),
  );
  const measured = await measurePlugin(
    moduleName,
    files.filter((file) => existsSync(file)),
  );
  const reviews = feedback
    ? v.parse(v.array(review), JSON.parse(readFileSync(feedback, "utf-8")))
    : [];
  console.log(
    JSON.stringify(
      { base, rows: qualityReport({ measured, changes, reviews }) },
      null,
      2,
    ),
  );
}
