import path from "node:path";

import { isolateSharedTableDdlTests } from "./postgres-test-plan";
import { runGatedTests, runTestBatches } from "./run-gated-tests";

/**
 * Measures the public read surfaces on the search production serves, the
 * corpus index, which the shared test preload switches off; it runs in a
 * process of its own with the preload that switches it back on.
 */
const REQUEST_WORK_FILE = "src/tests/query-perf/request-work.test.ts";
/** The search scorecard measures the same search path. */
const SEARCH_SCORE_FILE = "src/tests/query-perf/search-score.test.ts";
/** Engine requests per first page by caller, on the same path. */
const SEARCH_SCORE_CALLERS_FILE =
  "src/tests/query-perf/search-score-callers.test.ts";
/** Search call timing (`SEARCH_TIMING=true`) times the same search path. */
const SEARCH_TIMING_FILE = "src/tests/query-perf/search-timing.test.ts";
const CORPUS_INDEX_FILES: ReadonlySet<string> = new Set([
  REQUEST_WORK_FILE,
  SEARCH_SCORE_FILE,
  SEARCH_SCORE_CALLERS_FILE,
  SEARCH_TIMING_FILE,
]);

const SHARD_1_ONLY_FILES = new Set([
  "src/tests/query-perf/redaction-tombstones.test.ts",
  REQUEST_WORK_FILE,
  SEARCH_SCORE_CALLERS_FILE,
  "src/tests/query-perf/global-search-score.test.ts",
]);
// This file partitions its cases internally and runs on both shards.
const SHARED_SHARDED_FILE = "src/tests/query-perf/query-perf.test.ts";

const rawShard = process.env["QUERY_PERF_SHARD"]?.trim();
if (
  rawShard !== undefined &&
  rawShard !== "" &&
  rawShard !== "1" &&
  rawShard !== "2"
) {
  console.error(`Invalid QUERY_PERF_SHARD=${rawShard}; expected "1" or "2".`);
  process.exitCode = 1;
} else {
  const shard = rawShard === "1" || rawShard === "2" ? rawShard : undefined;
  process.exitCode = await runGatedTests({
    script: "test:perf",
    runTestFiles: async ({ bunArguments, files, gate, gateValue, network }) => {
      let firstFailure = 0;
      for (const { batches, preload } of [
        {
          batches: isolateSharedTableDdlTests(
            files.filter((file) => !CORPUS_INDEX_FILES.has(file)),
          ),
          preload: undefined,
        },
        {
          batches: files
            .filter((file) => CORPUS_INDEX_FILES.has(file))
            .map((file) => [file]),
          preload: "requestWorkEnvironment" as const,
        },
      ]) {
        if (batches.every((batch) => batch.length === 0)) {
          continue;
        }
        const status = await runTestBatches({
          batches: batches.filter((batch) => batch.length > 0),
          bunArguments,
          cwd: path.resolve(import.meta.dir, ".."),
          gate,
          gateValue,
          network,
          preload,
        });
        if (firstFailure === 0) {
          firstFailure = status;
        }
      }
      return firstFailure;
    },
    ...(shard === undefined
      ? {}
      : {
          shardTestFiles: (testFiles) =>
            testFiles.filter((file) => {
              if (file === SHARED_SHARDED_FILE) {
                return true;
              }
              return shard === "1"
                ? SHARD_1_ONLY_FILES.has(file)
                : !SHARD_1_ONLY_FILES.has(file);
            }),
        }),
  });
}
