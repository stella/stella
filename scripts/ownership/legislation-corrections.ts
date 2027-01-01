import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "legislation-corrections",
  capability: "Storing and reading the corrections of an act beside its text",
  owner: ["apps/api/src/lib/legal-search/legislation-corrections.ts"],
  summary:
    "The owner records an act's corrigenda and replaces its list of corrected places. Triggers on `legislation_documents` erase the places in the transaction that withdraws or deletes an act's last readable version, and refuse places without one; only the import brings them back.",
  enforcement: {
    kind: "table-column-read",
    specifiers: ["@/api/db/schema", "@/api/db/schema/legislation"],
    table: "legislationCorrectionPlaces",
    columns: [
      "printed",
      "wordsBefore",
      "wordsAfter",
      "corrected",
      "correctedPhrase",
      "otherReadings",
    ],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
