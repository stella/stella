import { panic, Result } from "better-result";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";

import { listApiTestPaths } from "./api-test-plan";
import { testProcessBudgets } from "./test-process-supervisor";
import {
  medianSeconds,
  readDurationWeights,
  readTimingArtifact,
  TEST_DURATION_HISTORY_LIMIT,
  TEST_DURATION_SOURCE,
} from "./test-timings";

/**
 * Each artifact adds one sample per file to a bounded history and the weight
 * is the median, so one slow run cannot inflate a shard plan. Output order is
 * canonical.
 */
export const refreshedTestDurations = (
  liveFiles: readonly string[],
  base: string | undefined,
  artifacts: readonly string[],
) => {
  const live = new Set(liveFiles);
  // An unreadable base (for example an older cache schema) must not block
  // every later refresh; fresh measurements rebuild the weights.
  const previous =
    base === undefined
      ? {}
      : Result.try(() => readDurationWeights(JSON.parse(base))).unwrapOr(
          undefined,
        );
  if (previous === undefined) {
    console.log("::notice::Ignoring unreadable previous API test durations");
  }
  const refreshed = new Map<string, number[]>(
    Object.entries(previous ?? {}).map(([file, { seconds, history }]) => [
      file,
      history ?? [seconds],
    ]),
  );
  for (const artifact of artifacts) {
    for (const [file, seconds] of Object.entries(
      readTimingArtifact(artifact),
    )) {
      refreshed.set(
        file,
        [...(refreshed.get(file) ?? []), seconds].slice(
          -TEST_DURATION_HISTORY_LIMIT,
        ),
      );
    }
  }
  return Object.fromEntries(
    Array.from(refreshed)
      .filter(([file]) => live.has(file))
      .map(([file, history]) => [
        file,
        {
          seconds: medianSeconds(history),
          source: TEST_DURATION_SOURCE.measured,
          history,
        },
      ]),
  );
};

export const serializeTestDurations = (
  weights: ReturnType<typeof readDurationWeights>,
) =>
  `${JSON.stringify(
    Object.fromEntries(
      Object.entries(weights)
        .toSorted(([a], [b]) => compareCodeUnit(a, b))
        .map(([file, { seconds, source, history }]) => [
          file,
          {
            seconds: Number(seconds.toFixed(6)),
            source,
            ...(history === undefined
              ? {}
              : {
                  history: history.map((sample) => Number(sample.toFixed(6))),
                }),
          },
        ]),
    ),
    null,
    2,
  )}\n`;

/**
 * The share of the runner's per-process wall-clock budget one test file's
 * recorded duration may take. A file past it has too little room left to
 * grow before the runner stops its process (exit 124): split it, as the
 * saved-state compatibility suite is split
 * (`src/tests/helpers/saved-state-compat-shards.ts`).
 */
const TEST_FILE_PROCESS_BUDGET_SHARE = 0.5;

/**
 * Files past `TEST_FILE_PROCESS_BUDGET_SHARE` of `processBudgetSeconds`,
 * slowest first. The recorded median and the latest run must both be past it:
 * one slow run does not name a file, and earlier slow runs do not keep naming
 * a file made faster since.
 */
export const filesNearTheProcessBudget = (
  weights: ReturnType<typeof readDurationWeights>,
  processBudgetSeconds: number,
) =>
  Object.entries(weights)
    .filter(
      ([, { seconds, history }]) =>
        Math.min(seconds, history?.at(-1) ?? seconds) >
        processBudgetSeconds * TEST_FILE_PROCESS_BUDGET_SHARE,
    )
    .map(([file, { seconds }]) => ({ file, seconds }))
    .toSorted(
      (a, b) => b.seconds - a.seconds || compareCodeUnit(a.file, b.file),
    );

const checkDurations = (durationsPath: string) => {
  const processBudgetSeconds =
    testProcessBudgets(process.env).childTimeoutMs / 1000;
  const slow = filesNearTheProcessBudget(
    readDurationWeights(JSON.parse(readFileSync(durationsPath, "utf-8"))),
    processBudgetSeconds,
  );
  for (const { file, seconds } of slow) {
    console.log(
      `::error file=apps/api/${file}::${file} takes ${seconds.toFixed(0)}s (median of its recorded runs), over ${String(TEST_FILE_PROCESS_BUDGET_SHARE * 100)}% of the ${processBudgetSeconds.toFixed(0)}s each API test process may run. Split it into several test files.`,
    );
  }
  if (slow.length > 0) {
    process.exit(1);
  }
  console.log(
    `Every API test file stays within ${String(TEST_FILE_PROCESS_BUDGET_SHARE * 100)}% of the ${processBudgetSeconds.toFixed(0)}s process budget`,
  );
};

if (import.meta.main && process.argv[2] === "--within-process-budget") {
  checkDurations(
    process.argv[3] ??
      panic(
        "Usage: bun apps/api/scripts/refresh-test-durations.ts --within-process-budget <durations.json>",
      ),
  );
} else if (import.meta.main) {
  const [mode, destination, baseFlag, basePath, ...inputs] =
    process.argv.slice(2);
  if (
    mode !== "--write" ||
    destination === undefined ||
    baseFlag !== "--base" ||
    basePath === undefined ||
    inputs.length === 0
  ) {
    panic(
      "Usage: bun apps/api/scripts/refresh-test-durations.ts --write <destination.json> --base <base.json|missing> <timings.json|directory>...",
    );
  }
  const artifacts = inputs.flatMap((input) =>
    input.endsWith(".json")
      ? [input]
      : readdirSync(input)
          .filter((file) => file.endsWith(".json"))
          .map((file) => path.join(input, file))
          .toSorted(
            (a, b) =>
              statSync(a).mtimeMs - statSync(b).mtimeMs ||
              compareCodeUnit(a, b),
          ),
  );
  const durations = refreshedTestDurations(
    listApiTestPaths(path.resolve(import.meta.dir, "..")),
    basePath === "missing" ? undefined : readFileSync(basePath, "utf-8"),
    artifacts.map((file) => readFileSync(file, "utf-8")),
  );
  writeFileSync(destination, serializeTestDurations(durations));
  console.log(
    `Aggregated API test durations from ${artifacts.length} artifacts`,
  );
}
