import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "corpus-index-route-modes-write",
  capability:
    "Setting what a search-index generation is told about a jurisdiction",
  owner: [
    "apps/api/src/lib/legal-search/corpus-index-projected-generations.ts",
  ],
  summary:
    "`setCorpusIndexRouteModeTx` is the one writer of route modes: it takes the activation fence and then the exclusive projection fence, so no desired writer projects with the mode it replaces, refuses what `planCorpusIndexRouteModeTx` refuses (a generation that is not registered or is retired, a jurisdiction its manifest does not cover, and an erase-only route set back to upsert: erase-only is final), and records a system audit run. A second writer could change a mode under a writer that already read it.",
  enforcement: {
    kind: "table-column-write",
    specifiers: ["@/api/db/schema", "@/api/db/schema/corpus-index-generations"],
    table: "corpusIndexGenerationRouteModes",
    columns: [
      "family",
      "generation",
      "jurisdiction",
      "mode",
      "actor",
      "reason",
      "setAt",
    ],
    allowed: [],
  },
} as const satisfies OwnershipEntry;
