#!/usr/bin/env bun

import { panic } from "better-result";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { workingTreePaths } from "../packages/scripts/src/git-tracked-paths";
import {
  dateToMigrationStamp,
  findFutureMigrationStamps,
  findMigrationTimestampViolations,
  hasValidNewMigrationStamp,
  latestAllowedMigrationStamp,
  MIGRATION_RESTAMP_COMMAND,
  MIGRATION_STAMP_FUTURE_TOLERANCE_MS,
  MIGRATION_TIMESTAMP,
  MigrationOperationInProgressError,
  migrationStampToDate,
  readMigrationBaseSnapshot,
} from "./migration-stamps";

export {
  findMigrationTimestampViolations,
  MigrationOperationInProgressError,
  readMigrationBaseSnapshot,
  readMigrationChanges,
} from "./migration-stamps";

export class StaleMigrationStampError extends Error {
  override name = "StaleMigrationStampError";
  readonly _tag = "StaleMigrationStampError";
}

export class MigrationRestampScopeError extends Error {
  override name = "MigrationRestampScopeError";
  readonly _tag = "MigrationRestampScopeError";
}

export class MigrationRestampUsageError extends Error {
  override name = "MigrationRestampUsageError";
  readonly _tag = "MigrationRestampUsageError";
}

export class MigrationRestampBinaryReferenceError extends Error {
  override name = "MigrationRestampBinaryReferenceError";
  readonly _tag = "MigrationRestampBinaryReferenceError";
}

/** Stamps carry whole seconds, the finest unit the 14-digit name holds. */
const SECOND = 1000;

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const stampToDate = migrationStampToDate;

const requireValidNewStamps = (directories: readonly string[]) => {
  for (const directory of directories) {
    if (!hasValidNewMigrationStamp(directory)) {
      throw new MigrationRestampScopeError(
        `Expected a valid 14-digit UTC migration timestamp: ${directory}`,
      );
    }
  }
};

const migrationNamePattern = (name: string) =>
  new RegExp(
    `(?<![\\w_-])${name.replaceAll(
      /[.*+?^${}()|[\]\\]/gu,
      (character) => `\\${character}`,
    )}(?![\\w_-])`,
    "gu",
  );

const trackedReferenceFiles = (cwd: string, name: string) => {
  // Untracked migrations are part of the change set, so their files are
  // searched too (still excluding ignored paths).
  const result = Bun.spawnSync(
    ["git", "grep", "--untracked", "-l", "-z", "-F", "--", name],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0 && result.exitCode !== 1) {
    panic(
      `git grep failed (${result.exitCode ?? result.signalCode ?? "unknown"}): ${result.stderr.toString()}`,
    );
  }
  return result.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .filter((file) => {
      const contents = readFileSync(path.join(cwd, file));
      if (contents.includes(0)) {
        if (migrationNamePattern(name).test(contents.toString("latin1"))) {
          throw new MigrationRestampBinaryReferenceError(
            `Binary generator output carries migration name ${name}: ${file}`,
          );
        }
        return false;
      }
      return migrationNamePattern(name).test(contents.toString("utf-8"));
    });
};

/**
 * Files named after a migration (a lock allowance is
 * `<migration name>.json`): the name lives in the path, not the contents, so
 * the reference search cannot see them and they move with the migration.
 */
const trackedNamedFiles = (cwd: string, name: string) => [
  ...new Set(
    workingTreePaths(cwd).filter((file) => {
      const base = path.posix.basename(file);
      return (
        base.slice(0, base.length - path.posix.extname(base).length) === name
      );
    }),
  ),
];

export const verifyRestampedMigrations = ({
  baseRef,
  cwd,
  expectedAddedDirectories,
}: {
  baseRef: string;
  cwd: string;
  expectedAddedDirectories: readonly string[];
}) => {
  const snapshot = readMigrationBaseSnapshot({ baseRef, cwd });
  requireValidNewStamps(snapshot.changes.addedDirectories);
  const actual = snapshot.changes.addedDirectories.toSorted();
  const expected = expectedAddedDirectories.toSorted();
  if (
    actual.length !== expected.length ||
    actual.some((file, index) => file !== expected[index])
  ) {
    throw new StaleMigrationStampError(
      `re-stamp wrote unexpected migration directories: expected ${expected.join(", ")}; found ${actual.join(", ")}`,
    );
  }
  const stale = findMigrationTimestampViolations({
    addedDirectories: actual,
    baseDirectories: snapshot.baseDirectories,
  });
  if (stale.length > 0) {
    throw new StaleMigrationStampError(
      stale
        .map(
          ({ directory, newestBaseDirectory }) =>
            `stale migration stamp: ${directory} must follow ${newestBaseDirectory}`,
        )
        .join("\n"),
    );
  }
};

