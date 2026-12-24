#!/usr/bin/env bun
import { panic, TaggedError } from "better-result";
import path from "node:path";

import { printError } from "@stll/errors";

import { encodePlanFileList } from "../../../scripts/plan-output-codec";
import { listApiTestPaths } from "./api-test-plan";
import { measuredTestRssTable, type TestRssTable } from "./test-batch-plan";

class OutdatedTestRssError extends TaggedError("OutdatedTestRssError")<{
  message: string;
}> {}

/**
 * What one run measures. A file takes about three seconds, so these need 50 of
 * the 60 minutes the workflow gives them. A day changes up to 700 files.
 */
const MAX_FILES_PER_RUN = 1000;

type OutdatedTestRssFilesOptions = {
  files: readonly string[];
  table: Pick<TestRssTable, "runs" | "files">;
  /** The files that differ from the given commit. */
  changedSince: (commit: string) => ReadonlySet<string>;
  /** How many files the run takes; the others wait for the next one. */
  limit?: number;
};

/**
 * The files without a row, and those that changed since the run behind their
 * own row. Comparing with that run's commit, not with yesterday, means a run
 * that failed or never started leaves nothing behind: the next one picks up
 * every file it owed. When they are too many for one run, files without a row
 * go first, then those with the oldest row.
 */
export const outdatedTestRssFiles = ({
  files,
  table,
  changedSince,
  limit = MAX_FILES_PER_RUN,
}: OutdatedTestRssFilesOptions) => {
  const changedByRun = new Map(
    Object.entries(table.runs).map(([runId, { commit }]) => [
      runId,
      changedSince(commit),
    ]),
  );
  // Files without a row sort before every run.
  const outdated = files.flatMap((file) => {
    const row = table.files[file];
    if (row === undefined) {
      return [{ file, measuredAt: 0 }];
    }
    const { runId } = row.source;
    const run = table.runs[runId];
    const changed = changedByRun.get(runId);
    if (run === undefined || changed === undefined) {
      return panic(`The table does not name run ${runId}`);
    }
    return changed.has(file)
      ? [{ file, measuredAt: Date.parse(run.measuredAt) }]
      : [];
  });
  const byUrgency = outdated
    .toSorted((left, right) => left.measuredAt - right.measuredAt)
    .map(({ file }) => file);
  return {
    selected: byUrgency.slice(0, limit),
    waiting: byUrgency.slice(limit),
  };
};

/** Paths under `directory` that differ from `commit`, relative to it. */
export const filesChangedSince = (directory: string, commit: string) => {
  const diff = Bun.spawnSync(
    [
      "git",
      "diff",
      "--name-only",
      "--no-renames",
      "--relative",
      "-z",
      commit,
      "--",
      ".",
    ],
    { cwd: directory, stdout: "pipe", stderr: "pipe" },
  );
  if (diff.exitCode !== 0) {
    throw new OutdatedTestRssError({
      message: `Cannot compare the API tests with ${commit}: ${diff.stderr.toString().trim()}`,
    });
  }
  return new Set(diff.stdout.toString().split("\0").filter(Boolean));
};

if (import.meta.main) {
  try {
    const apiRoot = path.resolve(import.meta.dir, "..");
    const { selected, waiting } = outdatedTestRssFiles({
      files: listApiTestPaths(apiRoot),
      table: measuredTestRssTable(),
      changedSince: (commit) => filesChangedSince(apiRoot, commit),
    });
    if (waiting.length > 0) {
      console.error(`${waiting.length} outdated files wait for the next run.`);
    }
    // Step outputs of the API test memory workflow.
    console.log(`count=${selected.length}`);
    console.log(`files=${encodePlanFileList(selected)}`);
  } catch (error) {
    printError("Could not list the outdated memory measurements", error);
    process.exitCode = 1;
  }
}
