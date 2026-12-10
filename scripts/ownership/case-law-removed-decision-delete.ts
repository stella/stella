import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "case-law-removed-decision-delete",
  capability: "Deleting a removed case-law decision's record",
  owner: [],
  summary:
    "A removed decision's record is never deleted: dropping it would show the copies that name the decision again. No module deletes it.",
  enforcement: {
    kind: "table-delete",
    specifiers: [
      "@/api/db/schema",
      "@/api/db/schema/case-law-withdrawal-status",
    ],
    table: "caseLawRemovedDecisions",
    allowed: [],
  },
} as const satisfies OwnershipEntry;
