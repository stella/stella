#!/usr/bin/env bun

import { panic } from "better-result";
import { Glob } from "bun";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  findMigrationTimestampViolations,
  MIGRATION_RESTAMP_COMMAND,
  MIGRATION_TIMESTAMP,
  MigrationOperationInProgressError,
  readMigrationBaseSnapshot,
} from "./migration-stamps";
import { PR_GENERATORS } from "./pr-regeneration";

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

/**
 * The files the CI regeneration may write. Autofix runs `--write` without
 * `--update-references` and checks its changes against these outputs. A local
 * re-stamp with `--update-references` moves every reference with the
 * migration instead (source such as an online step's `introducedBy`, tests,
 * and every file named after it), so no reference is re-stamped by hand.
 */
const GENERATOR_OUTPUTS: readonly string[] =
  PR_GENERATORS["migration-restamp"].outputs;

const HOUR = 3_600_000;
/** Stamps carry whole seconds, the finest unit the 14-digit name holds. */
const SECOND = 1000;

const REPO_ROOT = path.resolve(import.meta.dir, "..");

const stampToDate = (stamp: string) =>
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

const dateToStamp = (date: Date) =>
  date.toISOString().replace(/[-:T]/gu, "").slice(0, 14);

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
    panic(`git grep failed (${result.exitCode}): ${result.stderr.toString()}`);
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
const trackedNamedFiles = (cwd: string, name: string) => {
  const result = Bun.spawnSync(
    ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    panic(
      `git ls-files failed (${result.exitCode}): ${result.stderr.toString()}`,
    );
  }
  return [
    ...new Set(
      result.stdout
        .toString()
        .split("\0")
        .filter(Boolean)
        .filter((file) => {
          const base = path.posix.basename(file);
          return (
            base.slice(0, base.length - path.posix.extname(base).length) ===
            name
          );
        }),
    ),
  ];
};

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

