import { panic } from "better-result";
import { readFileSync } from "node:fs";
import path from "node:path";

// Every Git read targets repoRoot: hooks export repository selectors such as
// GIT_DIR, which would otherwise redirect it to the caller's repository.
export const ledgerGitEnv = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        !entry[0].startsWith("GIT_") && entry[1] !== undefined,
    ),
  );

export type NormalizeBaseEntriesOptions = {
  entries: readonly string[];
  baseCommit: string;
  /** The ledger being checked: a copy only relocates a site its source no longer lists. */
  current: readonly string[];
};

type RelocateLedgerEntriesOptions = NormalizeBaseEntriesOptions & {
  repoRoot: string;
  pathIndex?: number;
  movesSince?: LedgerGit["movesSince"];
};

const FILE_MOVE = { rename: "rename", copy: "copy" } as const;

type FileMove = {
  type: (typeof FILE_MOVE)[keyof typeof FILE_MOVE];
  to: string;
};

type FileMoves = ReadonlyMap<string, FileMove>;

type ReadFileMovesOptions = { baseCommit: string; repoRoot: string };

const readFileMoves = ({
  baseCommit,
  repoRoot,
}: ReadFileMovesOptions): FileMoves => {
  const diff = Bun.spawnSync(
    [
      "git",
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      "--find-copies",
      "--diff-filter=RC",
      baseCommit,
      "--",
    ],
    { cwd: repoRoot, env: ledgerGitEnv(), stderr: "pipe" },
  );
  if (diff.exitCode !== 0) {
    return panic(`Cannot read ledger renames: ${diff.stderr.toString()}`);
  }
  const diffFields = diff.stdout.toString().split("\0");
  const moves = new Map<string, FileMove>();
  for (let index = 0; index < diffFields.length - 1; index += 3) {
    const status = diffFields.at(index);
    const from = diffFields.at(index + 1);
    const to = diffFields.at(index + 2);
    if (status === undefined || !/^[CR]\d+$/u.test(status) || !from || !to) {
      return panic("Malformed ledger rename record");
    }
    const type = status.startsWith("R") ? FILE_MOVE.rename : FILE_MOVE.copy;
    // A rename moves the source itself; it outranks any copy of it.
    if (moves.get(from)?.type !== FILE_MOVE.rename) {
      moves.set(from, { type, to });
    }
  }
  return moves;
};

/** What the comparison reads from Git; one instance reads each answer once. */
export type LedgerGit = {
  commitOf: (ref: string) => string | undefined;
  mergeBaseWith: (commit: string) => string;
  movesSince: (commit: string) => FileMoves;
};

const once = <T>(read: (key: string) => T) => {
  const answers = new Map<string, { answer: T }>();
  return (key: string): T => {
    const known = answers.get(key) ?? { answer: read(key) };
    answers.set(key, known);
    return known.answer;
  };
};

