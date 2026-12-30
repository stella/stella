import { panic, Result } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";

import { chunk as chunkItems } from "@stll/concurrency/chunk";
import {
  type Expression,
  type Node,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";
import { sha256Hex } from "@stll/sha256/bun";

import { LIVE_RELOAD_PARITY_TEST_PATHS } from "../src/tests/helpers/live-reload-parity-shards";
import { PROVIDER_REQUEST_SCHEMA_SHARD_PATHS } from "../src/tests/helpers/provider-request-schema-shards";
import { RECORDED_CONVERSATION_SUITES } from "../src/tests/helpers/recorded-conversation-suites";
import { SAVED_STATE_COMPAT_SHARD_PATHS } from "../src/tests/helpers/saved-state-compat-shards";
import rssData from "./test-peak-rss.json";

/** The ordinary DB batch stays small without paying one process per file. */
export const DB_TEST_BATCH_SIZE = 3;

/**
 * Property runs multiply the work inside each file, so each PGlite-backed
 * file gets a fresh process. PGlite's WASM allocation is retained for the
 * process lifetime even after a test closes its client.
 */
export const PROPERTY_DB_TEST_BATCH_SIZE = 1;

export const dbTestBatchSize = (propertyOnly: boolean) =>
  propertyOnly ? PROPERTY_DB_TEST_BATCH_SIZE : DB_TEST_BATCH_SIZE;

/**
 * Recorded conversation suites match transcript generation's per-suite process
 * boundary (gen-chat-transcripts.ts). The memory-heavy files below are isolated
 * by hand until the measured table records them; remove each entry once its
 * measured peak makes the planner run it alone.
 */
export const SOLO_TEST_PATHS: ReadonlySet<string> = new Set([
  ...Object.values(RECORDED_CONVERSATION_SUITES),
  // Its 25,000-row plan fixture grows PGlite's retained WASM memory; closing
  // the client cannot reclaim it, and a three-file Linux batch peaked at 2816 MB.
  "src/lib/scheduler/tasks/legislation-expression-id-backfill-plan.db.test.ts",
  // Seeds 32,000 legislation versions; a three-file batch with it peaked at
  // 2909 MB on Linux.
  "src/handlers/legislation/work-names-plan.db.test.ts",
  // Seeds court and republisher decisions and opens a second PGlite database.
  // Alone it ranged from 1496 to 1705 MB across the 1536 MB solo threshold.
  // With tool-freshness it peaked at 2590 MB against the 2560 MB cap.
  "src/scripts/link-republished-decisions-plan.db.test.ts",
  // Above 1536 MB alone in at least three of four measurements. Keep these
  // separate until their rolling peaks take over.
  "src/lib/legal-search/corpus-index-group-enrollment-store.db.test.ts",
  "src/handlers/case-law/ingestion/decision-identifier-reconciliation.db.test.ts",
  "src/lib/legal-search/corpus-index-projection-legacy-retire.db.test.ts",
  // The full-size refresh corpus retains PGlite and screening-index memory;
  // sharing with monitoring-drain peaked at 2633 MB against the 2560 MB cap.
  "src/lib/lists/sanctions/refresh-event-loop.db.test.ts",
  // Unmeasured, so planned at the fallback estimate; alone it peaked at
  // 1440 MB on Linux, and sharing with corpus-index-projection-publish-fence
  // reached 2660 MB against the 2560 MB cap.
  "src/lib/legal-search/corpus-index-projection-served-copy-legacy.db.test.ts",
  // Split from the file above; alone its 64 generated histories peaked at
  // 1190 MB on macOS.
  "src/lib/legal-search/corpus-index-projection-restore-guard.db.test.ts",
  // Split from corpus-index-projection-superseded-copy, which alone peaked at
  // 2585 MB on Linux; its 64 generated histories grow PGlite's memory too.
  "src/lib/legal-search/corpus-index-projection-superseded-restore-guard.db.test.ts",
  // Auth captures deployment config (public, auth and web addresses, rate
  // limits) once when it is built; this file sets the https public address,
  // so it owns its process.
  "src/lib/oauth-native-client-documents.db.test.ts",
  // Queue store clients keep the address they were first built with; these
  // files aim them at stores of their own, so each owns its process.
  "src/lib/document-ocr-availability-outage.test.ts",
  "src/lib/document-queues-outage.test.ts",
  // Closing the worker does not wait for the reconciliation it has begun,
  // which would run on into the next file.
  "src/lib/document-processing-worker-start.db.test.ts",
  // The citation arrival fixtures and work-obligation foreign key suite
  // together peaked at 2584 MB on Linux, above the 2560 MB DB budget.
  "src/handlers/case-law/citation-arrivals.db.test.ts",
  // Each slice of the body-resolution matrix replays its cells in a worker
  // process of its own; batching slices together would sum their wall time.
  "src/handlers/case-law/decisions/body-resolution-oracle-0.db.test.ts",
  "src/handlers/case-law/decisions/body-resolution-oracle-1.db.test.ts",
  "src/handlers/case-law/decisions/body-resolution-oracle-2.db.test.ts",
  "src/handlers/case-law/decisions/body-resolution-oracle-3.db.test.ts",
  // Each shard of the provider request schema suite runs its conversations
  // for minutes; batching shards together would sum their wall time.
  ...PROVIDER_REQUEST_SCHEMA_SHARD_PATHS,
  // Each shard of the live view suite drives whole conversations for
  // minutes; batching shards together would sum their wall time.
  ...LIVE_RELOAD_PARITY_TEST_PATHS,
  // Each shard continues its saved-state fixtures through the full send
  // path for minutes; batching shards together would sum their wall time.
  ...SAVED_STATE_COMPAT_SHARD_PATHS,
  // Owns the CIMD transport module and the AS JWKS fetch for the whole process.
  "src/lib/oauth-cimd-private-key-jwt.db.test.ts",
]);

/**
 * Move each solo file out of its composed batch into a batch of its own. The
 * files it leaves behind keep sharing their process, so no other batch
 * changes composition.
 */
export const splitSoloTests = (
  batches: readonly string[][],
  soloPaths: ReadonlySet<string>,
): string[][] =>
  batches.flatMap((batch) => {
    const shared = batch.filter((testPath) => !soloPaths.has(testPath));
    const solo = batch
      .filter((testPath) => soloPaths.has(testPath))
      .map((testPath) => [testPath]);
    return shared.length > 0 ? [shared, ...solo] : solo;
  });

// Shared batches reserve headroom for interaction between retained module graphs.
export const TEST_BATCH_RSS_HEADROOM_RATIO = 0.7;
export const UNMEASURED_TEST_RSS_RATIO = 0.4;
export const MIN_TEST_RSS_CLASS_MEASUREMENTS = 20;
export const SOLO_TEST_RSS_RATIO = 0.6;

/**
 * Solo increments do not add up for files that each boot an embedded Postgres
 * in one process: a finished file's database may still be resident when the
 * next one boots, and whether it is varies with how far the collector got.
 * On hosted runners, sitemap-shard-refresh (1248 MB alone) and
 * active-draft-context.integration (773 MB alone) peaked between 1300 MB and
 * 2571 MB together, 550 MB above the sum of their solo peaks, against a
 * 1788 MB increment estimate. Collecting right after each close did not help:
 * the forced collection's own transient raised the pair's peak from about
 * 1290 MB to as much as 1683 MB in a direct reproduction.
 *
 * Such files therefore share a process only while their summed solo peaks plus
 * this allowance stay within the class cap. 550 MB is the largest overlap
 * measured in 20 CI runs (80 API shard jobs) on 2026-11-23.
 */
export const EMBEDDED_POSTGRES_OVERLAP_ALLOWANCE_MB = 550;

export const TEST_RSS_EXECUTION_CLASS = {
  db: "db",
  ordinary: "ordinary",
} as const;
export type TestRssExecutionClass =
  (typeof TEST_RSS_EXECUTION_CLASS)[keyof typeof TEST_RSS_EXECUTION_CLASS];

export type TestRssEnvironment = {
  os: string;
  arch: string;
  bunVersion: string;
  runnerImage: string;
};
export type TestRssSource = { runId: string; job: string };
export type TestRssRun = {
  /** The commit whose test files the run measured. */
  commit: string;
  /** When the run finished measuring, as an ISO 8601 instant. */
  measuredAt: string;
};
export type TestRssFile = {
  /** File digest followed by up to two older peak/baseline pairs, newest first. */
  window?: string;
  peakMb: number;
  baselineMb: number;
  source: TestRssSource;
};
export type TestRssTable = {
  /** The latest run's; rows of an earlier run may come from an older image. */
  environment: TestRssEnvironment;
  /** Every run behind a row, by the run id in the row's source. */
  runs: Readonly<Record<string, TestRssRun>>;
  baselineMb: number;
  files: Readonly<Record<string, TestRssFile>>;
};

const rssRecord = (value: unknown, label: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    panic(`Invalid ${label}`);
  }
  return Object.fromEntries(Object.entries(value));
};
const rssPositive = (value: unknown, label: string) => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return panic(`Invalid ${label}`);
  }
  return value;
};
const rssString = (value: unknown, label: string) => {
  if (typeof value !== "string" || value.trim().length === 0) {
    return panic(`Invalid ${label}`);
  }
  return value;
};
export const readTestRssInstant = (value: unknown, label: string) => {
  if (
    typeof value !== "string" ||
    Number.isNaN(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    return panic(`Invalid ${label}`);
  }
  return value;
};
export const readTestRssSource = (value: unknown): TestRssSource => {
  const raw = rssRecord(value, "RSS source");
  return {
    runId: rssString(raw["runId"], "run id"),
    job: rssString(raw["job"], "job"),
  };
};
const TEST_RSS_COMMIT = /^[0-9a-f]{40}$/u;
export const readTestRssCommit = (value: unknown, label: string) =>
  typeof value === "string" && TEST_RSS_COMMIT.test(value)
    ? value
    : panic(`Invalid ${label}`);
export const readTestRssEnvironment = (value: unknown): TestRssEnvironment => {
  const raw = rssRecord(value, "RSS environment");
  return {
    os: rssString(raw["os"], "OS"),
    arch: rssString(raw["arch"], "architecture"),
    bunVersion: rssString(raw["bunVersion"], "Bun version"),
    runnerImage: rssString(raw["runnerImage"], "runner image"),
  };
};

export const testRssHash = (root: string, file: string) =>
  sha256Hex(readFileSync(path.join(root, file))).slice(0, 12);

export const readTestRssHash = (value: unknown) => {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string" || !/^[0-9a-f]{12}$/u.test(value)) {
    return panic("Invalid RSS file hash");
  }
  return { window: value };
};

