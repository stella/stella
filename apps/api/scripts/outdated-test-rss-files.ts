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

type OutdatedTestRssFilesOptions = {
  files: readonly string[];
  table: Pick<TestRssTable, "runs" | "files">;
  /** The files that differ from the given commit. */
  changedSince: (commit: string) => ReadonlySet<string>;
};

/**
 * The files without a row, and those that changed since the run behind their
 * own row. Comparing with that run's commit, not with yesterday, means a run
 * that failed or never started leaves nothing behind: the next one picks up
 * every file it owed.
 */
export const outdatedTestRssFiles = ({
  files,
  table,
  changedSince,
}: OutdatedTestRssFilesOptions) => {
  const changedByRun = new Map(
    Object.entries(table.runs).map(([runId, { commit }]) => [
      runId,
      changedSince(commit),
    ]),
  );
  return files.filter((file) => {
    const row = table.files[file];
    if (row === undefined) {
      return true;
    }
    const changed =
      changedByRun.get(row.source.runId) ??
      panic(`The table does not name run ${row.source.runId}`);
    return changed.has(file);
  });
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
    const outdated = outdatedTestRssFiles({
      files: listApiTestPaths(apiRoot),
      table: measuredTestRssTable(),
      changedSince: (commit) => filesChangedSince(apiRoot, commit),
    });
    // Step outputs of the API test memory workflow.
    console.log(`count=${outdated.length}`);
    console.log(`files=${encodePlanFileList(outdated)}`);
  } catch (error) {
    printError("Could not list the outdated memory measurements", error);
    process.exitCode = 1;
  }
}
