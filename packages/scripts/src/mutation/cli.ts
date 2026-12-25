import { panic } from "better-result";
// Plants faults in source files and lists the ones no test notices.
//
//   bun run plant-faults --cwd packages/money \
//     --out /path/report.json src/index.ts src/cents.ts [-- test-filter ...]
//
// `--every 3` plants each third fault: a sample for a large module.
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { repoRelativePath } from "@stll/portable-path";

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
    concurrency: { default: "4", type: "string" },
    every: { default: "1", type: "string" },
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
const mutants = positionals
  .flatMap((file) => {
    const absolute = realpathSync(path.resolve(cwd, file));
    return mutantsOf(absolute, readFileSync(absolute, "utf-8"));
  })
  .filter((_, index) => index % countOf("every", values.every) === 0);
const { baseline, baselineMs, results } = await runMutants({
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
  `\n${JSON.stringify(Object.fromEntries(counts))} of ${String(mutants.length)}; ${String(baseline.passed.length)} tests, ${String(idle.length)} noticed nothing; unchanged run ${String(Math.round(baselineMs))} ms`,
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
