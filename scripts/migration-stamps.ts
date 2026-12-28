import { panic } from "better-result";

import { createSha256 } from "@stll/sha256/bun";

import { untrackedPaths } from "../packages/scripts/src/git-tracked-paths";
import { MIGRATION_TIMESTAMP } from "./migration-stamp-order";

export {
  findMigrationTimestampViolations,
  MIGRATION_TIMESTAMP,
  type StaleMigrationStamp,
} from "./migration-stamp-order";

export type MigrationIdentityChanges = {
  addedDirectories: readonly string[];
  removedDirectories: readonly string[];
  /** Added files under the migration tree other than a `migration.sql`. */
  addedNonMigrationFiles: readonly string[];
  /** Deleted or renamed files there other than a `migration.sql`. */
  removedNonMigrationFiles: readonly string[];
};

export type MigrationChanges = MigrationIdentityChanges & {
  modifiedFiles: readonly string[];
};

export type FutureMigrationStamp = {
  directory: string;
  stamp: string;
};

/**
 * How far past the clock a migration the branch adds may be stamped. A later
 * stamp makes every other branch that adds a migration before that time sort
 * before it, so each of them must re-stamp once it lands.
 */
export const MIGRATION_STAMP_FUTURE_TOLERANCE_MS = 15 * 60_000;

/** A 14-digit migration stamp read as UTC. */
export const migrationStampToDate = (stamp: string) =>
  new Date(
    Date.UTC(
      Number(stamp.slice(0, 4)),
      Number(stamp.slice(4, 6)) - 1,
      Number(stamp.slice(6, 8)),
      Number(stamp.slice(8, 10)),
      Number(stamp.slice(10, 12)),
      Number(stamp.slice(12, 14)),
    ),
  );

export const dateToMigrationStamp = (date: Date) =>
  date.toISOString().replace(/[-:T]/gu, "").slice(0, 14);

/** Require a new name to round-trip through the same UTC clock as the
 * migrator. Keep historical stamps readable even when Date.UTC carries a
 * component into the next minute, day or month. */
export const hasValidNewMigrationStamp = (directory: string) => {
  const stamp = MIGRATION_TIMESTAMP.exec(directory)?.at(1);
  return (
    stamp !== undefined &&
    dateToMigrationStamp(migrationStampToDate(stamp)) === stamp
  );
};

/**
 * The latest stamp a branch may give a migration it adds: the tolerance past
 * the clock, or past the newest base migration when the base is already
 * ahead of the clock, since every added migration must follow that one.
 * Neither bound falls as time passes or the base grows, so a branch that
 * passes once keeps passing.
 */
export const latestAllowedMigrationStamp = ({
  baseDirectories,
  now,
}: {
  baseDirectories: readonly string[];
  now: Date;
}) => {
  let newestBase = Number.NEGATIVE_INFINITY;
  for (const directory of baseDirectories) {
    const stamp = MIGRATION_TIMESTAMP.exec(directory)?.at(1);
    if (stamp !== undefined) {
      newestBase = Math.max(newestBase, migrationStampToDate(stamp).getTime());
    }
  }
  return (
    Math.max(now.getTime(), newestBase) + MIGRATION_STAMP_FUTURE_TOLERANCE_MS
  );
};

/**
 * The migrations a branch adds that are stamped past
 * {@link latestAllowedMigrationStamp}. Only the branch's own new migrations
 * are judged; base migrations only set the bound.
 */
