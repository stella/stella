import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "bounded-export-read",
  capability: "Reading a complete set within an export row cap",
  owner: [
    "apps/api/src/lib/db/read-bounded.ts",
    "apps/api/src/lib/db/read-all-pages.ts",
    "apps/api/src/lib/db/complete-rows.ts",
  ],
  summary:
    "`readBounded` applies a cap-plus-one SQL limit and returns either the " +
    "complete rows or an explicit overflow result without a partial set. " +
    "`readBoundedByGroup` supplies a limited lateral builder and refuses any " +
    "group's sentinel before returning the grouped read as complete. " +
    "`readCapped` and `readCappedByGroup` keep the first rows and answer " +
    "`complete` or `partial`, so a caller cannot drop that more exist. " +
    "`readLeading` reads the first rows where the rest does not matter. " +
    "`readCursorPage` uses the same sentinel and the existing `Page` owner " +
    "to preserve worker continuation without claiming a partial set is complete. " +
    "`readAllPages` reads a set larger than one statement in keyset pages of " +
    "one snapshot (`readInSnapshot`), so an export carries every row. " +
    "`walkAuditLogPages` hands on the audit log page by page without holding " +
    "it; the log only grows at its newest end, so it needs no snapshot, and names are as of the read of " +
    "their page. " +
    "An entry whose transaction was still open at the count, or commits " +
    "behind the page being read, may be in the export and not in the count, " +
    "or in neither; this is accepted. " +
    "This owner handles expected export ceilings; `boundedAll` instead " +
    "panics when a write-path cardinality invariant is violated. " +
    "Both `readAllPages` and `boundedAll` answer `CompleteRows`, the only " +
    "rows an export's file builder takes. " +
    "`scripts/transfer-read-guard.ts` lists the reads that can stop early " +
    "with a class and a reason; the list only grows by a judged entry. " +
    "`scripts/export-read-rule.ts` follows each download into its reads and " +
    "refuses one that can leave rows out, unless " +
    "`scripts/export-read-waivers.json` names it.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
