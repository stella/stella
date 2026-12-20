import { panic } from "better-result";
import { execFileSync } from "node:child_process";
import path from "node:path";

import {
  isPathInside,
  repoRelativePath,
} from "../packages/portable-path/src/index.ts";
import { trackedPaths } from "../packages/scripts/src/git-tracked-paths.ts";
import { canonicalBaseRef } from "./canonical-base.ts";
import { GUARD_ROLLOUTS, type GuardRollout } from "./guard-rollout-policy.ts";

export const changedLineNumbers = (diff: string): ReadonlySet<number> => {
  const lines = new Set<number>();
  for (const match of diff.matchAll(
    /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gmu,
  )) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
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
const lineCache = new Map<string, ChangedLines>();
let mergeBase: string | undefined;
const comparisonBaseRef = (): string => {
  const override = process.env["RATCHET_BASE_REF"];
  if (override !== undefined && override !== "") {
    return override;
  }
  const canonical = canonicalBaseRef(ROOT);
  return canonical.type === "ok"
    ? canonical.ref
    : panic(`${canonical.detail} (the lint takes RATCHET_BASE_REF first)`);
};
const guardMergeBase = () => {
  mergeBase ??= execFileSync(
    "git",
    ["merge-base", comparisonBaseRef(), "HEAD"],
    {
      cwd: ROOT,
      encoding: "utf-8",
      maxBuffer: 2 ** 30,
    },
  ).trim();
  return mergeBase;
};

const changedLinesFor = (file: string): ChangedLines => {
  if (lineCache.has(file)) {
    return lineCache.get(file);
  }
  const tracked = trackedPaths(ROOT, { pathspecs: [file] });
  // Untracked files (including isolated lint fixtures) are entirely new.
  if (tracked.length === 0) {
    return EVERY_LINE;
  }
  const diff = execFileSync(
    "git",
    ["diff", "--no-ext-diff", "--unified=0", guardMergeBase(), "--", file],
    {
      cwd: ROOT,
      encoding: "utf-8",
      maxBuffer: 2 ** 30,
    },
  );
  const lines = diff === "" ? undefined : changedLineNumbers(diff);
  lineCache.set(file, lines);
  return lines;
};

type GuardFileOptions = {
  guard: string;
  rollouts?: readonly GuardRollout[];
  file: string;
  changedLines?: ReadonlyMap<string, ReadonlySet<number>>;
};

/**
 * `STELLA_GUARD_SCOPE` widens changed-lines rollouts to every line: `all` of
 * them, or the one it names. A name no rollout has would widen nothing and
 * read as clean, so it panics.
 */
const ALL_GUARDS = "all";
const isFullScope = (
  guard: string,
  rollouts: readonly GuardRollout[],
): boolean => {
  const scope = process.env["STELLA_GUARD_SCOPE"];
  if (scope === undefined || scope === "") {
    return false;
  }
  if (scope !== ALL_GUARDS && !rollouts.some(({ id }) => id === scope)) {
    return panic(`STELLA_GUARD_SCOPE names no guard rollout: ${scope}`);
  }
  return scope === ALL_GUARDS || scope === guard;
};

const checksEveryLine = (guard: string, rollouts: readonly GuardRollout[]) => {
  const rollout = rollouts.find(({ id }) => id === guard);
  if (rollout === undefined) {
    return panic(`Unregistered guard rollout: ${guard}`);
  }
  return rollout.type !== "changed-lines" || isFullScope(guard, rollouts);
};

// Avoid a Git process per source when a guard can batch its inputs.
export const guardCandidatePaths = (guard: string) =>
  checksEveryLine(guard, GUARD_ROLLOUTS)
    ? trackedPaths(ROOT)
    : execFileSync(
        "git",
        [
          "diff",
          "--no-ext-diff",
          "--name-only",
          "-z",
          "--diff-filter=ACMRT",
          guardMergeBase(),
          "--",
        ],
        { cwd: ROOT, encoding: "utf-8", maxBuffer: 2 ** 30 },
      )
        .split("\0")
        .filter(Boolean);

// A passing deadline does not widen the scope: that would fail changes that
// never touched the guarded line. scripts/dated-waivers.ts owns the deadline,
// and healing restores `type: "full"` once the full check passes.
const enforcedLines = ({
  guard,
  rollouts = GUARD_ROLLOUTS,
  file,
  changedLines,
}: GuardFileOptions): ChangedLines => {
  if (checksEveryLine(guard, rollouts)) {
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
  const relative = path.isAbsolute(file) ? repoRelativePath(ROOT, file) : file;
  return changedLines === undefined
    ? changedLinesFor(relative)
    : changedLines.get(relative);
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