/**
 * The stamp each added migration takes, in order: each keeps its own unless
 * it is stale, or, when a kept stamp would land past the bound (a stale
 * one's move can push the next one there), the whole set takes consecutive
 * stamps from the earliest free one. Planned in full before anything moves.
 */
const planRestampTargets = ({
  owned,
  earliest,
  limit,
}: {
  owned: readonly number[];
  earliest: number;
  limit: number;
}) => {
  const targetsOf = (consecutive: boolean) => {
    let next = earliest;
    return owned.map((own) => {
      const target = consecutive ? next : Math.max(own, next);
      next = target + SECOND;
      return target;
    });
  };
  const kept = targetsOf(false);
  const targets = kept.every((target) => target <= limit)
    ? kept
    : targetsOf(true);
  if (targets.some((target) => target > limit)) {
    throw new StaleMigrationStampError(
      `${String(owned.length)} added migrations do not fit between ${new Date(earliest).toISOString()} and ${new Date(limit).toISOString()}; fold some of them together, then run: ${MIGRATION_RESTAMP_COMMAND}`,
    );
  }
  return targets;
};

/**
 * Renames every pair through a parking name first, since a target can equal
 * another moving path's current name, forward or back. The parking name
 * starts with a dot, so it never reads as a migration, and one left by an
 * interrupted run stops the re-stamp before anything moves.
 */
const renameThroughParking = (
  cwd: string,
  groups: readonly (readonly { from: string; to: string }[])[],
) => {
  const parked = (file: string) =>
    path.posix.join(
      path.posix.dirname(file),
      `.restamping-${path.posix.basename(file)}`,
    );
  const occupied = groups
    .flat()
    .map(({ from }) => parked(from))
    .filter((file) => existsSync(path.join(cwd, file)));
  if (occupied.length > 0) {
    throw new MigrationRestampScopeError(
      `Re-stamp parking paths already exist, likely from an interrupted run; restore or remove them, then run: ${MIGRATION_RESTAMP_COMMAND}: ${occupied.join(", ")}`,
    );
  }
  for (const pairs of groups) {
    for (const { from } of pairs) {
      renameSync(path.join(cwd, from), path.join(cwd, parked(from)));
    }
    for (const { from, to } of pairs) {
      renameSync(path.join(cwd, parked(from)), path.join(cwd, to));
    }
  }
};

/**
 * Moves every stale or far-future migration the branch adds past the newest
 * base one, with every reference to it: each tracked text reference is
 * rewritten (an online step's `introducedBy`, tests, generated files) and
 * every file named after it moves, so no reference is re-stamped by hand. The
 * CI regeneration checks the result is exactly such a move
 * (pr-regeneration.ts), so it runs this same command.
 */
