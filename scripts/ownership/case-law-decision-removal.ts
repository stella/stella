import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "case-law-decision-removal",
  capability: "Removing a case-law decision row",
  owner: ["apps/api/src/handlers/case-law/decision-removal.ts"],
  summary:
    "A decision is redacted, or retired behind an alias, never deleted in place. Only an erased row that should never have existed is removed, and the owner removes it only once its projection erasure has settled, together with the publisher identities that name it. `CASE_LAW_DECISION_ROW_REMOVAL` records what happens to each reference without a foreign key.",
  enforcement: {
    kind: "table-delete",
    specifiers: ["@/api/db/schema", "@/api/db/schema/case-law"],
    table: "caseLawDecisions",
    allowed: [],
  },
} as const satisfies OwnershipEntry;
