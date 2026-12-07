// The legacy revision ledger only shrinks: a branch may not add an id or
// change a revision, so a new online migration entry cannot keep a
// hand-picked integer. It names its migration instead
// (apps/api/src/db/online-migration-entries.md).
//
//   bun scripts/check-online-migration-legacy-revisions.ts --base <ref>

import path from "node:path";

import { runLedgerMembershipGuard } from "./ledger-membership";
import {
  LEGACY_REVISIONS_LEDGER,
  parseLegacyRevisions,
} from "./online-migration-legacy-revisions";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

if (import.meta.main) {
  process.exit(
    runLedgerMembershipGuard({
      ledgerRel: LEGACY_REVISIONS_LEDGER,
      repoRoot: REPO_ROOT,
      parseLedger: (text, label) =>
        [...parseLegacyRevisions(text, label)].map(
          ([id, revision]) => `${id}::${revision}`,
        ),
      label: "online-migration-legacy-revisions",
      remediation:
        "give the entry `introducedBy` (its migration folder) instead of a revision",
    }),
  );
}
