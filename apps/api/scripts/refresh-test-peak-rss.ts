#!/usr/bin/env bun
import { Result, TaggedError } from "better-result";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { maxOf } from "@stll/collections";
import { printError } from "@stll/errors";

import { listApiTestPaths, planApiTestBatches } from "./api-test-plan";
import {
  measuredTestRssTable,
  readTestRssCommit,
  readTestRssEnvironment,
  readTestRssHash,
  readTestRssInstant,
  readTestRssSource,
  readTestRssTable,
  rssWindow,
  TEST_RSS_RECEIPT_VERSION,
  type TestRssEnvironment,
  type TestRssFile,
  testRssHash,
  type TestRssShard,
  type TestRssSource,
  type TestRssTable,
} from "./test-batch-plan";

class PeakRssRefreshError extends TaggedError("PeakRssRefreshError")<{
  message: string;
}> {}

const reject: (message: string) => never = (message) => {
  throw new PeakRssRefreshError({ message });
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const positiveFinite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const positiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const safeTestPath = (file: string) =>
  file.length > 0 &&
  !file.includes("\\") &&
  !/\p{Cc}/u.test(file) &&
  !path.posix.isAbsolute(file) &&
  !path.win32.isAbsolute(file) &&
  !/^[a-z]:/iu.test(file) &&
  file.split("/").every((part) => part !== "" && part !== "." && part !== "..");

type ParseMeasurementOptions = {
  value: unknown;
  receipt: string;
  baselineMb: number;
  source: TestRssSource;
};

const parseMeasurement = ({
  value,
  receipt,
  baselineMb,
  source,
}: ParseMeasurementOptions) => {
  if (!isRecord(value)) {
    reject(`Invalid measurement in ${receipt}`);
  }
  const file = value["file"];
  const peakMb = value["peakMb"];
  if (typeof file !== "string" || !safeTestPath(file)) {
    reject(`Unsafe test path in ${receipt}`);
  }
  if (!positiveFinite(peakMb)) {
    reject(`Invalid peak RSS for ${file}`);
  }
  const exitCode = value["exitCode"];
  if (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) {
    reject(`Invalid exit code for ${file}`);
  }
  // A failed test's peak says nothing about the passing run it plans for.
  return {
    file,
    passed: exitCode === 0,
    row: { peakMb, baselineMb, source, ...readTestRssHash(value["hash"]) },
  };
};

const parseShard = (value: unknown, receipt: string): TestRssShard => {
  if (
    !isRecord(value) ||
    !positiveInteger(value["index"]) ||
    !positiveInteger(value["count"]) ||
    value["index"] > value["count"]
  ) {
    return reject(`Invalid shard in ${receipt}`);
  }
  return { index: value["index"], count: value["count"] };
};

const parsePlannedFiles = (value: unknown, receipt: string): string[] => {
  if (!Array.isArray(value) || value.length === 0) {
    return reject(`Invalid planned files in ${receipt}`);
  }
  const planned = value.map((file: unknown) =>
    typeof file === "string" && safeTestPath(file)
      ? file
      : reject(`Unsafe test path in ${receipt}`),
  );
  if (new Set(planned).size !== planned.length) {
    reject(`Duplicate planned file in ${receipt}`);
  }
  return planned;
};

type ParseReceiptOptions = {
  artifactDirectory: string;
  receipt: string;
  expectedEnvironment: TestRssEnvironment | undefined;
};

const parseReceipt = ({
  artifactDirectory,
  receipt,
  expectedEnvironment,
}: ParseReceiptOptions) => {
  const parsed = Result.try((): unknown =>
    JSON.parse(readFileSync(path.join(artifactDirectory, receipt), "utf-8")),
  );
  if (parsed.isErr()) {
    reject(`Invalid JSON receipt: ${receipt}`);
  }
  const payload = parsed.value;
  if (
    !isRecord(payload) ||
    payload["version"] !== TEST_RSS_RECEIPT_VERSION ||
    !Array.isArray(payload["measurements"])
  ) {
    reject(`Invalid measurement receipt: ${receipt}`);
  }
  const environment = readTestRssEnvironment(payload["environment"]);
  const source = readTestRssSource(payload["source"]);
  const measuredAt = readTestRssInstant(
    payload["measuredAt"],
    `measurement time in ${receipt}`,
  );
  const commit = readTestRssCommit(payload["commit"], `commit in ${receipt}`);
  const shard = parseShard(payload["shard"], receipt);
  const plannedFiles = parsePlannedFiles(payload["plannedFiles"], receipt);
  const baselineMb = payload["baselineMb"];
  if (!positiveFinite(baselineMb)) {
    reject(`Invalid baseline RSS in ${receipt}`);
  }
  if (
    expectedEnvironment !== undefined &&
    JSON.stringify(expectedEnvironment) !== JSON.stringify(environment)
  ) {
    reject(`Mixed measurement environments: ${receipt}`);
  }
  const planned = new Set(plannedFiles);
  const measurements = payload["measurements"].map((value: unknown) =>
    parseMeasurement({ value, receipt, baselineMb, source }),
  );
  for (const { file } of measurements) {
    if (!planned.has(file)) {
      reject(
        `Shard ${shard.index}/${shard.count} in ${receipt} measured ${file}, which it did not plan`,
      );
    }
  }
  return {
    environment,
    source,
    commit,
    measuredAt,
    shard,
    baselineMb,
    measurements,
    plannedFiles,
    // A shard stopped early still measured the files it reached.
    incomplete:
      measurements.length < plannedFiles.length
        ? `${shard.index}/${shard.count} measured ${measurements.length} of ${plannedFiles.length} files`
        : undefined,
  };
};

const appendSample = (
  previous: TestRssFile | undefined,
  row: TestRssFile,
): TestRssFile => {
  if (!row.window || !previous?.window) {
    return row;
  }
  const [hash, older] = previous.window.split(":");
  if (hash !== row.window) {
    return row;
  }
  const next = `${hash}:${previous.peakMb}/${previous.baselineMb}`;
  return { ...row, window: older === undefined ? next : `${next}:${older}` };
};

type RowPlanOptions = {
  changedSinceMeasured: ReadonlySet<string>;
  files: readonly string[];
  measured: ReadonlyMap<string, TestRssFile>;
  failed: ReadonlyMap<string, TestRssFile>;
  previousFiles: Readonly<Record<string, TestRssFile>>;
  /** Whether the run set out to measure a file; unknown counts as planned. */
  wasPlanned: (file: string) => boolean;
};

/**
 * The row each current file takes, and what changed. A passing measurement
 * replaces the previous row. A failed one never lowers it: its peak only
 * bounds the passing run from below (a test stopped at its deadline ran out
 * of time, not out of memory), so it replaces the previous row only when
 * higher. With neither, the previous row is kept; it is only reported when
 * the run set out to replace it.
 */
const planRows = ({
  changedSinceMeasured,
  files,
  measured,
  failed,
  previousFiles,
  wasPlanned,
}: RowPlanOptions) => {
  const rows: (readonly [string, TestRssFile])[] = [];
  const newFiles: string[] = [];
  const keptFiles: string[] = [];
  const raisedFiles: string[] = [];
  const unmeasuredFiles: string[] = [];
  let carriedFiles = 0;
  let biggestRelativeChange:
    | {
        file: string;
        previousPeakMb: number;
        peakMb: number;
        relativeChange: number;
      }
    | undefined;
  for (const file of files) {
    const row = measured.get(file);
    const previousRow = previousFiles[file];
    if (previousRow !== undefined && !positiveFinite(previousRow.peakMb)) {
      reject(`Invalid previous peak RSS for ${file}`);
    }
    if (row === undefined) {
      const failedRow = failed.get(file);
      if (previousRow === undefined) {
        unmeasuredFiles.push(file);
      } else if (
        failedRow !== undefined &&
        failedRow.peakMb > rssWindow(previousRow).peakMb
      ) {
        raisedFiles.push(file);
        rows.push([file, appendSample(previousRow, failedRow)]);
      } else {
        if (wasPlanned(file)) {
          keptFiles.push(file);
        } else {
          carriedFiles += 1;
        }
        rows.push([file, previousRow]);
      }
      continue;
    }
    rows.push([file, appendSample(previousRow, row)]);
    if (previousRow === undefined) {
      newFiles.push(file);
      continue;
    }
    const previousPeakMb = previousRow.peakMb;
    const relativeChange = (row.peakMb - previousPeakMb) / previousPeakMb;
    if (
      biggestRelativeChange === undefined ||
      Math.abs(relativeChange) > Math.abs(biggestRelativeChange.relativeChange)
    ) {
      biggestRelativeChange = {
        file,
        previousPeakMb,
        peakMb: row.peakMb,
        relativeChange,
      };
    }
  }
  return {
    rows,
    changes: {
      newFiles,
      keptFiles,
      raisedFiles,
      unmeasuredFiles,
      // New or edited files wait for the next run. A missing receipt still counts.
      changedSinceMeasured: [...changedSinceMeasured].toSorted(),
      missingFiles: unmeasuredFiles.filter(
        (file) => wasPlanned(file) && !changedSinceMeasured.has(file),
      ),
      carriedFiles,
      biggestRelativeChange,
    },
  };
};

const silentShards = (reported: ReadonlySet<number>, count: number) =>
  Array.from({ length: count }, (_, index) => index + 1)
    .filter((index) => !reported.has(index))
    .map((index) => `${index}/${count} sent no receipt`);

/** The runs the rows name; a run whose rows are all replaced leaves the table. */
const runsBehind = (
  rows: readonly (readonly [string, TestRssFile])[],
  runs: TestRssTable["runs"],
) =>
  Object.fromEntries(
    [...new Set(rows.map(([, { source }]) => source.runId))]
      .toSorted()
      .map((runId) => [
        runId,
        runs[runId] ?? reject(`The previous table does not name run ${runId}`),
      ]),
  );

type RefreshTestPeakRssOptions = {
  artifactDirectory: string;
  apiRoot: string;
  /** The committed table, whose rows a file without a new passing peak keeps. */
  previous?: Pick<TestRssTable, "runs" | "files">;
};

// A refresh can check out newer main or receive runs out of order. Leave
// previous rows intact so the next census can pick up edits.
const discardStale = (
  observations: Map<string, TestRssFile>,
  {
    apiRoot,
    previous,
    measuredAt,
    runId,
    changedSinceMeasured,
  }: {
    apiRoot: string;
    previous: RefreshTestPeakRssOptions["previous"];
    changedSinceMeasured: Set<string>;
    measuredAt: string;
    runId: string;
  },
) => {
  for (const [file, row] of observations) {
    const old = previous?.files[file];
    const last = old && previous.runs[old.source.runId];
    if (row.window && row.window !== testRssHash(apiRoot, file)) {
      changedSinceMeasured.add(file);
      observations.delete(file);
    } else if (
      (old?.window && !row.window) ||
      (last && (last.measuredAt >= measuredAt || old.source.runId === runId))
    ) {
      observations.delete(file);
    }
  }
};

/**
 * Every receipt of one run refreshes the files it measured passing. A file
 * whose test failed, or that a stopped or missing shard never reached, keeps
 * its previous row (a failed peak above it replaces it), and the report names
 * it, so one failure does not discard the run. A run that measures only the
 * outdated files carries every other row over. The table names each run behind
 * its rows, so the stale-profile warning still sees the oldest. The current
 * tree usually moved on since that run: files deleted since are dropped, files
 * added since stay unmeasured and keep the planner's conservative weight until
 * the next run. A run with no receipt or no passing measurement writes nothing.
 */
export const refreshTestPeakRss = ({
  artifactDirectory,
  apiRoot,
  previous,
}: RefreshTestPeakRssOptions) => {
  const files = listApiTestPaths(apiRoot);
  if (files.length === 0) {
    reject("API test census is empty");
  }
  const previousFiles = previous?.files ?? {};
  const current = new Set(files);
  const measured = new Map<string, TestRssFile>();
  const failed = new Map<string, TestRssFile>();
  const incompleteShards: string[] = [];
  const removedFiles = new Set(
    Object.keys(previousFiles).filter((file) => !current.has(file)),
  );
  const seen = new Set<string>();
  const shardIndexes = new Set<number>();
  let shardCount: number | undefined;
  let environment: TestRssEnvironment | undefined;
  let runId: string | undefined;
  let commit: string | undefined;
  const planned = new Set<string>();
  let baselineMb = 0;
  let measuredAt: string | undefined;
  // A run whose measure jobs uploaded nothing leaves no artifact directory.
  const receipts = existsSync(artifactDirectory)
    ? [
        ...new Bun.Glob("**/*.json").scanSync({
          cwd: artifactDirectory,
          onlyFiles: true,
        }),
      ].toSorted()
    : [];
  if (receipts.length === 0) {
    reject("No JSON measurement receipts found");
  }
  for (const receipt of receipts) {
    const shard = parseReceipt({
      artifactDirectory,
      receipt,
      expectedEnvironment: environment,
    });
    environment = shard.environment;
    runId ??= shard.source.runId;
    if (shard.source.runId !== runId) {
      reject(
        `Measurement receipts come from different runs: ${runId} and ${shard.source.runId}`,
      );
    }
    commit ??= shard.commit;
    if (shard.commit !== commit) {
      reject(
        `Measurement receipts come from different commits: ${commit} and ${shard.commit}`,
      );
    }
    for (const file of shard.plannedFiles) {
      planned.add(file);
    }
    shardCount ??= shard.shard.count;
    if (shard.shard.count !== shardCount) {
      reject(
        `Measurement receipts disagree on the shard count: ${shardCount} and ${shard.shard.count}`,
      );
    }
    if (shardIndexes.has(shard.shard.index)) {
      reject(`Duplicate shard ${shard.shard.index}/${shardCount}`);
    }
    shardIndexes.add(shard.shard.index);
    baselineMb = Math.max(baselineMb, shard.baselineMb);
    if (
      measuredAt === undefined ||
      Date.parse(shard.measuredAt) > Date.parse(measuredAt)
    ) {
      measuredAt = shard.measuredAt;
    }
    if (shard.incomplete !== undefined) {
      incompleteShards.push(shard.incomplete);
    }
    for (const { file, passed, row } of shard.measurements) {
      if (seen.has(file)) {
        reject(`Duplicate test measurement: ${file}`);
      }
      seen.add(file);
      if (!current.has(file)) {
        removedFiles.add(file);
      } else {
        (passed ? measured : failed).set(file, row);
      }
    }
  }
  if (
    shardCount === undefined ||
    environment === undefined ||
    runId === undefined ||
    commit === undefined ||
    measuredAt === undefined
  ) {
    return reject("No validated measurement receipt");
  }
  const everyShardReported = shardIndexes.size === shardCount;
  if (measured.size === 0) {
    return reject("No passing measurement: the table keeps its rows");
  }
  const failedFiles = [...failed.keys()].toSorted();
  const changedSinceMeasured = new Set<string>();
  const context = {
    apiRoot,
    previous,
    measuredAt,
    runId,
    changedSinceMeasured,
  };
  discardStale(measured, context);
  discardStale(failed, context);
  const { rows, changes } = planRows({
    changedSinceMeasured,
    files,
    measured,
    failed,
    previousFiles,
    // What a silent shard set out to measure is unknown.
    wasPlanned: (file) => !everyShardReported || planned.has(file),
  });
  const table = {
    environment,
    runs: runsBehind(rows, {
      [runId]: { commit, measuredAt },
      ...previous?.runs,
    }),
    // The table baseline bounds every row's, kept rows included.
    baselineMb: maxOf([
      baselineMb,
      ...rows.map(([, row]) => rssWindow(row).baselineMb),
    ]),
    files: Object.fromEntries(rows),
  } as const satisfies TestRssTable;
  return {
    table,
    changes: {
      ...changes,
      failedFiles,
      incompleteShards: [
        ...incompleteShards,
        ...silentShards(shardIndexes, shardCount),
      ].toSorted(),
      removedFiles: [...removedFiles].toSorted(),
    },
  };
};

/** The committed table with the rows that a later run measured again. */
export const withNewerRows = (committed: TestRssTable, later: TestRssTable) => {
  const measuredAt = ({ runs }: TestRssTable, { source }: TestRssFile) =>
    Date.parse(
      (runs[source.runId] ?? reject(`Unknown run ${source.runId}`)).measuredAt,
    );
  const newer = Object.entries(later.files).filter(([file, row]) => {
    const current = committed.files[file];
    return (
      current === undefined ||
      measuredAt(later, row) > measuredAt(committed, current)
    );
  });
  const files = { ...committed.files, ...Object.fromEntries(newer) };
  return {
    runs: runsBehind(Object.entries(files), {
      ...committed.runs,
      ...later.runs,
    }),
    files,
  };
};

/**
 * The committed table with what later runs measured. A run on main leaves its
 * whole table behind, also when it proposes nothing or its proposal waits, so
 * the next one measures no file twice. Without that table, or with one it
 * cannot read, it only measures more.
 */
export const measuredSoFar = (committed: TestRssTable, lastTable: string) => {
  if (!existsSync(lastTable)) {
    return committed;
  }
  const last = Result.try(() =>
    readTestRssTable(JSON.parse(readFileSync(lastTable, "utf-8"))),
  );
  if (last.isErr()) {
    console.error(
      "::warning title=API test memory::The table of the last run is unreadable; its files are measured again.",
    );
    return committed;
  }
  return withNewerRows(committed, last.value);
};

export const REFRESH_REASON = {
  newRows: "a file has its first row",
  plan: "the batch plan changes",
  sweep: "the run measured every file",
  none: "no new row and the same batch plan",
} as const;

type RefreshReasonOptions = {
  apiRoot: string;
  committed: TestRssTable;
  refreshed: TestRssTable;
  carriedFiles: number;
};

/**
 * Whether the table is worth a pull request. The planner itself decides about
 * a changed peak: a few megabytes can move a file at the edge of a batch, and
 * hundreds change nothing in a half-empty one, so no fixed difference would
 * tell the two apart.
 */
export const refreshReason = async ({
  apiRoot,
  committed,
  refreshed,
  carriedFiles,
}: RefreshReasonOptions) => {
  if (carriedFiles === 0) {
    return REFRESH_REASON.sweep;
  }
  const testPaths = Object.keys(refreshed.files);
  if (testPaths.some((file) => committed.files[file] === undefined)) {
    return REFRESH_REASON.newRows;
  }
  const batches = async (rssTable: TestRssTable) =>
    JSON.stringify(
      (
        await planApiTestBatches({
          apiRoot,
          propertyOnly: false,
          rssTable,
          testPaths: listApiTestPaths(apiRoot),
        })
      ).map(({ testBatches }) => testBatches),
    );
  return (await batches(committed)) === (await batches(refreshed))
    ? REFRESH_REASON.none
    : REFRESH_REASON.plan;
};

type RefreshTableOptions = {
  artifactDirectory: string;
  apiRoot: string;
  committed: TestRssTable;
  /** Takes the refreshed table when it is worth a pull request. */
  outputJson: string;
  /** Holds the last run's table when it exists, and this run's afterwards. */
  lastTable: string | undefined;
};

export const refreshTable = async ({
  artifactDirectory,
  apiRoot,
  committed,
  outputJson,
  lastTable,
}: RefreshTableOptions) => {
  const { table, changes } = refreshTestPeakRss({
    artifactDirectory,
    apiRoot,
    previous:
      lastTable === undefined ? committed : measuredSoFar(committed, lastTable),
  });
  const serialized = `${JSON.stringify(table, null, 2)}\n`;
  if (lastTable !== undefined) {
    mkdirSync(path.dirname(lastTable), { recursive: true });
    writeFileSync(lastTable, serialized);
  }
  const reason = await refreshReason({
    apiRoot,
    committed,
    refreshed: table,
    carriedFiles: changes.carriedFiles,
  });
  if (reason !== REFRESH_REASON.none) {
    writeFileSync(outputJson, serialized);
  }
  return { reason, ...changes };
};

if (import.meta.main) {
  try {
    const [artifactDirectory, outputJson, lastTable, ...extra] =
      Bun.argv.slice(2);
    if (!artifactDirectory || !outputJson || extra.length > 0) {
      reject(
        "Usage: refresh-test-peak-rss.ts <artifact-dir> <output-json> [last-table-json]",
      );
    }
    const report = await refreshTable({
      artifactDirectory,
      apiRoot: path.resolve(import.meta.dir, ".."),
      committed: measuredTestRssTable(),
      outputJson,
      lastTable,
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    printError("Peak RSS refresh failed", error);
    process.exitCode = 1;
  }
}