export const findFutureMigrationStamps = ({
  addedDirectories,
  baseDirectories,
  now,
}: {
  addedDirectories: readonly string[];
  baseDirectories: readonly string[];
  now: Date;
}): FutureMigrationStamp[] => {
  const latest = latestAllowedMigrationStamp({ baseDirectories, now });
  return addedDirectories.flatMap((directory) => {
    const stamp = MIGRATION_TIMESTAMP.exec(directory)?.at(1);
    return stamp !== undefined && migrationStampToDate(stamp).getTime() > latest
      ? [{ directory, stamp }]
      : [];
  });
};
export const MIGRATION_FILE = /^apps\/api\/drizzle\/[^/]+\/migration\.sql$/u;
export const MIGRATION_FOLDER_FILE = /^apps\/api\/drizzle\/[^/]+\/.+$/u;
/**
 * Re-stamps a branch's stale migrations with every reference to them: lock
 * allowances, generated files, source and tests. Failure messages print it.
 */
export const MIGRATION_RESTAMP_COMMAND =
  "git fetch origin main && bun scripts/migration-restamp.ts --write --base origin/main";
export const ALIAS_INVENTORY_PATH =
  "apps/api/src/lib/db/migration-alias-inventory.json";

export const runGit = ({
  arguments_,
  cwd,
}: {
  arguments_: readonly string[];
  cwd: string;
}): Uint8Array => {
  const result = Bun.spawnSync(["git", ...arguments_], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    panic(
      `git ${arguments_.join(" ")} failed (${result.exitCode ?? result.signalCode ?? "unknown"}): ${result.stderr.toString()}`,
    );
  }
  return result.stdout;
};

export const readMigrationChanges = ({
  baseRef,
  cwd,
}: {
  baseRef: string;
  cwd: string;
}): MigrationChanges => {
  const addedDirectories: string[] = [];
  const removedDirectories: string[] = [];
  const addedNonMigrationFiles: string[] = [];
  const removedNonMigrationFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const output = new TextDecoder().decode(
    runGit({
      arguments_: [
        "diff",
        "--no-renames",
        "--name-status",
        "-z",
        baseRef,
        "--",
        "apps/api/drizzle",
      ],
      cwd,
    }),
  );
  const untracked = untrackedPaths(cwd, { pathspecs: ["apps/api/drizzle"] });
  const diffFields = output.split("\0");
  const entries: [string, string][] = [];
  for (let index = 0; index + 1 < diffFields.length; index += 2) {
    const status = diffFields.at(index);
    const filename = diffFields.at(index + 1);
    if (status !== undefined && status !== "" && filename !== undefined) {
      entries.push([status, filename]);
    }
  }
  for (const file of untracked) {
    entries.push(["A", file]);
  }
  for (const [status, filename] of entries) {
    if (status !== "A" && status !== "D" && status !== "M") {
      panic(`Unsupported migration change status ${status} for ${filename}`);
    }
    if (status === "M" && MIGRATION_FOLDER_FILE.test(filename)) {
      modifiedFiles.push(filename);
      continue;
    }
    if (!MIGRATION_FILE.test(filename)) {
      if (status === "A") {
        addedNonMigrationFiles.push(filename);
      } else if (status === "D") {
        removedNonMigrationFiles.push(filename);
      }
      continue;
    }
    const directory = filename.slice(0, -"/migration.sql".length);
    if (status === "A") {
      addedDirectories.push(directory);
    } else if (status === "D") {
      removedDirectories.push(directory);
    }
  }
  return {
    addedDirectories: [...new Set(addedDirectories)],
    removedDirectories,
    addedNonMigrationFiles,
    removedNonMigrationFiles,
    modifiedFiles,
  };
};

const readGitFile = ({
  ref,
  file,
  cwd,
}: {
  ref: string;
  file: string;
  cwd: string;
}) => runGit({ arguments_: ["show", `${ref}:${file}`], cwd });

const readBaseInventory = ({
  baseRef,
  cwd,
}: {
  baseRef: string;
  cwd: string;
}): unknown => {
  const files = new TextDecoder()
    .decode(
      runGit({
        arguments_: [
          "ls-tree",
          "--name-only",
          baseRef,
          "--",
          ALIAS_INVENTORY_PATH,
        ],
        cwd,
      }),
    )
    .trim();
  if (files === "") {
    return [];
  }
  if (files !== ALIAS_INVENTORY_PATH) {
    panic(`Unexpected base inventory path: ${files}`);
  }
  return JSON.parse(
    new TextDecoder().decode(
      readGitFile({ ref: baseRef, file: ALIAS_INVENTORY_PATH, cwd }),
    ),
  );
};

