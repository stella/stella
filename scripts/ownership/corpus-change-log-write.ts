import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "corpus-change-log-write",
  capability: "Appending to the corpus change log",
  owner: [],
  summary:
    "Only the owner-run trigger on `case_law_decisions` appends change-log rows, in the writing transaction; no application role holds INSERT on the log, and no application module writes it.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/corpus-index-generations"],
    table: "corpusChangeLog",
    columns: ["seq", "xid", "decisionId", "family", "epoch", "op"],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
