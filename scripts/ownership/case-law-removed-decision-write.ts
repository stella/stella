import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "case-law-removed-decision-write",
  capability: "Recording a removed case-law decision",
  owner: ["apps/api/src/handlers/case-law/decision-removal.ts"],
  summary:
    "The removal records the id of each decision row it deletes, in the same transaction, so `case_law_withdrawal_status` keeps every copy of that decision withdrawn. No other module writes the record.",
  enforcement: {
    kind: "table-column-write",
    specifiers: [
      "@/api/db/schema",
      "@/api/db/schema/case-law-withdrawal-status",
    ],
    table: "caseLawRemovedDecisions",
    columns: ["decisionId", "removedAt"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
