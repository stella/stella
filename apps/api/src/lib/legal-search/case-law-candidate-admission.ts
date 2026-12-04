/**
 * How a case-law search admits the candidates it ranks.
 *
 * - `lazy`  Candidates are probed in order of the highest score they could
 *           rank at, and only until the page is settled: the ranking the page
 *           reads equals the eager one.
 * - `eager` Every candidate the scan reaches is probed before ranking.
 *
 * Resolved once in `env-base`; every consumer reads that single value. The
 * eager setting is the fallback while lazy admission is new: the switch and
 * the eager path go once lazy admission has served a release.
 *
 * A leaf module with no imports, so `env-base` does not pull in the search
 * graph.
 */
export const CASE_LAW_CANDIDATE_ADMISSIONS = ["lazy", "eager"] as const;

export type CaseLawCandidateAdmission =
  (typeof CASE_LAW_CANDIDATE_ADMISSIONS)[number];