// Store pairs on one line per file to keep the formatted table under 2 MiB.
const readWindow = (value: unknown, file: string) => {
  if (value === undefined) {
    return {};
  }
  if (typeof value !== "string") {
    return panic(`Invalid RSS history for ${file}`);
  }
  const [hash, ...pairs] = value.split(":");
  readTestRssHash(hash);
  if (
    pairs.length > 2 ||
    pairs.some((pair) => !/^\d+(?:\.\d+)?\/\d+(?:\.\d+)?$/u.test(pair))
  ) {
    return panic(`Invalid RSS history for ${file}`);
  }
  return { window: value };
};

// A high baseline and a high increment can come from different shards.
export const rssWindow = (row: TestRssFile) => {
  let { peakMb, baselineMb } = row;
  let incrementalMb = Math.max(0, peakMb - baselineMb);
  for (const pair of row.window?.split(":").slice(1) ?? []) {
    const [peak, baseline] = pair.split("/");
    const olderPeak = rssPositive(Number(peak), "prior RSS peak");
    const olderBaseline = rssPositive(Number(baseline), "prior RSS baseline");
    peakMb = Math.max(peakMb, olderPeak);
    baselineMb = Math.max(baselineMb, olderBaseline);
    incrementalMb = Math.max(incrementalMb, olderPeak - olderBaseline);
  }
  return { peakMb, baselineMb, incrementalMb };
};