export const restampMigrations = ({
  baseRef,
  cwd,
  updateReferences = false,
  forwardHours,
  now,
}: {
  baseRef: string;
  cwd: string;
  /**
   * Rewrite every tracked text reference to a moved migration and move every
   * file named after it, wherever it lives, not only the generator outputs.
   */
  updateReferences?: boolean;
  /**
   * Stamp every added migration at least this many whole hours after `now`
   * (and after the newest base migration), so later merges to the base do
   * not make it stale again before it lands.
   */
  forwardHours?: number;
  /**
   * The clock a re-stamp reads. Branches re-stamped against the same base at
   * different seconds get different stamps, so one landing does not leave
   * the others stamped at or before it.
   */
  now: Date;
}) => {
  if (
    forwardHours !== undefined &&
    (!Number.isSafeInteger(forwardHours) || forwardHours < 1)
  ) {
    throw new MigrationRestampUsageError(
      "forwardHours must be a positive whole number",
    );
  }
  const writableOutputs = GENERATOR_OUTPUTS.map((pattern) => new Glob(pattern));
  const snapshot = readMigrationBaseSnapshot({ baseRef, cwd });
  const stale = findMigrationTimestampViolations({
    addedDirectories: snapshot.changes.addedDirectories,
    baseDirectories: snapshot.baseDirectories,
  });
  if (stale.length === 0 && forwardHours === undefined) {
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
  // no earlier than the clock (plus --forward hours), in whole seconds. A
  // clock behind the base still yields a stamp after it.
  const clock =
    Math.floor(now.getTime() / SECOND) * SECOND + (forwardHours ?? 0) * HOUR;
  let earliest = Math.max(
    baseStamp === undefined
      ? Number.NEGATIVE_INFINITY
      : stampToDate(baseStamp).getTime() + SECOND,
    clock,
  );
  const moves = added.flatMap((directory) => {
    const stamp = MIGRATION_TIMESTAMP.exec(path.posix.basename(directory))?.at(
      1,
    );
    if (stamp === undefined) {
      panic(`Added migration ${directory} has no timestamp`);
    }
    const own = stampToDate(stamp).getTime();
    const target = Math.max(own, earliest);
    earliest = target + SECOND;
    return target === own ? [] : [{ directory, target: new Date(target) }];
  });
  const plan = moves.map(({ directory, target }) => {
    const oldName = path.posix.basename(directory);
    return {
      directory,
      oldName,
      newName: `${dateToStamp(target)}_${oldName.slice(15)}`,
      movedDirectory: `${path.posix.dirname(directory)}/${dateToStamp(target)}_${oldName.slice(15)}`,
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
  const outside = updateReferences
    ? []
    : [...referenceFiles, ...namedFiles.map(({ file }) => file)].filter(
        (file) => !writableOutputs.some((pattern) => pattern.match(file)),
      );
  if (outside.length > 0) {
    throw new MigrationRestampScopeError(
      `Migration references outside the re-stamp outputs; move them with the migration: ${MIGRATION_RESTAMP_COMMAND}: ${outside.join(", ")}`,
    );
  }
  // Stamps only move forward, and a target equal to a later migration's
  // current name means that migration moves too; renaming from the last move
  // vacates every destination first.
  for (const { directory, movedDirectory } of plan.toReversed()) {
    renameSync(path.join(cwd, directory), path.join(cwd, movedDirectory));
  }
  for (const { file, movedFile } of namedFiles.toReversed()) {
    renameSync(path.join(cwd, file), path.join(cwd, movedFile));
  }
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
}: {
  baseRef: string;
  cwd: string;
}) => {
  const snapshot = readMigrationBaseSnapshot({ baseRef, cwd });
  const stale = findMigrationTimestampViolations({
    addedDirectories: snapshot.changes.addedDirectories,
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

const usage =
  "Usage: bun scripts/migration-restamp.ts (--check|--write) --base <ref> [--update-references] [--forward <hours>]";

/**
 * `--update-references` and `--forward` apply to `--write` only; the CI
 * regeneration passes neither.
 */
export const parseRestampArguments = (arguments_: readonly string[]) => {
  const [mode, baseFlag, baseRef, ...options] = arguments_;
  if (
    (mode !== "--check" && mode !== "--write") ||
    baseFlag !== "--base" ||
    baseRef === undefined ||
    baseRef.startsWith("--")
  ) {
    throw new MigrationRestampUsageError(usage);
  }
  let updateReferences = false;
  let forwardHours: number | undefined;
  for (let index = 0; index < options.length; index += 1) {
    const option = options[index];
    if (option === "--update-references" && !updateReferences) {
      updateReferences = true;
    } else if (option === "--forward" && forwardHours === undefined) {
      const value = options[index + 1];
      if (value === undefined || !/^[1-9][0-9]{0,3}$/u.test(value)) {
        throw new MigrationRestampUsageError(
          `--forward takes a whole number of hours. ${usage}`,
        );
      }
      forwardHours = Number(value);
      index += 1;
    } else {
      throw new MigrationRestampUsageError(usage);
    }
  }
  if (mode === "--check" && (updateReferences || forwardHours !== undefined)) {
    throw new MigrationRestampUsageError(
      `--update-references and --forward apply to --write. ${usage}`,
    );
  }
  return { mode, baseRef, updateReferences, forwardHours };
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
  const { mode, baseRef, updateReferences, forwardHours } = parsed;
  try {
    if (mode === "--write") {
      const moved = restampMigrations({
        baseRef,
        cwd: REPO_ROOT,
        updateReferences,
        ...(forwardHours === undefined ? {} : { forwardHours }),
        now: new Date(),
      });
      for (const { oldName, newName } of moved) {
        console.log(`${oldName} -> ${newName}`);
      }
      // The lock check fails on an allowance whose migration folder is gone,
      // so a local re-stamp proves every allowance moved before it returns.
      if (moved.length > 0 && updateReferences) {
        const locks = Bun.spawnSync(
          ["bun", "scripts/check-migration-locks.ts", "--base", baseRef],
          { cwd: REPO_ROOT, stdout: "inherit", stderr: "inherit" },
        );
        if (locks.exitCode !== 0) {
          process.exit(1);
        }
      }
    }
    checkMigrationStamps({ baseRef, cwd: REPO_ROOT });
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
