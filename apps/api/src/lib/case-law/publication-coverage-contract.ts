import * as v from "valibot";

export const PUBLICATION_COVERAGE_BASIS = "publication-month";

const PUBLICATION_YEAR_DESCRIPTION =
  "In publication-month coverage, year means publication year (the year the court published the decision), not the decision's year.";

export const publicationYearDescription = v.description(
  PUBLICATION_YEAR_DESCRIPTION,
);

export const createPublicationProofFields = <
  TText extends v.GenericSchema<string, string>,
>(
  text: (maxBytes: number) => TText,
) => {
  const summary = {
    proofObservedAt: v.optional(
      v.pipe(text(128), v.description("Oldest proof used by these counts.")),
    ),
    provedWithIncompleteRecheck: v.optional(v.number()),
    needsWiderBudgetSlices: v.optional(v.number()),
  };
  return {
    summary,
    year: {
      ...summary,
      year: v.pipe(v.number(), publicationYearDescription),
      incompleteRechecks: v.optional(
        v.pipe(
          v.array(
            v.strictObject({
              slice: text(256),
              type: v.picklist(["recheck-incomplete", "needs-wider-budget"]),
              proofObservedAt: v.nullable(text(128)),
              incompleteSince: text(128),
            }),
          ),
          // Disjoint ranges can produce at most one entry per day in a leap year.
          v.maxLength(366),
        ),
      ),
    },
  };
};

export const publicationCoverageBasisField = v.optional(
  v.pipe(v.literal(PUBLICATION_COVERAGE_BASIS), publicationYearDescription),
);
