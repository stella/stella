import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "bounded-export-read",
  capability: "Reading a complete set within an export row cap",
  owner: [
    "apps/api/src/lib/db/read-bounded.ts",
    "apps/api/src/lib/db/read-all-pages.ts",
  ],
  summary:
    "`readBounded` applies a cap-plus-one SQL limit and returns either the " +
    "complete rows or an explicit overflow result without a partial set. " +
    "`readBoundedByGroup` supplies a limited lateral builder and refuses any " +
    "group's sentinel before returning the grouped read as complete. " +
    "`readCappedByGroup` uses the same lateral sentinel to keep each " +
    "group's first rows and name the groups it cut. " +
    "`readCursorPage` uses the same sentinel and the existing `Page` owner " +
    "to preserve worker continuation without claiming a partial set is complete. " +
    "`readAllPages` reads a set larger than one statement in keyset pages of " +
    "one snapshot (`readInSnapshot`), so an export carries every row. " +
    "This owner handles expected export ceilings; `boundedAll` instead " +
    "panics when a write-path cardinality invariant is violated. " +
    "`scripts/transfer-read-guard.ts` enumerates fixed-limit reads and " +
    "enforces their shrink-only migration baseline.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
