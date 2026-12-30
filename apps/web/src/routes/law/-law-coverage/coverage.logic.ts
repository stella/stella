import { panic } from "better-result";

import { lateStoredCount } from "@stll/api-contract/case-law-coverage";
import { compareByLocale } from "@stll/collation";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";

import type { caseLawCoverageOptions } from "@/features/case-law/queries/decisions";
import type { TranslationKey } from "@/i18n/types";

/** Either the figures, or the endpoint saying it cannot state them. */
export type CaseLawCoverageResponse = Awaited<
  ReturnType<NonNullable<ReturnType<typeof caseLawCoverageOptions>["queryFn"]>>
>;

export type CaseLawCoverage = Extract<
  CaseLawCoverageResponse,
  { countries: readonly unknown[] }
>;

export type CaseLawCoverageCountry = CaseLawCoverage["countries"][number];
export type CaseLawCoverageSource = CaseLawCoverageCountry["sources"][number];
type CaseLawCoverageAvailability = CaseLawCoverageCountry["availability"];
export type CaseLawSourceCompleteness = CaseLawCoverageSource["completeness"];
/** The two arms that carry both numbers, and so can carry a ratio. */
export type CaseLawMeasuredCompleteness = Extract<
  CaseLawSourceCompleteness,
  { reportedBy: string }
>;
export const CASE_LAW_COVERAGE_AVAILABILITY_LABEL_KEYS = {
  "in-preparation": "caseLaw.coverage.inPreparation",
  searchable: "caseLaw.coverage.searchable",
} as const satisfies Record<CaseLawCoverageAvailability, TranslationKey>;

export const CASE_LAW_COVERAGE_AVAILABILITY_TONES = {
  "in-preparation": "neutral",
  searchable: "success",
} as const satisfies Record<CaseLawCoverageAvailability, ReviewStatusTone>;

type CaseLawSourceVerdict =
  | { type: "missing"; missing: number }
  | {
      type:
        | "complete"
        | "counts-match"
        | "incomplete"
        | "not-counted-yet"
        | "not-measured-yet"
        | "unverified";
    };

type DoubtfulTotals = Exclude<
  CaseLawSourceCompleteness,
  { state: "complete" | "incomplete" }
>;

/** Totals that could not be trusted or read, as opposed to never compared. */
const hasDoubtfulTotals = (
  completeness: CaseLawSourceCompleteness,
): completeness is DoubtfulTotals => {
  switch (completeness.state) {
    case "unverified":
      return true;
    case "not-measured-yet":
    case "not-counted-yet":
      return completeness.reasons.length > 0;
    case "complete":
    case "incomplete":
      return false;
    default:
      completeness satisfies never;
      return panic("Unhandled case-law source completeness state");
  }
};

/**
 * One verdict per source out of its two measurements: the publisher's listing
 * walked part by part, and the two totals side by side. A gap either of them
 * found leads. A walk that found none makes the source complete unless the
 * totals raise a doubt of their own, which then stands. Two equal totals only
 * say that the counts match, never that nothing is missing.
 */
export const caseLawSourceVerdict = ({
  completeness,
  publisherCensus,
}: Pick<
  CaseLawCoverageSource,
  "completeness" | "publisherCensus"
>): CaseLawSourceVerdict => {
  if (completeness.state === "incomplete") {
    return { type: "missing", missing: completeness.missing };
  }
  switch (publisherCensus.type) {
    case "known":
      return { type: "incomplete" };
    case "none-recorded":
      return {
        type: hasDoubtfulTotals(completeness) ? completeness.state : "complete",
      };
    case "unknown":
      return {
        type:
          completeness.state === "complete"
            ? "counts-match"
            : completeness.state,
      };
    default:
      publisherCensus satisfies never;
      return panic("Unhandled publisher census type");
  }
};

/** Whether a source's details have anything to say behind its verdict. */
export const hasCompletenessEvidence = ({
  completeness,
  health,
  publisherCensus: { measurement },
  storedAsOf,
}: Pick<
  CaseLawCoverageSource,
  "completeness" | "health" | "publisherCensus" | "storedAsOf"
>): boolean => {
  if (
    measurement.publisher !== null ||
    measurement.observedAt !== null ||
    (lateStoredCount({ health, storedAsOf })?.asOf ?? null) !== null
  ) {
    return true;
  }
  switch (completeness.state) {
    case "not-measured-yet":
    case "not-counted-yet":
      return completeness.reasons.length > 0;
    case "complete":
    case "incomplete":
    case "unverified":
      return true;
    default:
      completeness satisfies never;
      return panic("Unhandled case-law source completeness state");
  }
};

type LabelledVerdict = Exclude<CaseLawSourceVerdict["type"], "missing">;

export const CASE_LAW_SOURCE_VERDICT_LABEL_KEYS = {
  complete: "caseLaw.coverage.censusComplete",
  "counts-match": "caseLaw.coverage.countsAgree",
  incomplete: "caseLaw.coverage.censusIncomplete",
  "not-counted-yet": "caseLaw.coverage.notCountedYet",
  "not-measured-yet": "caseLaw.coverage.notMeasuredYet",
  unverified: "caseLaw.coverage.notVerified",
} as const satisfies Record<LabelledVerdict, TranslationKey>;

export const CASE_LAW_SOURCE_VERDICT_TONES = {
  complete: "success",
  "counts-match": "success",
  incomplete: "warning",
  missing: "warning",
  "not-counted-yet": "neutral",
  "not-measured-yet": "neutral",
  unverified: "neutral",
} as const satisfies Record<CaseLawSourceVerdict["type"], ReviewStatusTone>;

type OrderCoverageCountriesOptions<TCountry> = {
  countries: readonly TCountry[];
  /** The reader's locale, whose collation decides the order of the names. */
  locale: string;
  nameOf: (country: TCountry) => string;
};

/**
 * Countries in the order the reader's own language puts their names in.
 *
 * The payload arrives in ISO-code order, which orders codes, not the words
 * printed on the page: `CZE` before `EU` before `HUN` is not where a Czech or
 * a Hungarian reader expects to find their own country.
 */
export const orderCoverageCountriesByName = <TCountry>({
  countries,
  locale,
  nameOf,
}: OrderCoverageCountriesOptions<TCountry>): readonly TCountry[] => {
  const compare = compareByLocale(locale);
  return countries.toSorted((left, right) =>
    compare(nameOf(left), nameOf(right)),
  );
};
