import type { OwnershipEntry } from "../ownership-types.ts";

export default {
  id: "corpus-index-route-upsert-decision",
  capability:
    "Deciding whether a search-index generation takes a jurisdiction's rows",
  owner: [
    "apps/api/src/lib/legal-search/corpus-index-manifest.ts",
    "apps/api/src/lib/legal-search/corpus-index-projected-generations.ts",
  ],
  summary:
    "Whether generation G upserts jurisdiction J is three facts read together: G's status, its manifest's coverage of J and the route mode recorded for J (`corpus_index_generation_route_modes`, where `erase-only` keeps the copies G holds and adds nothing). `corpusIndexGenerationUpserts` and `corpusIndexGenerationAccepts` answer it for every desired writer, the seeding rule and a bulk load's admission check; a module that decided from the status and the manifest's coverage alone would project into an erase-only route. Read-side routing (which generation serves a query) reads coverage on its own and never decides a projection.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/legal-search/corpus-index-manifest"],
    names: ["corpusIndexManifestCoversJurisdiction"],
    allowed: [
      {
        path: "apps/api/src/lib/legal-search/case-law-serving-flip.ts",
        reason:
          "The gated per-jurisdiction flip checks that the generation it flips readers to holds the jurisdiction; it routes reads and writes no projection.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-index-read-contract.ts",
        reason:
          "Read-side routing: which generation's index answers a query for a jurisdiction.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-index-group-contract.ts",
        reason:
          "Read-side readiness of a jurisdiction's index group; it decides no projection.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-index-manifest.test.ts",
        reason: "Pins the manifest's coverage itself.",
      },
    ],
  },
} as const satisfies OwnershipEntry;
