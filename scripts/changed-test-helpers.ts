import { TaggedError } from "better-result";
import path from "node:path";

import { trackedPaths } from "@stll/scripts/src/git-tracked-paths";
import { regExpEscape } from "@stll/text-normalize";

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
 * What `git grep` must find in a file that imports the module. An index module
 * may go unnamed: its import ends in `index`, in the name of its directory, in
 * that of its package when the directory is `src`, or in dots alone.
 */
const importPattern = (file: string): readonly string[] => {
  const { dir, name } = path.posix.parse(file);
  if (name !== "index") {
    return ["-F", "-e", name];
  }
  const directory = path.posix.basename(dir);
  const names = [
    directory,
    ...(directory === "src"
      ? [path.posix.basename(path.posix.dirname(dir))]
      : []),
  ]
    .filter(Boolean)
    .map((part) => regExpEscape(part));
  const endings = [
    String.raw`index(\.[cm]?[jt]sx?)?`,
    String.raw`\.{1,2}`,
    ...names,
  ];
  return [
    "-P",
    "-e",
    // The formatter may put the specifier of a long import on its own line.
    String.raw`(from|import|require|^)[\s(]*["']([^"']*/)?(${endings.join("|")})/?["']`,
  ];
};

const possibleImporters = (root: string, file: string): string[] => {
  const child = Bun.spawnSync(
    ["git", "grep", "-lz", ...importPattern(file), "--", "*.ts", "*.tsx"],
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
    const candidates = possibleImporters(root, helper).filter(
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