export const readTestRssTable = (value: unknown): TestRssTable => {
  const raw = rssRecord(value, "RSS table");
  const files = rssRecord(raw["files"], "RSS files");
  const baselineMb = rssPositive(raw["baselineMb"], "RSS baseline");
  const runs = Object.fromEntries(
    Object.entries(rssRecord(raw["runs"], "RSS runs")).map(
      ([runId, entry]): [string, TestRssRun] => {
        const run = rssRecord(entry, `RSS run ${runId}`);
        return [
          runId,
          {
            commit: readTestRssCommit(run["commit"], `commit of run ${runId}`),
            measuredAt: readTestRssInstant(
              run["measuredAt"],
              `measurement time of run ${runId}`,
            ),
          },
        ];
      },
    ),
  );
  const measured = Object.fromEntries(
    Object.entries(files).map(([file, observation]): [string, TestRssFile] => {
      const row = rssRecord(observation, `RSS row ${file}`);
      const fileBaseline = rssPositive(
        row["baselineMb"],
        `RSS baseline for ${file}`,
      );
      const measuredRow = {
        peakMb: rssPositive(row["peakMb"], `peak RSS for ${file}`),
        baselineMb: fileBaseline,
        source: readTestRssSource(row["source"]),
        ...readWindow(row["window"], file),
      };
      if (rssWindow(measuredRow).baselineMb > baselineMb) {
        panic(`Table baseline is below the measured baseline for ${file}`);
      }
      const { source } = measuredRow;
      if (runs[source.runId] === undefined) {
        panic(`The table does not name run ${source.runId} behind ${file}`);
      }
      return [file, measuredRow];
    }),
  );
  return {
    environment: readTestRssEnvironment(raw["environment"]),
    runs,
    baselineMb,
    files: measured,
  };
};

