import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "legal-citations",
  capability: "Writing a legal citation or a quotation with its citation",
  owner: [
    "packages/citations/src/format-citation.ts",
    "packages/citations/src/national-decision.ts",
    "packages/citations/src/national-statute.ts",
    "packages/citations/src/quoted-copy.ts",
  ],
  summary:
    "`formatCitation` cites a decision, act or publication in a named style as a first, next or later note or a bibliography entry, and names each detail the source lacks. The national forms and the quotation marks are what the legal readers copy.",
  enforcement: { kind: "none" },
} as const satisfies OwnershipEntry;
