import { TaggedError } from "better-result";
import path from "node:path";

import { trackedPaths } from "@stll/scripts/src/git-tracked-paths";

import { buildImportGraph } from "./api-test-impact";

class HelperSearchError extends TaggedError("HelperSearchError")<{
  message: string;
}> {}

const MODULE = /\.[cm]?[jt]sx?$/u;
const TEST = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
/** Shared test code: a test directory, a test package, or `x.test-y.ts`. */
const HELPER =
  /(?:^|\/)(?:tests?|__tests__|testing|property-testing|test-state)\/|\.test-[a-z-]+\.[cm]?[jt]sx?$/u;

const isHelperFile = (file: string) => !TEST.test(file) && HELPER.test(file);

const isHelper = (file: string) => MODULE.test(file) && isHelperFile(file);

/**
 * The word an import of the module must contain. An index module is imported by
 * the name of its directory, or of its package when that directory is `src`.
 */
const importedName = (file: string): string => {
  const { dir, name } = path.posix.parse(file);
  if (name !== "index") {
    return name;
  }
  return path.posix.basename(
    path.posix.basename(dir) === "src" ? path.posix.dirname(dir) : dir,
  );
};

const mentioning = (root: string, name: string): string[] => {
  const child = Bun.spawnSync(
    ["git", "grep", "-lzF", "-e", name, "--", "*.ts", "*.tsx"],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  // Git answers 1 when nothing matches.
  if (child.exitCode !== 0 && child.exitCode !== 1) {
    throw new HelperSearchError({
      message: `git grep failed: ${child.stderr.toString()}`,
    });
  }
  return child.stdout.toString().split("\0").filter(Boolean);
};

type ReachedOptions = {
  root: string;
  changed: readonly string[];
};

/**
 * The changed files of shared test code, with the data beside it, and with what
 * the change deleted or moved away (`changed` names both ends of a move).
 */
export const changedHelperFiles = (changed: readonly string[]): string[] =>
  changed.filter(isHelperFile);

/**
 * The unchanged test files that import a changed test helper, directly or
 * through other helpers, each with that helper. A file that only looks like an
 * importer is dropped by the import graph.
 */
export const testsReachedByHelpers = ({
  root,
  changed,
}: ReachedOptions): ReadonlyMap<string, string> => {
  const present = new Set(trackedPaths(root));
  const unchanged = (file: string) => !changed.includes(file);
  const reached = new Map<string, string>();
  const origins = new Map(
    changed
      .filter((file) => isHelper(file) && present.has(file))
      .map((file) => [file, file]),
  );
  // A map also visits the entries added while it is walked.
  for (const [helper, origin] of origins) {
    const candidates = mentioning(root, importedName(helper)).filter(
      (file) => unchanged(file) && (TEST.test(file) || isHelper(file)),
    );
    const { dependencies } = buildImportGraph(root, candidates, "direct");
    for (const file of candidates) {
      if (!dependencies(file).includes(helper)) {
        continue;
      }
      const found = TEST.test(file) ? reached : origins;
      if (!found.has(file)) {
        found.set(file, origin);
      }
    }
  }
  return reached;
};