/** The committed table is consumed only through this planner boundary. */
export const measuredTestRssTable = () => readTestRssTable(rssData);
/** When the run behind the table's oldest rows finished measuring. */
export const testRssTableMeasuredAt = ({ runs }: Pick<TestRssTable, "runs">) =>
  Object.values(runs)
    .map(({ measuredAt }) => measuredAt)
    .toSorted((left, right) => Date.parse(left) - Date.parse(right))
    .at(0) ?? panic("The API test memory table names no run");
export const TEST_RSS_TABLE_MAX_AGE_DAYS = 14;
const DAY_MS = 86_400_000;

/**
 * The weekly sweep opens a refresh pull request; an annotation in every
 * API test run keeps an unmerged or failed refresh from going unnoticed. It
 * never fails the run: stale weights only cost batch packing, and the runtime
 * memory caps stay authoritative.
 */
export const staleTestRssTableAnnotation = (measuredAt: string, now: Date) => {
  const ageDays = Math.floor((now.getTime() - Date.parse(measuredAt)) / DAY_MS);
  if (ageDays <= TEST_RSS_TABLE_MAX_AGE_DAYS) {
    return undefined;
  }
  return (
    "::warning title=API test memory profile is stale::" +
    `apps/api/scripts/test-peak-rss.json was measured ${ageDays} days ago ` +
    `(${measuredAt}), more than ${TEST_RSS_TABLE_MAX_AGE_DAYS}; merge the open ` +
    "refresh pull request or rerun the API test memory workflow " +
    "(docs/test-memory.md)"
  );
};

const fallbackUnmeasuredTestPeakRss = (budgetMb: number) =>
  Math.ceil(
    budgetMb * TEST_BATCH_RSS_HEADROOM_RATIO * UNMEASURED_TEST_RSS_RATIO,
  );

type UnmeasuredTestPeakRssOptions = {
  file: string;
  rssTable: TestRssTable;
  dbTestPaths: ReadonlySet<string>;
  budgetMb: number;
};
type ClassPeakRss = Record<TestRssExecutionClass, number | undefined>;

