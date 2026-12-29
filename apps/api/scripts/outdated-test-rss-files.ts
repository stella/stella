#!/usr/bin/env bun
import { panic, TaggedError } from "better-result";
import path from "node:path";

import { printError } from "@stll/errors";

import { encodePlanFileList } from "../../../scripts/plan-output-codec";
import { readApiTestSourceIndex } from "./api-test-plan";
import { measuredSoFar } from "./refresh-test-peak-rss";
import {
  classifyTestBatch,
  measuredTestRssTable,
  TEST_BATCH_KIND,
  type TestBatchKind,
  type TestRssTable,
} from "./test-batch-plan";

class OutdatedTestRssError extends TaggedError("OutdatedTestRssError")<{
  message: string;
}> {}

/**
 * What one run measures: 50 of the 60 minutes after which the workflow stops
 * the runner; its job has 75.
 */
const SECONDS_PER_RUN = 3000;

/** The time to plan for one file, by the batch it runs in. */
export const PLANNED_FILE_SECONDS = {
  [TEST_BATCH_KIND.db]: 15,
  [TEST_BATCH_KIND.heavyDb]: 15,
  [TEST_BATCH_KIND.heavyLogic]: 15,
  [TEST_BATCH_KIND.moduleMock]: 9,
  [TEST_BATCH_KIND.regular]: 2,
} as const satisfies Record<TestBatchKind, number>;

type OutdatedTestRssFilesOptions = {
  files: readonly string[];
  table: Pick<TestRssTable, "runs" | "files">;
  /** The files that differ from the given commit, and since when. */
  changedSince: (commit: string) => ReadonlyMap<string, number>;
  kindOf: (file: string) => TestBatchKind;
  /** The planned time the run takes; the other files wait for the next one. */
  seconds?: number;
};

/**
 * The files without a row, and those that changed since the run behind their
 * own row. Comparing with that run's commit, not with yesterday, means a run
 * that failed or never started leaves nothing behind: the next one picks up
 * every file it owed. Only the test file itself counts: a change in something
 * it imports waits for the full sweep. When they are too many for one run,
 * files without a row are selected first, then those that changed the longest
 * ago.
 */
export const outdatedTestRssFiles = ({
  files,
  table,
  changedSince,
  kindOf,
  seconds = SECONDS_PER_RUN,
}: OutdatedTestRssFilesOptions) => {
  const changesByRun = new Map(
    Object.entries(table.runs).map(([runId, { commit }]) => [
      runId,
      changedSince(commit),
    ]),
  );
  const withoutRow: string[] = [];
  const changed: { file: string; since: number }[] = [];
  for (const file of files) {
    const row = table.files[file];
    if (row === undefined) {
      withoutRow.push(file);
      continue;
    }
    const changes =
      changesByRun.get(row.source.runId) ??
      panic(`The table does not name run ${row.source.runId}`);
    const since = changes.get(file);
    if (since !== undefined) {
      changed.push({ file, since });
    }
  }
  const byUrgency = [
    ...withoutRow,
    ...changed
      .toSorted((left, right) => left.since - right.since)
      .map(({ file }) => file),
  ];
  let planned = 0;
  const firstWaiting = byUrgency.findIndex((file) => {
    planned += PLANNED_FILE_SECONDS[kindOf(file)];
    return planned > seconds;
  });
  const count = firstWaiting === -1 ? byUrgency.length : firstWaiting;
  return {
    selected: byUrgency.slice(0, count),
    waiting: byUrgency.slice(count),
  };
};

/** Marks a commit's time in the log, where no path starts with a slash. */
const COMMIT_MARK = "/";

/**
 * Paths under `directory` that differ from `commit`, relative to it, each with
 * the time of the first later commit that touched it.
 */
export const filesChangedSince = (directory: string, commit: string) => {
  const git = (args: readonly string[]) => {
    const result = Bun.spawnSync(["git", ...args, "--", "."], {
      cwd: directory,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0) {
      throw new OutdatedTestRssError({
        message: `Cannot compare the API tests with ${commit}: ${result.stderr.toString().trim()}`,
      });
    }
    return result.stdout.toString().split("\0").filter(Boolean);
  };
  const paths = ["--name-only", "--no-renames", "--relative", "-z"];
  const firstChange = new Map<string, number>();
  let committedAt = 0;
  const log = git([
    "log",
    "--reverse",
    `--format=${COMMIT_MARK}%ct`,
    ...paths,
    `${commit}..HEAD`,
  ]);
  for (const entry of log) {
    if (entry.startsWith(COMMIT_MARK)) {
      committedAt = Number(entry.slice(COMMIT_MARK.length));
      continue;
    }
    // Git ends a commit's line before its first path.
    const file = entry.replace(/^\n/u, "");
    if (!firstChange.has(file)) {
      firstChange.set(file, committedAt);
    }
  }
  // A file that only the measured commit changed has no later one: oldest.
  return new Map(
    git(["diff", ...paths, commit]).map((file) => [
      file,
      firstChange.get(file) ?? 0,
    ]),
  );
};

if (import.meta.main) {
  try {
    const [lastTable, ...extra] = Bun.argv.slice(2);
    if (!lastTable || extra.length > 0) {
      throw new OutdatedTestRssError({
        message: "Usage: outdated-test-rss-files.ts <last-table-json>",
      });
    }
    const apiRoot = path.resolve(import.meta.dir, "..");
    const { testPaths, tests } = await readApiTestSourceIndex(apiRoot);
    const { selected, waiting } = outdatedTestRssFiles({
      files: testPaths,
      table: measuredSoFar(measuredTestRssTable(), lastTable),
      changedSince: (commit) => filesChangedSince(apiRoot, commit),
      kindOf: (file) =>
        classifyTestBatch({
          ...(tests[file] ?? panic(`No source was read for ${file}`)),
          propertyOnly: false,
        }),
    });
    // Step outputs of the API test memory workflow.
    console.log(`count=${selected.length}`);
    console.log(`waiting=${waiting.length}`);
    console.log(`files=${encodePlanFileList(selected)}`);
  } catch (error) {
    printError("Could not list the outdated memory measurements", error);
    process.exitCode = 1;
  }
}
