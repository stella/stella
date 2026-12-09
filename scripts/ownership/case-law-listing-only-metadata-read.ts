import type { OwnershipEntry } from "../ownership-types.ts";

const SHRINK_ONLY =
  "Reads the listing-only marker from metadata today; moves to the typed `listing_only` column once every row is derived. Remove the entry when it does; never add one.";

export default {
  id: "case-law-listing-only-metadata-read",
  capability: "Reading a decision's listing-only marker from metadata in SQL",
  owner: ["apps/api/src/lib/legal-search/partial-observation-sql.ts"],
  summary:
    "The typed column `case_law_decisions.listing_only` replaces the JSONB path predicates over the metadata marker. The readers that still use the predicates are listed and only shrink, so the metadata can later move off the row without a reader left behind.",
  enforcement: {
    kind: "import",
    specifiers: ["@/api/lib/legal-search/partial-observation-sql"],
    names: [
      "storedObservationHasDetail",
      "storedObservationIsListingOnly",
      "storedObservationHasDetailSqlFor",
    ],
    allowed: [
      { path: "apps/api/src/db/schema/case-law.ts", reason: SHRINK_ONLY },
      {
        path: "apps/api/src/lib/case-law/published-decisions-sql.ts",
        reason: SHRINK_ONLY,
      },
      {
        path: "apps/api/src/lib/case-law/public-subject.ts",
        reason: SHRINK_ONLY,
      },
      {
        path: "apps/api/src/lib/case-law/stored-payload.ts",
        reason: SHRINK_ONLY,
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/reconciliation-engine.ts",
        reason: SHRINK_ONLY,
      },
      {
        path: "apps/api/src/handlers/case-law/ingestion/pipeline/decision-row-update.ts",
        reason: SHRINK_ONLY,
      },
      {
        path: "apps/api/src/scripts/eu-ecj-maintenance/quarantine.ts",
        reason: SHRINK_ONLY,
      },
    ],
  },
} as const satisfies OwnershipEntry;