export class MigrationOperationInProgressError extends Error {
  override name = "MigrationOperationInProgressError";
  readonly _tag = "MigrationOperationInProgressError";
}

/** Operations whose staged result HEAD does not contain yet. */
const IN_PROGRESS_OPERATIONS = [
  { ref: "MERGE_HEAD", name: "merge", abort: "git merge --abort" },
  {
    ref: "CHERRY_PICK_HEAD",
    name: "cherry-pick",
    abort: "git cherry-pick --abort",
  },
  { ref: "REVERT_HEAD", name: "revert", abort: "git revert --abort" },
] as const;

/**
 * The branch's changes are measured from merge-base(base, HEAD). While a
 * merge is uncommitted, the files it brings from the base are staged but HEAD
 * predates them, so base migrations would read as the branch's own and a
 * re-stamp would rename them.
 */
const refuseOperationInProgress = (cwd: string) => {
  for (const { ref, name, abort } of IN_PROGRESS_OPERATIONS) {
    const result = Bun.spawnSync(
      ["git", "rev-parse", "--quiet", "--verify", ref],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    if (result.exitCode === 0) {
      throw new MigrationOperationInProgressError(
        `A ${name} is in progress (${ref} exists), so HEAD does not yet contain the base migrations it brings. Commit it (git commit) or abort it (${abort}), then re-run.`,
      );
    }
  }
};

/**
 * `startRef` is the commit the branch's author last worked on (by default
 * HEAD). The migrations at its merge base with `baseRef` are the ones the
 * branch already had: a new migration must sort after them, and may sort
 * before later base migrations only when it commutes with each. In CI, HEAD
 * is a merge or merge-group commit whose merge base with the base is the base
 * itself, so the caller passes the pull request's own head.
 */
export const readMigrationBaseSnapshot = ({
  baseRef,
  cwd,
  startRef = "HEAD",
}: {
  baseRef: string;
  cwd: string;
  startRef?: string;
}) => {
  refuseOperationInProgress(cwd);
  const mergeBase = new TextDecoder()
    .decode(runGit({ arguments_: ["merge-base", baseRef, "HEAD"], cwd }))
    .trim();
  // Every merge base when there are several, so the floor is the highest.
  const startBases = new TextDecoder()
    .decode(
      runGit({ arguments_: ["merge-base", "--all", baseRef, startRef], cwd }),
    )
    .split("\n")
    .filter(Boolean);
  const changes = readMigrationChanges({ baseRef: mergeBase, cwd });
  const baseInventory = readBaseInventory({ baseRef: mergeBase, cwd });
  const baseHashes = Object.fromEntries(
    changes.modifiedFiles
      .filter((candidate) => MIGRATION_FILE.test(candidate))
      .map((file) => [
        file,
        createSha256()
          .update(readGitFile({ ref: mergeBase, file, cwd }))
          .digest("hex"),
      ]),
  );
  const directoriesAt = (ref: string) =>
    new TextDecoder()
      .decode(
        runGit({
          arguments_: [
            "ls-tree",
            "--name-only",
            ref,
            "--",
            "apps/api/drizzle/",
          ],
          cwd,
        }),
      )
      .split("\n")
      .filter((directory) => MIGRATION_TIMESTAMP.test(directory));
  return {
    mergeBase,
    changes,
    baseInventory,
    baseHashes,
    baseDirectories: directoriesAt(baseRef),
    mergeBaseDirectories: [
      ...new Set(startBases.flatMap((base) => directoriesAt(base))),
    ].toSorted(),
  };
};
