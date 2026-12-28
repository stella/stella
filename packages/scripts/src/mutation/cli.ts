import { panic } from "better-result";
// Plants faults in source files and lists the ones no test notices.
//
//   bun run plant-faults --cwd packages/money \
//     --out /path/report.json src/index.ts src/cents.ts [-- test-filter ...]
//
// `--every 3` plants each third fault: a sample for a large module.
// `--map` first counts which lines the tests run, plants only on those, and
// prints one `MAP {...}` line that says for each line what the tests showed.
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { repoRelativePath } from "@stll/portable-path";
import { sha256Hex } from "@stll/sha256/node";

import type { ModuleMap } from "./line-map";
import { mutantsOf } from "./mutants";
import { runMutants } from "./run";

const separator = Bun.argv.indexOf("--", 2);
const own = Bun.argv.slice(2, separator === -1 ? undefined : separator);
const tests = separator === -1 ? [] : Bun.argv.slice(separator + 1);
const { positionals, values } = parseArgs({
  allowPositionals: true,
  args: own,
  options: {
    cwd: { default: ".", type: "string" },
    concurrency: { default: "2", type: "string" },
    every: { default: "1", type: "string" },
    map: { default: false, type: "boolean" },
    out: { type: "string" },
  },
});

const countOf = (name: string, text: string) => {
  const count = Number(text);
  return Number.isSafeInteger(count) && count > 0
    ? count
    : panic(`--${name} takes a whole number from 1, not ${text}`);
};

// Bun names a loaded module by its real path.
const cwd = realpathSync(values.cwd);
const files = positionals.map((file) => realpathSync(path.resolve(cwd, file)));
const mutants = files.flatMap((file) =>
  mutantsOf(file, readFileSync(file, "utf-8")),
);
const { baseline, baselineMs, hits, notRun, notTried, results } =
  await runMutants({
    every: countOf("every", values.every),
    coverage: values.map,
    concurrency: countOf("concurrency", values.concurrency),
    cwd,
    mutants,
    tests,
  });

const counts = new Map<string, number>();
const catches = new Map(baseline.passed.map((id) => [id, 0]));
for (const { mutant, outcome } of results) {
  counts.set(outcome.type, (counts.get(outcome.type) ?? 0) + 1);
  if (outcome.type === "noticed") {
    for (const id of outcome.by) {
      catches.set(id, (catches.get(id) ?? 0) + 1);
    }
    continue;
  }
  const shown = (text: string) => text.replaceAll(/\s+/gu, " ").slice(0, 90);
  console.log(
    `${outcome.type}\t${repoRelativePath(cwd, mutant.file)}:${String(mutant.line)}\t${mutant.operator}\t${shown(mutant.original)}\t=> ${shown(mutant.replacement)}`,
  );
}
const idle = [...catches].filter(([, count]) => count === 0).map(([id]) => id);
console.log(
  `\n${JSON.stringify(Object.fromEntries(counts))} of ${String(results.length)}; ${String(baseline.passed.length)} tests, ${String(idle.length)} noticed nothing; unchanged run ${String(Math.round(baselineMs))} ms`,
);
if (values.out !== undefined) {
  await Bun.write(
    values.out,
    JSON.stringify(
      {
        catches: Object.fromEntries(catches),
        counts: Object.fromEntries(counts),
        idle,
        results,
      },
      null,
      2,
    ),
  );
}
if (values.map) {
  const outcomes = [
    ...results.map(({ mutant, outcome }) => ({
      ...mutant,
      outcome: outcome.type,
    })),
    ...notRun.map((mutant) => ({ ...mutant, outcome: "not-run" as const })),
    ...notTried.map((mutant) => ({ ...mutant, outcome: "not-tried" as const })),
  ];
  const root = path.resolve(import.meta.dir, "../../../..");
  const modules: Record<string, ModuleMap> = Object.fromEntries(
    files.map((file) => [
      repoRelativePath(root, file),
      {
        sha256: sha256Hex(readFileSync(file)),
        hits: Object.fromEntries(hits.get(file) ?? []),
        faults: outcomes
          .filter((fault) => fault.file === file)
          .map(({ start, end, line, original, replacement, outcome }) => ({
            start,
            end,
            line,
            original,
            replacement,
            outcome,
          })),
      },
    ]),
  );
  console.log(`MAP ${JSON.stringify(modules)}`);
}
