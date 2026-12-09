import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "case-law-published-write",
  capability: "Writing a decision's derived published column",
  owner: ["apps/api/src/db/schema/case-law.ts"],
  summary:
    "`case_law_decisions.published` is derived from `redacted_at`, `listing_only` and `retired_at` by the trigger `case_law_decisions_zz_listing_only_published`, which replaces any value a writer sets. Writers change those columns; no application code names this one, so it cannot drift from them.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/case-law"],
    table: "caseLawDecisions",
    columns: ["published"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
