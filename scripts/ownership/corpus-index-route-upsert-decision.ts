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
    "Whether generation G upserts jurisdiction J is three facts read together: G's status, its manifest's coverage of J and the route mode recorded for J (`corpus_index_generation_route_modes`, where `erase-only` keeps the copies G holds and adds nothing). `corpusIndexGenerationUpserts` and `corpusIndexGenerationAccepts` answer it for every desired writer (the per-row writers, the repair batches and `ensureCorpusProjectionDesiredStateTx`, which seeds one generation and refuses an erase-only route), the seeding rule, the bootstrap walk, the building-target rewalk and a bulk load's admission check; `corpusIndexUpsertedCaseLawJurisdictions` lists the jurisdictions a generation upserts. A module that decided from the status and the manifest's coverage alone (`corpusIndexManifestCoversJurisdiction`, `corpusIndexManifestScopeJurisdictions`) would project into an erase-only route. Read-side routing (which generation serves a query) reads coverage on its own and never decides a projection.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/legal-search/corpus-index-manifest"],
    names: [
      "corpusIndexManifestCoversJurisdiction",
      "corpusIndexManifestScopeJurisdictions",
    ],
    allowed: [
      {
        path: "apps/api/src/tests/helpers/corpus-projection-seeding-guard.ts",
        reason:
          "The test trigger restates the seeding rule in SQL: the manifest scopes give it coverage, and it reads the route modes itself.",
      },
      {
        path: "apps/api/src/lib/legal-search/case-law-serving-flip.ts",
        reason:
          "The gated per-jurisdiction flip checks that the generation it flips readers to holds the jurisdiction; it routes reads and writes no projection.",
      },
      {
        path: "apps/api/src/lib/legal-search/corpus-index-flip-give-up.ts",
        reason:
          "The guarded flip reads which index of the generation it replaces holds a country it gives up; it writes no projection.",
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
