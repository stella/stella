// The repo's hand-written source surface, shared by the guards that scan it.
//
// Extracted so the ratchet's suppression budgets (scripts/ratchet.ts) and the
// security-tier waiver ledger (scripts/suppression-waivers.ts) cannot scan
// different file sets: a directive one guard sees and the other does not is a
// budgeted-but-unledgered suppression, exactly the hole both exist to close.

import { panic } from "better-result";

import { OXLINT_IGNORE_PATTERNS } from "./oxlint-ignore-patterns";

const LINTED_EXTENSIONS = "{ts,tsx,mts,cts,js,jsx,mjs,cjs}";

// Every hand-written source file in the repo: whatever oxlint lints, since a
// disable directive anywhere it lints silences a rule. Used by metrics that
// guard a property of the code itself rather than an app convention.
//
// Deliberately not limited to `src`: a super-linear regex in an ingestion,
// backfill or codegen script blocks the same event loop as one in a handler,
// and a metric that claims to be repo-wide has to mean it.
//
// `**` does not descend into dot directories, so the linted ones are named;
// source-globs.test.ts fails when oxlint lints a tracked file none reaches.
export const ALL_SOURCE_GLOBS = [
  `**/*.${LINTED_EXTENSIONS}`,
  `.claude/mcp/**/*.${LINTED_EXTENSIONS}`,
  `.github/**/*.${LINTED_EXTENSIONS}`,
  `.oxlint-plugins/**/*.${LINTED_EXTENSIONS}`,
] as const;

type IgnoreRule = { readonly glob: Bun.Glob; readonly directoryOnly: boolean };

// oxlint reads its ignore patterns with .gitignore rules: a trailing slash
// limits a pattern to directories, and a pattern without an inner slash
// matches at any depth. A negation would need the full rule set, so none is
// accepted.
const ignoreRule = (pattern: string): IgnoreRule => {
  if (pattern.startsWith("!")) {
    return panic(`Negated lint ignore pattern is not supported: ${pattern}`);
  }
  const directoryOnly = pattern.endsWith("/");
  const body = (directoryOnly ? pattern.slice(0, -1) : pattern).replace(
    /^\//u,
    "",
  );
  const anchored = pattern.replace(/\/$/u, "").includes("/");
  return {
    glob: new Bun.Glob(anchored ? body : `**/${body}`),
    directoryOnly,
  };
};

const IGNORE_RULES = OXLINT_IGNORE_PATTERNS.map(ignoreRule);
const FILE_IGNORE_RULES = IGNORE_RULES.filter(
  ({ directoryOnly }) => !directoryOnly,
);
const ignoredDirectories = new Map<string, boolean>();

// oxlint skips a path when an ignore pattern matches it or any directory
// above it. Directory answers are cached: every file below one shares them.
const isIgnoredDirectory = (directory: string): boolean => {
  const cached = ignoredDirectories.get(directory);
  if (cached !== undefined) {
    return cached;
  }
  const slash = directory.lastIndexOf("/");
  const ignored =
    (slash !== -1 && isIgnoredDirectory(directory.slice(0, slash))) ||
    IGNORE_RULES.some(({ glob }) => glob.match(directory));
  ignoredDirectories.set(directory, ignored);
  return ignored;
};

export const isIgnoredByLint = (file: string): boolean => {
  const slash = file.lastIndexOf("/");
  return (
    (slash !== -1 && isIgnoredDirectory(file.slice(0, slash))) ||
    FILE_IGNORE_RULES.some(({ glob }) => glob.match(file))
  );
};

// Never hand-edited or never linted, so never budgeted: files oxlint skips,
// generated declarations and modules, and lint-rule fixtures, whose
// directives are the rules' test inputs.
const isGeneratedSource = (file: string): boolean =>
  isIgnoredByLint(file) ||
  /\.d\.[cm]?ts$/u.test(file) ||
  /\.gen\./u.test(file) ||
  file.startsWith(".oxlint-plugins/__fixtures__/");

export const isExcludedSource = (file: string): boolean =>
  isGeneratedSource(file) ||
  /\.test\./u.test(file) ||
  // `*.type-test.ts` asserts on types at compile time. It is a test the type
  // checker runs, and the hyphen keeps it out of the `.test.` pattern above.
  /\.type-test\./u.test(file) ||
  /\.spec\./u.test(file) ||
  file.includes("/tests/") ||
  file.includes("/__tests__/") ||
  // The browser suites: tests by location, whatever their file names.
  file.includes("/e2e/");

// The same surface with test files KEPT. A rule that oxlint enables only on
// tests must be budgeted over tests: scanning it with `isExcludedSource` would
// leave the budget structurally unable to count a single one of its
// directives, so a committed zero would stay green no matter how many
// suppressions land.
export const isExcludedTestInclusiveSource = isGeneratedSource;

// Repo-relative paths of every scannable source file under `root`. With
// `tracked`, only those paths: oxlint skips what Git ignores, and an untracked
// local file is not part of the change under review.
export const scanSourceFiles = (
  root: string,
  tracked?: ReadonlySet<string>,
): readonly string[] => {
  const seen = new Set<string>();
  for (const glob of ALL_SOURCE_GLOBS) {
    for (const rel of new Bun.Glob(glob).scanSync(root)) {
      if (
        (tracked === undefined || tracked.has(rel)) &&
        !isExcludedSource(rel)
      ) {
        seen.add(rel);
      }
    }
  }
  return [...seen].toSorted();
};
