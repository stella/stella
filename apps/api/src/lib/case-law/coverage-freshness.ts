import { CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS } from "./coverage-refresh-interval";
import type { PopulationCountsFreshness } from "./population-count-freshness";

/**
 * How old a stored answer may be and still read as current: one or two late
 * runs are ordinary scheduling slack, a third means refreshes are not landing.
 */
export const CASE_LAW_COVERAGE_CURRENT_WITHIN_MS =
  3 * CASE_LAW_COVERAGE_REFRESH_INTERVAL_MS;

export const CASE_LAW_COVERAGE_FRESHNESS = {
  /** Recent, under current policy, with no stale population fold. */
  CURRENT: "current",
  /** The answer, policy or population fold needs refreshing. */
  REFRESH_PENDING: "refresh_pending",
} as const;

type CaseLawCoverageFreshnessStatus =
  (typeof CASE_LAW_COVERAGE_FRESHNESS)[keyof typeof CASE_LAW_COVERAGE_FRESHNESS];

/** How old the served coverage figures are, as a reader may act on it. */
export type CaseLawCoverageFreshness = {
  status: CaseLawCoverageFreshnessStatus;
  /** Whole seconds since the figures were computed; never negative. */
  ageSeconds: number;
};

type FreshnessInput = {
  generatedAt: Date;
  now: Date;
  /** Whether the stored answer was computed under the current policy. */
  policyCurrent: boolean;
  /** Older summaries predate population fold metadata. */
  countsFreshness?: PopulationCountsFreshness | undefined;
};

export const caseLawCoverageFreshness = ({
  generatedAt,
  now,
  policyCurrent,
  countsFreshness,
}: FreshnessInput): CaseLawCoverageFreshness => {
  // A clock behind the writer's reads as zero age, not as a negative one.
  const ageMs = Math.max(0, now.getTime() - generatedAt.getTime());
  return {
    status:
      policyCurrent &&
      countsFreshness?.status !== "stale" &&
      ageMs <= CASE_LAW_COVERAGE_CURRENT_WITHIN_MS
        ? CASE_LAW_COVERAGE_FRESHNESS.CURRENT
        : CASE_LAW_COVERAGE_FRESHNESS.REFRESH_PENDING,
    ageSeconds: Math.floor(ageMs / 1000),
  };
};
