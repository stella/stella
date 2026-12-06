import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "stored-decision-read-in-full",
  capability: "Deciding in SQL whether a stored decision was read in full",
  owner: ["apps/api/src/lib/case-law/stored-payload.ts"],
  summary:
    "One predicate says whether a stored decision was read in full, in both storage modes. SQL that trims stored text the way the ingestion read check trims it is spelled only there, in whatever order its characters are listed.",
  enforcement: {
    kind: "literal-pattern",
    // Each character in any order, so a reordered set is the same restatement.
    pattern: "^(?=[^]*\\u1680)(?=[^]*\\u2000)(?=[^]*\\u2001)(?=[^]*\\u2002)",
    allowed: [
      {
        path: "packages/api-contract/src/decision-docket-grammar.ts",
        reason: "Spells the docket grammar's own whitespace class.",
      },
      {
        path: "apps/api/src/handlers/invoice-links/invoice-links.integration.test.ts",
        reason: "Exercises invoice field trimming with the same characters.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