export const restampMigrations = ({
  baseRef,
  cwd,
  now,
}: {
  baseRef: string;
  cwd: string;
  /**
   * The clock a re-stamp reads. Branches re-stamped against the same base at
   * different seconds get different stamps, so one landing does not leave
   * the others stamped at or before it.
   */
  now: Date;
}) => {
  const snapshot = readMigrationBaseSnapshot({ baseRef, cwd });
  requireValidNewStamps(snapshot.changes.addedDirectories);
  const stale = findMigrationTimestampViolations({
    addedDirectories: snapshot.changes.addedDirectories,
    baseDirectories: snapshot.baseDirectories,
  });
  const future = findFutureMigrationStamps({
    addedDirectories: snapshot.changes.addedDirectories,
    baseDirectories: snapshot.baseDirectories,
    now,
  });
  if (stale.length === 0 && future.length === 0) {
    return [];
  }
  let baseStamp: string | undefined;
  for (const directory of snapshot.baseDirectories) {
    const stamp = MIGRATION_TIMESTAMP.exec(directory)?.at(1);
    if (stamp !== undefined && (baseStamp === undefined || stamp > baseStamp)) {
      baseStamp = stamp;
    }
  }
  // Plan over every migration the branch adds, in its own order: each keeps
  // its stamp when that is still at least a second after the previous one,
  // and moves just past it otherwise, so a re-stamp never reorders the set.
  const added = snapshot.changes.addedDirectories
    .filter((directory) =>
      MIGRATION_TIMESTAMP.test(path.posix.basename(directory)),
    )
    .toSorted((left, right) => {
      const leftName = path.posix.basename(left);
      const rightName = path.posix.basename(right);
      if (leftName < rightName) {
        return -1;
      }
      return leftName > rightName ? 1 : 0;
    });
  // The first added migration lands a second after the newest base one, and
  // no earlier than the clock, in whole seconds. A clock behind the base
  // still yields a stamp after it.
  const clock = Math.floor(now.getTime() / SECOND) * SECOND;
  const earliest = Math.max(
    baseStamp === undefined
      ? Number.NEGATIVE_INFINITY
      : stampToDate(baseStamp).getTime() + SECOND,
    clock,
  );
  const owned = added.map((directory) => {
    const stamp = MIGRATION_TIMESTAMP.exec(path.posix.basename(directory))?.at(
      1,
    );
    if (stamp === undefined) {
      panic(`Added migration ${directory} has no timestamp`);
    }
    return { directory, own: stampToDate(stamp).getTime() };
  });
  const targets = planRestampTargets({
    owned: owned.map(({ own }) => own),
    earliest,
    limit: latestAllowedMigrationStamp({
      baseDirectories: snapshot.baseDirectories,
      now,
    }),
  });
  const moves = owned.flatMap(({ directory, own }, index) => {
    const target = targets[index] ?? panic(`No target for ${directory}`);
    return target === own ? [] : [{ directory, target: new Date(target) }];
  });
  const plan = moves.map(({ directory, target }) => {
    const oldName = path.posix.basename(directory);
    return {
      directory,
      oldName,
      newName: `${dateToMigrationStamp(target)}_${oldName.slice(15)}`,
      movedDirectory: `${path.posix.dirname(directory)}/${dateToMigrationStamp(target)}_${oldName.slice(15)}`,
      sql: readFileSync(path.join(cwd, directory, "migration.sql")),
    };
  });
  // References are found while every path is still tracked; migration SQL
  // is never rewritten, so its bytes stay identical.
  const referenceFiles = [
    ...new Set(
      plan.flatMap(({ oldName }) => trackedReferenceFiles(cwd, oldName)),
    ),
  ].filter((file) => path.posix.basename(file) !== "migration.sql");
  const namedFiles = plan.flatMap(({ oldName, newName }) =>
    trackedNamedFiles(cwd, oldName).map((file) => ({
      file,
      movedFile: path.posix.join(
        path.posix.dirname(file),
        `${newName}${path.posix.extname(file)}`,
      ),
    })),
  );
  renameThroughParking(cwd, [
    plan.map(({ directory, movedDirectory }) => ({
      from: directory,
      to: movedDirectory,
    })),
    namedFiles.map(({ file, movedFile }) => ({ from: file, to: movedFile })),
  ]);
  const movedPath = (file: string) => {
    const named = namedFiles.find((entry) => entry.file === file);
    if (named !== undefined) {
      return named.movedFile;
    }
    const owner = plan.find(({ directory }) =>
      file.startsWith(`${directory}/`),
    );
    return owner === undefined
      ? file
      : `${owner.movedDirectory}${file.slice(owner.directory.length)}`;
  };
  // One pass replaces every old name at once, so a new name that equals
  // another migration's old name is never rewritten twice.
  const renames = new Map(
    plan.map(({ oldName, newName }) => [oldName, newName]),
  );
  const oldNames = new RegExp(
    [...renames.keys()]
      .toSorted((left, right) => right.length - left.length)
      .map((name) =>
        name.replaceAll(
          /[.*+?^${}()|[\]\\]/gu,
          (character) => `\\${character}`,
        ),
      )
      .join("|"),
    "gu",
  );
  for (const file of referenceFiles) {
    const filePath = path.join(cwd, movedPath(file));
    writeFileSync(
      filePath,
      readFileSync(filePath, "utf-8").replaceAll(
        new RegExp(`(?<![\\w_-])(?:${oldNames.source})(?![\\w_-])`, "gu"),
        (name) =>
          renames.get(name) ?? panic(`Unplanned migration name ${name}`),
      ),
    );
  }
  for (const { oldName, movedDirectory, sql } of plan) {
    const movedSql = readFileSync(
      path.join(cwd, movedDirectory, "migration.sql"),
    );
    if (!sql.equals(movedSql)) {
      panic(`Migration SQL changed while re-stamping ${oldName}`);
    }
  }
  const movedByDirectory = new Map(
    plan.map(({ directory, movedDirectory }) => [directory, movedDirectory]),
  );
  verifyRestampedMigrations({
    baseRef,
    cwd,
    expectedAddedDirectories: snapshot.changes.addedDirectories.map(
      (directory) => movedByDirectory.get(directory) ?? directory,
    ),
  });
  return plan.map(({ oldName, newName }) => ({ oldName, newName }));
};

