// The legacy revision ledger only shrinks: a branch may not add an id or
// change a revision, so a new online migration entry cannot keep a
// hand-picked integer. It names its migration instead
// (apps/api/src/db/online-migration-entries.md). An id leaves the ledger only
// with its entry: a surviving legacy entry that dropped its revision would
// run behind every legacy entry instead of in its frozen place.
//
//   bun scripts/check-online-migration-legacy-revisions.ts --base <ref>

import { panic } from "better-result";
import { existsSync } from "node:fs";
import path from "node:path";

import {
  ledgerGitEnv,
  ledgerMergeBase,
  runLedgerMembershipGuard,
} from "./ledger-membership";
import {
  LEGACY_REVISIONS_LEDGER,
  parseLegacyRevisions,
} from "./online-migration-legacy-revisions";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const ENTRIES = "apps/api/src/db/online-migration-entries";

/** Ledger ids the branch removed whose entry file is still in the tree. */
const removedWhileEntrySurvives = ({
  base,
  current,
  entryExists,
}: {
  base: Iterable<string>;
  current: ReadonlySet<string>;
  entryExists: (id: string) => boolean;
}): string[] => [...base].filter((id) => !current.has(id) && entryExists(id));

const baseLedgerIds = (baseRef: string): string[] => {
  const mergeBase = ledgerMergeBase({ repoRoot: REPO_ROOT, baseRef });
  const shown = Bun.spawnSync(
    ["git", "show", `${mergeBase}:${LEGACY_REVISIONS_LEDGER}`],
    { cwd: REPO_ROOT, env: ledgerGitEnv(), stdout: "pipe", stderr: "pipe" },
  );
  if (shown.exitCode !== 0) {
    const stderr = shown.stderr.toString();
    // No ledger at the base: nothing was removed from it. Any other failure
    // stops the check rather than reading as an empty base.
    if (/exists on disk, but not in|does not exist in/u.test(stderr)) {
      return [];
    }
    return panic(
      `git show ${mergeBase}:${LEGACY_REVISIONS_LEDGER} failed: ${stderr}`,
    );
  }
  return [
    ...parseLegacyRevisions(
      shown.stdout.toString(),
      `${mergeBase}:${LEGACY_REVISIONS_LEDGER}`,
    ).keys(),
  ];
};

if (import.meta.main) {
  const membership = runLedgerMembershipGuard({
    ledgerRel: LEGACY_REVISIONS_LEDGER,
    repoRoot: REPO_ROOT,
    parseLedger: (text, label) =>
      [...parseLegacyRevisions(text, label)].map(
        ([id, revision]) => `${id}::${revision}`,
      ),
    label: "online-migration-legacy-revisions",
    remediation:
      "give the entry `introducedBy` (its migration folder) instead of a revision",
  });
  if (membership !== 0 || process.argv[2] === "--self-test") {
    process.exit(membership);
  }
  const args = process.argv.slice(2);
  const baseIndex = args.indexOf("--base");
  const baseRef =
    baseIndex === -1 ? "origin/main" : (args[baseIndex + 1] ?? "");
  const current = new Set(
    parseLegacyRevisions(
      await Bun.file(path.join(REPO_ROOT, LEGACY_REVISIONS_LEDGER)).text(),
      LEGACY_REVISIONS_LEDGER,
    ).keys(),
  );
  const surviving = removedWhileEntrySurvives({
    base: baseLedgerIds(baseRef),
    current,
    entryExists: (id) => existsSync(path.join(REPO_ROOT, ENTRIES, `${id}.ts`)),
  });
  if (surviving.length > 0) {
    console.error(
      "online-migration-legacy-revisions ledger: an id leaves the ledger only with its entry; these entries still exist:",
    );
    for (const id of surviving) {
      console.error(`  ${id}`);
    }
    process.exit(1);
  }
  process.exit(0);
}
