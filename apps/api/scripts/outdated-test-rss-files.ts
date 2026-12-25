#!/usr/bin/env bun
import { panic, TaggedError } from "better-result";
import path from "node:path";

import { printError } from "@stll/errors";

import { encodePlanFileList } from "../../../scripts/plan-output-codec";
import { listApiTestPaths } from "./api-test-plan";
import { measuredSoFar } from "./refresh-test-peak-rss";
import { measuredTestRssTable, type TestRssTable } from "./test-batch-plan";

class OutdatedTestRssError extends TaggedError("OutdatedTestRssError")<{
  message: string;
}> {}

/**
 * What one run measures. A file takes about three seconds, so these need 50 of
 * the 60 minutes after which the workflow stops the runner; its job has 75.
 */
const MAX_FILES_PER_RUN = 1000;

type OutdatedTestRssFilesOptions = {
  files: readonly string[];
  table: Pick<TestRssTable, "runs" | "files">;
  /** The files that differ from the given commit, and since when. */
  changedSince: (commit: string) => ReadonlyMap<string, number>;
  /** How many files the run takes; the others wait for the next one. */
  limit?: number;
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
  limit = MAX_FILES_PER_RUN,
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
  return {
    selected: byUrgency.slice(0, limit),
    waiting: byUrgency.slice(limit),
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
    const { selected, waiting } = outdatedTestRssFiles({
      files: listApiTestPaths(apiRoot),
      table: measuredSoFar(measuredTestRssTable(), lastTable),
      changedSince: (commit) => filesChangedSince(apiRoot, commit),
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