export const checkMigrationStamps = ({
  baseRef,
  cwd,
  now,
}: {
  baseRef: string;
  cwd: string;
  now: Date;
}) => {
  const snapshot = readMigrationBaseSnapshot({ baseRef, cwd });
  requireValidNewStamps(snapshot.changes.addedDirectories);
  const stale = findMigrationTimestampViolations({
    addedDirectories: snapshot.changes.addedDirectories,
    baseDirectories: snapshot.baseDirectories,
  });
  const future = findFutureMigrationStamps({
    addedDirectories: snapshot.changes.addedDirectories,
    baseDirectories: snapshot.baseDirectories,
    now,
  });
  if (stale.length > 0 || future.length > 0) {
    throw new StaleMigrationStampError(
      [
        ...stale.map(
          ({ directory, newestBaseDirectory }) =>
            `stale migration stamp: ${directory} must follow ${newestBaseDirectory}`,
        ),
        ...future.map(
          ({ directory }) =>
            `future migration stamp: ${directory} is more than ${String(MIGRATION_STAMP_FUTURE_TOLERANCE_MS / 60_000)} minutes ahead of both ${now.toISOString()} and the newest base migration`,
        ),
      ].join("\n"),
    );
  }
};

const usage =
  "Usage: bun scripts/migration-restamp.ts (--check|--write) --base <ref>";

export const parseRestampArguments = (arguments_: readonly string[]) => {
  const [mode, baseFlag, baseRef, ...options] = arguments_;
  if (
    (mode !== "--check" && mode !== "--write") ||
    baseFlag !== "--base" ||
    baseRef === undefined ||
    baseRef.startsWith("--") ||
    options.length > 0
  ) {
    throw new MigrationRestampUsageError(usage);
  }
  return { mode, baseRef };
};

if (import.meta.main) {
  let parsed: ReturnType<typeof parseRestampArguments>;
  try {
    parsed = parseRestampArguments(Bun.argv.slice(2));
  } catch (error) {
    if (!(error instanceof MigrationRestampUsageError)) {
      throw error;
    }
    console.error(error.message);
    process.exit(2);
  }
  const { mode, baseRef } = parsed;
  const now = new Date();
  try {
    if (mode === "--write") {
      const moved = restampMigrations({ baseRef, cwd: REPO_ROOT, now });
      for (const { oldName, newName } of moved) {
        console.log(`${oldName} -> ${newName}`);
      }
      // The lock check fails on an allowance whose migration folder is gone,
      // so a re-stamp proves every allowance moved before it returns.
      if (moved.length > 0) {
        const locks = Bun.spawnSync(
          ["bun", "scripts/check-migration-locks.ts", "--base", baseRef],
          { cwd: REPO_ROOT, stdout: "inherit", stderr: "inherit" },
        );
        if (locks.exitCode !== 0) {
          process.exit(1);
        }
      }
    }
    checkMigrationStamps({ baseRef, cwd: REPO_ROOT, now });
  } catch (error) {
    if (
      !(error instanceof StaleMigrationStampError) &&
      !(error instanceof MigrationOperationInProgressError) &&
      !(error instanceof MigrationRestampScopeError)
    ) {
      throw error;
    }
    console.error(error.message);
    process.exit(1);
  }
}
