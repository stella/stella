import * as v from "valibot";

export const PUBLICATION_COVERAGE_BASIS = "publication-month";

export const PUBLICATION_YEAR_DESCRIPTION =
  "In publication-month coverage, year means publication year (the year the court published the decision), not the decision's year.";

export const publicationProofSummaryFields = {
  proofObservedAt: v.optional(
    v.pipe(v.string(), v.description("Oldest proof used by these counts.")),
  ),
  provedWithIncompleteRecheck: v.optional(v.number()),
  needsWiderBudgetSlices: v.optional(v.number()),
};

export const publicationProofYearFields = {
  ...publicationProofSummaryFields,
  incompleteRechecks: v.optional(
    v.array(
      v.strictObject({
        slice: v.string(),
        type: v.picklist(["recheck-incomplete", "needs-wider-budget"]),
        proofObservedAt: v.nullable(v.string()),
        incompleteSince: v.string(),
      }),
    ),
  ),
};

export const publicationCoverageBasisField = v.optional(
  v.pipe(
    v.literal(PUBLICATION_COVERAGE_BASIS),
    v.description(PUBLICATION_YEAR_DESCRIPTION),
  ),
);