// One nearest-rank 95th percentile per class, computed once per table and
// class split: planning weighs every unmeasured file against the same values.
const classPeakRssCache = new WeakMap<
  TestRssTable,
  WeakMap<ReadonlySet<string>, ClassPeakRss>
>();

const percentile95 = (increments: number[]) => {
  if (increments.length < MIN_TEST_RSS_CLASS_MEASUREMENTS) {
    return undefined;
  }
  const sorted = increments.toSorted((left, right) => left - right);
  return sorted.at(Math.ceil(sorted.length * 0.95) - 1);
};

const classPeakRss = (
  rssTable: TestRssTable,
  dbTestPaths: ReadonlySet<string>,
): ClassPeakRss => {
  const byTable = classPeakRssCache.get(rssTable) ?? new WeakMap();
  classPeakRssCache.set(rssTable, byTable);
  const cached = byTable.get(dbTestPaths);
  if (cached !== undefined) {
    return cached;
  }
  const db: number[] = [];
  const ordinary: number[] = [];
  for (const [file, observation] of Object.entries(rssTable.files)) {
    const increment = rssWindow(observation).incrementalMb;
    (dbTestPaths.has(file) ? db : ordinary).push(increment);
  }
  const computed: ClassPeakRss = {
    [TEST_RSS_EXECUTION_CLASS.db]: percentile95(db),
    [TEST_RSS_EXECUTION_CLASS.ordinary]: percentile95(ordinary),
  };
  byTable.set(dbTestPaths, computed);
  return computed;
};

export const unmeasuredTestPeakRss = ({
  file,
  rssTable,
  dbTestPaths,
  budgetMb,
}: UnmeasuredTestPeakRssOptions) => {
  const executionClass = dbTestPaths.has(file)
    ? TEST_RSS_EXECUTION_CLASS.db
    : TEST_RSS_EXECUTION_CLASS.ordinary;
  return (
    classPeakRss(rssTable, dbTestPaths)[executionClass] ??
    fallbackUnmeasuredTestPeakRss(budgetMb)
  );
};

type RssFileWeightOptions = UnmeasuredTestPeakRssOptions;
const rssFileWeight = ({
  file,
  rssTable,
  budgetMb,
  dbTestPaths,
}: RssFileWeightOptions) => {
  const observation = rssTable.files[file];
  if (observation === undefined) {
    const incrementalMb = unmeasuredTestPeakRss({
      file,
      rssTable,
      dbTestPaths,
      budgetMb,
    });
    return {
      type: "unmeasured",
      peakMb: rssTable.baselineMb + incrementalMb,
      incrementalMb,
    } as const;
  }
  return {
    type: "measured",
    ...rssWindow(observation),
  } as const;
};

type BatchPeakRssOptions = {
  files: readonly string[];
  rssTable: TestRssTable;
  budgetMb: number;
  /** Files the runner executes in its db class; their estimate differs. */
  dbTestPaths: ReadonlySet<string>;
};
export const batchPeakRss = ({
  files,
  rssTable,
  budgetMb,
  dbTestPaths,
}: BatchPeakRssOptions) => {
  let peakMb = rssTable.baselineMb;
  for (const file of files) {
    peakMb += rssFileWeight({
      file,
      rssTable,
      budgetMb,
      dbTestPaths,
    }).incrementalMb;
  }
  return peakMb;
};

type SplitMemoryBoundedBatchesOptions = {
  batches: readonly string[][];
  rssTable?: TestRssTable;
  /** Hard execution-class cap; shared composition additionally reserves headroom. */
  budgetMb: number;
  /** Files the runner executes in its db class; their estimate differs. */
  dbTestPaths: ReadonlySet<string>;
};