/** For the ledgers of one run: the checkout must not change while it is used. */
export const createLedgerGit = (repoRoot: string): LedgerGit => ({
  commitOf: once((ref) => {
    const resolved = Bun.spawnSync(
      [
        "git",
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${ref}^{commit}`,
      ],
      { cwd: repoRoot, env: ledgerGitEnv(), stderr: "pipe" },
    );
    return resolved.exitCode === 0
      ? resolved.stdout.toString().trim()
      : undefined;
  }),
  mergeBaseWith: once((commit) =>
    ledgerMergeBase({ repoRoot, baseRef: commit }),
  ),
  movesSince: once((baseCommit) => readFileMoves({ baseCommit, repoRoot })),
});

export const relocateLedgerEntries = ({
  entries,
  baseCommit,
  current,
  repoRoot,
  pathIndex = 0,
  movesSince,
}: RelocateLedgerEntriesOptions): string[] => {
  const moves =
    movesSince?.(baseCommit) ?? readFileMoves({ baseCommit, repoRoot });
  const listed = new Set(current);
  // A move keeps every other field and cannot add a site. A copy is an
  // extraction only when the source entry is gone; a source that keeps its
  // site keeps its entry, and the copy cannot list it a second time.
  return entries.map((entry) => {
    const fields = entry.split("::");
    const move = moves.get(fields[pathIndex] ?? "");
    if (
      move === undefined ||
      (move.type === FILE_MOVE.copy && listed.has(entry))
    ) {
      return entry;
    }
    fields[pathIndex] = move.to;
    return fields.join("::");
  });
};

type LedgerMergeBaseOptions = { repoRoot: string; baseRef: string };

export const ledgerMergeBase = ({
  repoRoot,
  baseRef,
}: LedgerMergeBaseOptions): string => {
  const result = Bun.spawnSync(["git", "merge-base", "HEAD", baseRef], {
    cwd: repoRoot,
    env: ledgerGitEnv(),
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    return panic(
      `Ledger comparison requires a fetched ${baseRef} with shared history: ${result.stderr.toString().trim()}`,
    );
  }
  return result.stdout.toString().trim();
};

type ReadFileAtCommitOptions = {
  repoRoot: string;
  commit: string;
  file: string;
};

/**
 * A file as a commit holds it, or null when the commit has no such file: it
 * predates the file. Any other failure must not pass as "nothing to compare".
 */
export const readFileAtCommit = ({
  repoRoot,
  commit,
  file,
}: ReadFileAtCommitOptions): string | null => {
  const git = (args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: repoRoot,
      env: ledgerGitEnv(),
      stderr: "pipe",
      stdout: "pipe",
    });
  const shown = git(["show", `${commit}:${file}`]);
  if (shown.exitCode === 0) {
    return shown.stdout.toString();
  }
  const listed = git(["ls-tree", "--name-only", commit, "--", file]);
  return listed.exitCode === 0 && listed.stdout.toString().trim() === ""
    ? null
    : panic(
        `Cannot read ${file} at ${commit}: ${shown.stderr.toString().trim()}. Make the commit's files local with \`bash scripts/prefetch-comparison-objects.sh ${commit} -- ${file}\`, then run the check again.`,
      );
};

type ReadBaseLedgerOptions = {
  baseRef: string;
  ledgerRel: string;
  repoRoot: string;
  parseLedger: (text: string, label: string) => string[];
  normalizeBaseEntries?:
    ((options: NormalizeBaseEntriesOptions) => string[]) | undefined;
};

type CompareLedgerMembershipOptions = ReadBaseLedgerOptions & {
  current: readonly string[];
  git: LedgerGit;
};

type CompareLedgerMembershipResult =
  { type: "unresolved-base" } | { type: "compared"; added: string[] };

const compareLedgerMembership = ({
  baseRef,
  current,
  git,
  ledgerRel,
  repoRoot,
  parseLedger,
  normalizeBaseEntries,
}: CompareLedgerMembershipOptions): CompareLedgerMembershipResult => {
  const tip = git.commitOf(baseRef);
  if (tip === undefined) {
    return { type: "unresolved-base" };
  }
  // A branch answers only for what it adds on top of its fork point: an entry
  // the base removed after the fork is the base's shrink, not growth here; the
  // merge group contains the base, so it checks the merged ledger against the
  // tip. The tip still counts, so an entry the base itself added since is
  // never reported against the branch. A commit the base contains is its own
  // fork point, so only edits on top of it count. Unrelated history panics.
  const commits = [...new Set([git.mergeBaseWith(tip), tip])];
  const known = commits.flatMap((commit) => {
    const entries = readBaseLedger({
      baseRef: commit,
      ledgerRel,
      repoRoot,
      parseLedger,
    });
    return entries === null
      ? []
      : [
          normalizeBaseEntries?.({ entries, baseCommit: commit, current }) ??
            entries,
        ];
  });
  return {
    type: "compared",
    added: addedEntries(current, known.length === 0 ? null : known.flat()),
  };
};

const readBaseLedger = ({
  baseRef,
  ledgerRel,
  repoRoot,
  parseLedger,
}: ReadBaseLedgerOptions): string[] | null => {
  const result = Bun.spawnSync(["git", "show", `${baseRef}:${ledgerRel}`], {
    cwd: repoRoot,
    env: ledgerGitEnv(),
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString();
    if (/exists on disk, but not in|does not exist in/u.test(stderr)) {
      return null;
    }
    return panic(`git show ${baseRef}:${ledgerRel} failed: ${stderr}`);
  }
  return parseLedger(result.stdout.toString(), `${baseRef}:${ledgerRel}`);
};

const isReasonedEntry = (
  entry: unknown,
): entry is { id: string; reason: string } =>
  typeof entry === "object" &&
  entry !== null &&
  "id" in entry &&
  typeof entry.id === "string" &&
  "reason" in entry &&
  typeof entry.reason === "string" &&
  entry.reason.trim().length > 0;

/** The ids of a `[{ id, reason }]` ledger whose every reason is non-blank. */
export const parseReasonedLedger = (text: string, label: string): string[] => {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed) || !parsed.every(isReasonedEntry)) {
    panic(`${label} must be a reasoned ledger`);
  }
  return parsed.map((entry) => entry.id);
};

export const addedEntries = (
  current: readonly string[],
  base: readonly string[] | null,
): string[] => {
  if (base === null) {
    return [];
  }
  const known = new Set(base);
  return current.filter((entry) => !known.has(entry));
};

const selfTestLedgerMembership = (label: string): number => {
  const failures: string[] = [];
  if (addedEntries(["a::x"], null).length !== 0) {
    failures.push("a base without a ledger must accept every entry");
  }
  if (addedEntries(["a::x"], ["a::x", "b::y"]).length !== 0) {
    failures.push("a shrunk ledger must pass");
  }
  const swapped = addedEntries(["a::x", "c::z"], ["a::x", "b::y"]);
  if (swapped.length !== 1 || swapped[0] !== "c::z") {
    failures.push("a swapped entry must be reported");
  }
  if (failures.length === 0) {
    console.log(`${label} --self-test: PASS`);
    return 0;
  }
  for (const failure of failures) {
    console.error(`  ${failure}`);
  }
  return 1;
};

type RunLedgerMembershipGuardOptions = {
  ledgerRel: string;
  repoRoot: string;
  parseLedger: (text: string, label: string) => string[];
  normalizeBaseEntries?: ReadBaseLedgerOptions["normalizeBaseEntries"];
  label: string;
  remediation: string;
  args?: readonly string[];
  log?: (message: string) => void;
  error?: (message: string) => void;
  /** Shared by the ledgers of one run. */
  git?: LedgerGit;
  reviewedEntryAdmission?:
    | {
        type: "reasoned";
        entries: readonly { id: string; reason: string }[];
      }
    | undefined;
};

/**
 * A ledger keyed by file path follows the files the branch moves: a base entry
 * for a moved file counts under its new path (`relocateLedgerEntries`), so a
 * move is never new debt. A ledger whose path is not its first field passes
 * its own `normalizeBaseEntries`.
 */
export const runLedgerMembershipGuard = ({
  ledgerRel,
  repoRoot,
  parseLedger,
  normalizeBaseEntries,
  label,
  remediation,
  args = process.argv.slice(2),
  log = console.log,
  error = console.error,
  git = createLedgerGit(repoRoot),
  reviewedEntryAdmission,
}: RunLedgerMembershipGuardOptions): number => {
  if (args[0] === "--self-test") {
    return selfTestLedgerMembership(`check-${label}-ledger`);
  }
  const baseIndex = args.indexOf("--base");
  const baseRef = baseIndex === -1 ? "origin/main" : args[baseIndex + 1];
  if (baseRef === undefined || baseRef === "") {
    error("--base requires a ref");
    return 2;
  }

  const current = parseLedger(
    readFileSync(path.join(repoRoot, ledgerRel), "utf-8"),
    ledgerRel,
  );
  const comparison = compareLedgerMembership({
    baseRef,
    current,
    git,
    ledgerRel,
    repoRoot,
    parseLedger,
    normalizeBaseEntries:
      normalizeBaseEntries ??
      ((options) =>
        relocateLedgerEntries({
          ...options,
          repoRoot,
          movesSince: git.movesSince,
        })),
  });
  if (comparison.type === "unresolved-base") {
    error(
      `${label} ledger: base ${baseRef} could not be resolved; membership cannot be checked.`,
    );
    return 2;
  }
  const { added } = comparison;
  const reviewedById = new Map(
    reviewedEntryAdmission?.entries.map(({ id, reason }) => [id, reason]),
  );
  const admitted: { id: string; reason: string }[] = [];
  const refused: string[] = [];
  for (const id of added) {
    const reason = reviewedById.get(id);
    if (reason === undefined || reason.trim().length === 0) {
      refused.push(id);
      continue;
    }
    admitted.push({ id, reason });
  }
  for (const { id, reason } of admitted) {
    log(`reviewed entry admitted: ${id} (${reason})`);
  }
  if (refused.length === 0) {
    log(
      `${label} ledger: OK. ${current.length} entries, ${admitted.length === 0 ? "none new" : `${admitted.length} reviewed`} vs ${baseRef}.`,
    );
    return 0;
  }
  error(
    `${label} ledger: ${refused.length} entries are not in ${baseRef}. The ledger only shrinks; ${remediation}:`,
  );
  for (const entry of refused) {
    error(`  ${entry}`);
  }
  return 1;
};
