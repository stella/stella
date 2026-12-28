/**
 * `bun run search:score`: the case-law search scorecard against its committed
 * baseline. Every call shape runs on the request work fixture with the
 * planted-answer engine; the run prints `shape | stage | base | branch |
 * delta | verdict` for every row that is not unchanged, writes the
 * machine-readable result to `--output <dir>`, and exits non-zero on any
 * failing row (`score-judge.ts`).
 *
 *   --write           re-anchor the baseline at this run (owner-reviewed)
 *   --only <prefix>   score only the shapes whose key starts with it
 *   --output <dir>    write search-score.json there
 *
 * Needs DATABASE_URL naming a migrated test database, as `test:perf` does.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import * as v from "valibot";

import { childExitStatus } from "@stll/scripts/src/child-exit-status";

import { samePage } from "@/api/tests/query-perf/score-judge";
import { searchScoreBaselineSchema } from "@/api/tests/query-perf/search-score-judge";

import { API_TEST_PRELOADS } from "./test-preloads";

const BASELINE_PATH = path.resolve(
  import.meta.dir,
  "../src/tests/query-perf/search-score.baseline.json",
);

const { values } = parseArgs({
  options: {
    write: { type: "boolean", default: false },
    only: { type: "string" },
    output: { type: "string" },
  },
});

if (process.env["DATABASE_URL"] === undefined) {
  process.stderr.write(
    "search:score needs DATABASE_URL naming a migrated test database.\n",
  );
  process.exit(1);
}
if (values.write && values.only !== undefined) {
  process.stderr.write("Write the baseline from a run of every shape.\n");
  process.exit(1);
}

const output =
  values.output === undefined
    ? mkdtempSync(path.join(tmpdir(), "search-score-"))
    : path.resolve(values.output);

const child = Bun.spawn(
  [
    "bun",
    "test",
    "--max-concurrency=1",
    "--preload",
    API_TEST_PRELOADS.environment,
    "--preload",
    API_TEST_PRELOADS.requestWorkEnvironment,
    "src/tests/query-perf/search-score.test.ts",
  ],
  {
    cwd: path.resolve(import.meta.dir, ".."),
    env: {
      // A test run, as `bun test` opens one for the other suites.
      NODE_ENV: "test",
      STELLA_LOCAL_DEV: "1",
      ...process.env,
      STELLA_RUN_QUERY_PERF_TESTS: "true",
      SEARCH_SCORE_OUTPUT: output,
      ...(values.only === undefined ? {} : { SEARCH_SCORE_ONLY: values.only }),
    },
    stdio: ["inherit", "inherit", "inherit"],
  },
);
await child.exited;

if (values.write) {
  // The run judged against the old baseline; its measurements become the new one.
  const result: unknown = JSON.parse(
    readFileSync(path.join(output, "search-score.json"), "utf-8"),
  );
  if (typeof result !== "object" || result === null || !("shapes" in result)) {
    process.stderr.write("search:score wrote no measurements.\n");
    process.exit(1);
  }
  const measured = v.parse(searchScoreBaselineSchema, {
    version: 1,
    shapes: result.shapes,
  });
  const previous = v.parse(
    searchScoreBaselineSchema,
    JSON.parse(readFileSync(BASELINE_PATH, "utf-8")),
  );
  // A page the run kept keeps the reason it was pinned for; a changed page
  // drops it, and its new reason is written with the review.
  const shapes = Object.fromEntries(
    Object.entries(measured.shapes).map(([shape, measurement]) => {
      const kept = previous.shapes[shape];
      return [
        shape,
        kept?.reason !== undefined && samePage(kept.page, measurement.page)
          ? { ...measurement, reason: kept.reason }
          : measurement,
      ];
    }),
  );
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify({ version: 1, shapes }, null, 2)}\n`,
  );
  process.stdout.write(`Baseline written: ${BASELINE_PATH}\n`);
} else {
  process.exitCode = childExitStatus(child);
}