/** Split existing batches without introducing new process neighbours. */
export const splitMemoryBoundedBatches = ({
  batches,
  rssTable = measuredTestRssTable(),
  budgetMb,
  dbTestPaths,
}: SplitMemoryBoundedBatchesOptions): string[][] => {
  if (!Number.isFinite(budgetMb) || budgetMb <= 0) {
    panic("test batch memory budget must be positive and finite");
  }
  const compositionBudgetMb = budgetMb * TEST_BATCH_RSS_HEADROOM_RATIO;
  const result: string[][] = [];
  for (const batch of batches) {
    let current: string[] = [];
    let totalMb = rssTable.baselineMb;
    let embeddedPostgresPeakMb = 0;
    const flush = () => {
      result.push(current);
      current = [];
      totalMb = rssTable.baselineMb;
      embeddedPostgresPeakMb = 0;
    };
    for (const file of batch) {
      const weight = rssFileWeight({
        file,
        rssTable,
        budgetMb,
        dbTestPaths,
      });
      if (
        !Number.isFinite(weight.peakMb) ||
        weight.peakMb <= 0 ||
        !Number.isFinite(weight.incrementalMb) ||
        weight.incrementalMb < 0
      ) {
        panic(`Invalid peak RSS for ${file}`);
      }
      const singletonPeak = rssTable.baselineMb + weight.incrementalMb;
      if (singletonPeak > budgetMb) {
        panic(
          `Cannot plan API test batch [${batch.join(", ")}]: ${file} requires ${singletonPeak} MB, class budget ${budgetMb} MB`,
        );
      }
      if (
        weight.type === "measured" &&
        singletonPeak >= budgetMb * SOLO_TEST_RSS_RATIO
      ) {
        if (current.length > 0) {
          flush();
        }
        result.push([file]);
        continue;
      }
      const bootsEmbeddedPostgres = dbTestPaths.has(file);
      if (
        current.length > 0 &&
        (totalMb + weight.incrementalMb > compositionBudgetMb ||
          (bootsEmbeddedPostgres &&
            embeddedPostgresPeakMb > 0 &&
            embeddedPostgresPeakMb +
              weight.peakMb +
              EMBEDDED_POSTGRES_OVERLAP_ALLOWANCE_MB >
              budgetMb))
      ) {
        flush();
      }
      current.push(file);
      totalMb += weight.incrementalMb;
      if (bootsEmbeddedPostgres) {
        embeddedPostgresPeakMb += weight.peakMb;
      }
    }
    if (current.length > 0) {
      result.push(current);
    }
  }
  for (const batch of result) {
    const peak = batchPeakRss({
      files: batch,
      rssTable,
      budgetMb,
      dbTestPaths,
    });
    if (peak > budgetMb) {
      panic(
        `Cannot plan API test batch [${batch.join(", ")}]: requires ${peak} MB, class budget ${budgetMb} MB`,
      );
    }
  }
  return result;
};

/**
 * What a batch's embedded-Postgres files may hold together: their summed solo
 * peaks plus the measured overlap allowance. Zero for at most one such file,
 * which its solo measurement already covers.
 */
export const embeddedPostgresOverlapPeakRss = ({
  files,
  rssTable,
  budgetMb,
  dbTestPaths,
}: BatchPeakRssOptions) => {
  const embedded = files.filter((file) => dbTestPaths.has(file));
  if (embedded.length < 2) {
    return 0;
  }
  let peakMb = EMBEDDED_POSTGRES_OVERLAP_ALLOWANCE_MB;
  for (const file of embedded) {
    peakMb += rssFileWeight({ file, rssTable, budgetMb, dbTestPaths }).peakMb;
  }
  return peakMb;
};

