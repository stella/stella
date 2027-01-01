import { panic } from "better-result";
import { execFileSync } from "node:child_process";
import path from "node:path";

import {
  isPathInside,
  repoRelativePath,
} from "../packages/portable-path/src/index.ts";
import {
  repositoryGitEnv,
  trackedPaths,
  unmergedEntries,
} from "../packages/scripts/src/git-tracked-paths.ts";
import { canonicalBaseRef } from "./canonical-base.ts";
import { type GuardRollout, guardRolloutById } from "./guard-rollout-policy.ts";

export const changedLineNumbers = (
  diff: string,
  side: "base" | "head" = "head",
): ReadonlySet<number> => {
  const lines = new Set<number>();
  for (const match of diff.matchAll(
    /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gmu,
  )) {
    const offset = side === "base" ? 1 : 3;
    const start = Number(match[offset]);
    const count = Number(match[offset + 1] ?? 1);
    for (let line = start; line < start + count; line++) {
      lines.add(line);
    }
  }
  return lines;
};

const ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURE_ROOT = path.join(ROOT, ".oxlint-plugins", "__fixtures__");

/**
 * The lines a file gained. A file that only lost lines gained none, and an
 * unchanged file has no entry at all.
 */
type ChangedLines = ReadonlySet<number> | undefined;

const EVERY_LINE: ReadonlySet<number> = new Set([Number.POSITIVE_INFINITY]);
export const comparisonBaseRef = (): string => {
  const override = process.env["RATCHET_BASE_REF"];
  if (override !== undefined && override !== "") {
    return override;
  }
  const canonical = canonicalBaseRef(ROOT);
  return canonical.type === "ok"
    ? canonical.ref
    : panic(`${canonical.detail} (the lint takes RATCHET_BASE_REF first)`);
};
// A single-file lint should not scan the checkout. After a handful of files,
// one index read and a name-only diff avoid two subprocesses per clean file.
// Only open patches for the files whose line numbers are actually queried.
const INDIVIDUAL_PROBES = 6;
export const createChangedLineReader = ({
  root,
  baseRef,
}: {
  root: string;
  baseRef: string;
}) => {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: repositoryGitEnv(),
      encoding: "utf-8",
      maxBuffer: 2 ** 30,
    });
  const mergeBase = git(["merge-base", baseRef, "HEAD"]).trim();
  const diff = ["diff", "--no-ext-diff", "--no-renames"];
  const cache = new Map<string, ChangedLines>();
  let pathScopedOnly = false;
  let snapshot: { tracked: Set<string>; changed: Set<string> } | undefined;

  const read = (file: string): ChangedLines => {
    if (!snapshot && !pathScopedOnly && cache.size >= INDIVIDUAL_PROBES) {
      // A full index read rejects conflicts anywhere in the checkout. During
      // a merge, preserve that rejection only for the path being inspected.
      pathScopedOnly = unmergedEntries(root).length > 0;
      if (!pathScopedOnly) {
        snapshot = {
          tracked: new Set(trackedPaths(root)),
          changed: new Set(
            git([...diff, "--name-only", "-z", mergeBase, "--"]).split("\0"),
          ),
        };
      }
    }
    const literal = `:(top,literal)${file}`;
    const tracked = snapshot
      ? snapshot.tracked.has(file)
      : trackedPaths(root, { pathspecs: [literal] }).includes(file);
    if (!tracked) {
      return EVERY_LINE;
    }
    if (snapshot && !snapshot.changed.has(file)) {
      return undefined;
    }
    const patch = git([...diff, "--unified=0", mergeBase, "--", literal]);
    return patch === "" ? undefined : changedLineNumbers(patch);
  };
  return (file: string) => {
    if (!cache.has(file)) {
      cache.set(file, read(file));
    }
    return cache.get(file);
  };
};
let changedLinesFor: ReturnType<typeof createChangedLineReader> | undefined;

type GuardFileOptions = {
  guard: string;
  rollouts?: readonly GuardRollout[];
  file: string;
  changedLines?: ReadonlyMap<string, ReadonlySet<number>>;
};

const findRollout = (
  guard: string,
  rollouts: readonly GuardRollout[] | undefined,
) =>
  rollouts === undefined
    ? guardRolloutById(guard)
    : rollouts.find(({ id }) => id === guard);

/**
 * `STELLA_GUARD_SCOPE` widens changed-lines rollouts to every line: `all` of
 * them, or the one it names. A name no rollout has would widen nothing and
 * read as clean, so it panics.
 */
const ALL_GUARDS = "all";
const isFullScope = (
  guard: string,
  rollouts: readonly GuardRollout[] | undefined,
): boolean => {
  const scope = process.env["STELLA_GUARD_SCOPE"];
  if (scope === undefined || scope === "") {
    return false;
  }
  if (scope !== ALL_GUARDS && !findRollout(scope, rollouts)) {
    return panic(`STELLA_GUARD_SCOPE names no guard rollout: ${scope}`);
  }
  return scope === ALL_GUARDS || scope === guard;
};

// A passing deadline does not widen the scope: that would fail changes that
// never touched the guarded line. scripts/dated-waivers.ts owns the deadline,
// and healing restores `type: "full"` once the full check passes.
const enforcedLines = ({
  guard,
  rollouts,
  file,
  changedLines,
}: GuardFileOptions): ChangedLines => {
  const rollout = findRollout(guard, rollouts);
  if (rollout === undefined) {
    return panic(`Unregistered guard rollout: ${guard}`);
  }
  if (rollout.type !== "changed-lines" || isFullScope(guard, rollouts)) {
    return EVERY_LINE;
  }
  // Expected-violation directives must remain used even in unchanged fixtures.
  if (isPathInside(FIXTURE_ROOT, path.resolve(ROOT, file))) {
    return EVERY_LINE;
  }
  // Files outside the checkout have no merge-base history (isolated lint fixtures).
  if (
    changedLines === undefined &&
    !isPathInside(ROOT, path.resolve(ROOT, file))
  ) {
    return EVERY_LINE;
  }
  const relative = repoRelativePath(ROOT, path.resolve(ROOT, file));
  if (changedLines !== undefined) {
    return changedLines.get(relative);
  }
  changedLinesFor ??= createChangedLineReader({
    root: ROOT,
    baseRef: comparisonBaseRef(),
  });
  return changedLinesFor(relative);
};

export const guardEnforcesLine = ({
  line,
  ...options
}: GuardFileOptions & { line: number }): boolean => {
  const lines = enforcedLines(options);
  return (
    lines?.has(Number.POSITIVE_INFINITY) === true || lines?.has(line) === true
  );
};

/** For a finding about a whole file: any change to the file enforces it. */
export const guardEnforcesFile = (options: GuardFileOptions): boolean =>
  enforcedLines(options) !== undefined;