export type TestRssMeasurement = {
  file: string;
  peakMb: number;
  exitCode: number;
};
export type TestRssShard = { index: number; count: number };
export const TEST_RSS_RECEIPT_VERSION = 4;
type TestRssArtifactOptions = {
  measurements: readonly TestRssMeasurement[];
  /** When the shard finished measuring; the refreshed table keeps the latest. */
  measuredAt: string;
  baselineMb: number;
  environment: TestRssEnvironment;
  source: TestRssSource;
  /** The commit whose test files were measured. */
  commit: string;
  shard: TestRssShard;
  /** What the shard set out to measure, so a refresh can name what it did not reach. */
  plannedFiles: readonly string[];
};
export const testRssArtifact = ({
  measurements,
  measuredAt,
  baselineMb,
  environment,
  source,
  commit,
  shard,
  plannedFiles,
}: TestRssArtifactOptions) =>
  `${JSON.stringify({ version: TEST_RSS_RECEIPT_VERSION, environment, source, commit, measuredAt, shard, plannedFiles, baselineMb, measurements: measurements.map((row) => ({ ...row, hash: testRssHash(path.resolve(import.meta.dirname, ".."), row.file) })) }, null, 2)}\n`;

export const parseRssMeasurementArguments = (arguments_: readonly string[]) => {
  const index = arguments_.indexOf("--measure-rss");
  if (index === -1) {
    return { mode: "batched", arguments: [...arguments_] } as const;
  }
  const outputPath = arguments_.at(index + 1);
  if (
    outputPath === undefined ||
    outputPath.startsWith("-") ||
    outputPath.length === 0 ||
    arguments_.lastIndexOf("--measure-rss") !== index ||
    arguments_.includes("--property")
  ) {
    panic(
      "Usage: --measure-rss <artifact.json> (full per-file measurement; no --property)",
    );
  }
  const remaining = arguments_.filter(
    (_, position) => position !== index && position !== index + 1,
  );
  const takeOption = (flag: string, fallback: string) => {
    const position = remaining.indexOf(flag);
    if (position === -1) {
      return fallback;
    }
    const value = remaining.at(position + 1);
    if (
      value === undefined ||
      value.startsWith("-") ||
      remaining.lastIndexOf(flag) !== position
    ) {
      return panic(`Missing or repeated ${flag}`);
    }
    remaining.splice(position, 2);
    return value;
  };
  const runnerImage = rssString(
    takeOption("--measure-rss-image", "local"),
    "runner image",
  );
  const source = readTestRssSource(
    Result.try((): unknown =>
      JSON.parse(
        takeOption("--measure-rss-source", '{"runId":"local","job":"local"}'),
      ),
    ).unwrapOr(undefined) ??
      panic("--measure-rss-source must be a JSON object"),
  );
  // A refresh refuses a receipt without a commit, so a local one stays local.
  const commit = takeOption("--measure-rss-commit", "local");
  return {
    mode: "measure-rss",
    outputPath,
    source,
    commit,
    environment: {
      os: process.platform,
      arch: process.arch,
      bunVersion: Bun.version,
      runnerImage,
    },
    arguments: remaining,
  } as const;
};

export const TEST_BATCH_KIND = {
  db: "db",
  heavyLogic: "heavy-logic",
  heavyDb: "heavy-db",
  moduleMock: "module-mock",
  regular: "regular",
} as const;

export type TestBatchKind =
  (typeof TEST_BATCH_KIND)[keyof typeof TEST_BATCH_KIND];

type ClassifyTestBatchOptions = {
  dbBacked: boolean;
  heavyLogic: boolean;
  heavyDb: boolean;
  installsModuleMock: boolean;
  propertyOnly: boolean;
};

/**
 * Heavy DB markers require a DB-backed file and exclude heavy logic markers.
 * Heavy DB isolation takes precedence over mocks and property mode: a singleton
 * process satisfies all three constraints. Property DB isolation
 * takes precedence over module-mock batching because either class may retain
 * process-wide state, while a singleton process satisfies both constraints.
 */
export const classifyTestBatch = ({
  dbBacked,
  heavyDb,
  heavyLogic,
  installsModuleMock,
  propertyOnly,
}: ClassifyTestBatchOptions) => {
  if (heavyDb) {
    if (!dbBacked || heavyLogic) {
      panic("Heavy DB tests must be DB-backed and cannot also be heavy logic");
    }
    return TEST_BATCH_KIND.heavyDb;
  }
  if (propertyOnly && dbBacked) {
    return TEST_BATCH_KIND.db;
  }
  if (installsModuleMock) {
    return TEST_BATCH_KIND.moduleMock;
  }
  if (dbBacked) {
    return TEST_BATCH_KIND.db;
  }
  if (heavyLogic) {
    return TEST_BATCH_KIND.heavyLogic;
  }
  return TEST_BATCH_KIND.regular;
};

/** Split files exactly as the runner will execute them. */
export const composeTestBatches = (
  testFiles: readonly string[],
  batchSize: number,
): string[][] => {
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    panic("test batch size must be a positive integer");
  }

  // Oversized integer widths still produce one batch, as before; array lengths
  // fit within the owner's safe-integer cursor contract.
  return chunkItems(testFiles, Math.min(batchSize, Number.MAX_SAFE_INTEGER));
};

const DB_TEST_MARKERS = [
  "tests/security/rls-helpers",
  "tests/security/rls-fixture",
  "tests/security/test-utils",
  "tests/pglite-schema",
  "@/api/db/root",
  "@/api/db/scoped",
  "pglite",
] as const;
const DB_TEST_PATH_RE = /\.(?:integration|db)\.test\.tsx?$/u;

const isProcessEnvExpression = (expression: Node): boolean =>
  expression.type === "MemberExpression" &&
  !expression.computed &&
  expression.object.type === "Identifier" &&
  expression.object.name === "process" &&
  expression.property.type === "Identifier" &&
  expression.property.name === "env";

const isProcessEnvMember = (expression: Node): boolean =>
  expression.type === "MemberExpression" &&
  isProcessEnvExpression(expression.object);

// Methods, accessors and constructors hold their body in a FunctionExpression.
const isDeferredFunction = (node: Node): boolean =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression" ||
  node.type === "MethodDefinition";

const unwrapParentheses = (expression: Expression): Expression =>
  expression.type === "ParenthesizedExpression"
    ? unwrapParentheses(expression.expression)
    : expression;

const immediatelyInvokedBody = (node: Node): Node | null => {
  if (node.type !== "CallExpression" || node.callee.type === "Super") {
    return null;
  }
  const callee = unwrapParentheses(node.callee);
  return callee.type === "ArrowFunctionExpression" ||
    callee.type === "FunctionExpression"
    ? callee.body
    : null;
};

const hasEvaluatedProcessEnvMutation = (root: Node): boolean => {
  let found = false;
  walk(root, (node) => {
    if (found) {
      return "skip-children";
    }
    const invokedBody = immediatelyInvokedBody(node);
    if (invokedBody !== null && hasEvaluatedProcessEnvMutation(invokedBody)) {
      found = true;
      return "skip-children";
    }
    if (isDeferredFunction(node)) {
      return "skip-children";
    }
    if (node.type === "AssignmentExpression" && isProcessEnvMember(node.left)) {
      found = true;
      return "skip-children";
    }
    return undefined;
  });
  return found;
};

/**
 * Module-scope environment writes must run in a fresh process. Bun's module
 * cache survives between files in a shared batch, so setting an env value
 * after another file imported its reader cannot change the cached contract.
 */
export const hasModuleScopeProcessEnvMutation = (
  testPath: string,
  source: string,
): boolean =>
  hasEvaluatedProcessEnvMutation(parseSource(testPath, source).program);

/** Detect tests that create or acquire the embedded PGlite database. */
export const isDbTest = (testPath: string, source: string) => {
  if (DB_TEST_PATH_RE.test(testPath)) {
    return true;
  }
  return parseSource(testPath, source).program.body.some(
    (statement) =>
      statement.type === "ImportDeclaration" &&
      // A bare or empty value import runs the module; a type-only
      // declaration, empty or not, and an import of only types do not.
      statement.importKind !== "type" &&
      (statement.specifiers.length === 0 ||
        statement.specifiers.some(
          (specifier) =>
            specifier.type !== "ImportSpecifier" ||
            specifier.importKind !== "type",
        )) &&
      DB_TEST_MARKERS.some((marker) => statement.source.value.includes(marker)),
  );
};
