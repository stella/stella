import { apexCourtAbbreviations } from "@stll/api-contract/case-law-court-abbreviations";
import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import { SEARCH_TOTAL_TYPE } from "@stll/api-contract/search";
import type { SearchTotal } from "@stll/api-contract/search";

import type { CaseLawSearchGuidanceMode } from "@/api/lib/case-law/search-guidance-mode";
import { LIMITS } from "@/api/lib/limits";

/**
 * The agent-facing text of `search_case_law` per guidance mode
 * (`MCP_CASE_LAW_SEARCH_GUIDANCE`).
 *
 * `off` is the contract without experimental query-writing guidance, so the
 * gate can be evaluated against it. `v1` adds what a model cannot infer
 * from the schema: a full match holds every required word, so each extra
 * word narrows the full matches; `limit` is shared evenly, so a weak
 * extra phrasing costs the good one slots; and the courts example names every
 * admitted country's apex courts from the court registry instead of one
 * country's.
 */

/**
 * Required terms from which a phrasing whose all-word hits fill fewer slots
 * than it was given carries `many_required_terms`, in every mode: the
 * warning says what happened, which is not query-writing guidance.
 */
export const MANY_REQUIRED_TERMS_THRESHOLD = 6;

export type SearchCaseLawTexts = {
  description: string;
  queries: string;
  limit: string;
  courts: string;
};

const TOTAL_NOT_COUNTED_NOTE =
  "Not computed for this call, which does not mean zero. A total is computed only on the first page of one phrasing that names facets, and not under every filter.";

/**
 * The total as an agent reads it. An uncounted total says so in the output
 * itself: a missing number next to a short list reads as a small result set.
 */
export const caseLawAgentSearchTotal = (total: SearchTotal) =>
  total.type === SEARCH_TOTAL_TYPE.NOT_COUNTED
    ? { ...total, note: TOTAL_NOT_COUNTED_NOTE }
    : total;

const DESCRIPTION_HEAD =
  "Search case law. `queries` merges phrasings; matchedQueries " +
  "names each hit's phrasings. `limit` is split evenly.";

const DESCRIPTION_TAIL =
  " Facets are opt-in, first phrasing, page one. total needs facets and one phrasing; not_counted means unknown, never zero. strict needs every word, not necessarily adjacent (quote a phrase for that); otherwise function words are optional and some_terms hits may appear; terms names each hit's words. searches[] has queryUsed/warnings; on time_budget or partial_matches_budget nextCursor reruns it. source_id uses facets.source values.";

const QUERIES_TAIL =
  "Their pages are merged and deduplicated within the page, so a reformulation costs no extra round trip; one phrasing is a valid call. Omit queries and pass provision to list every decision citing it, by authority or date, paged without a total.";

const LIMIT_OFF =
  "Merged-page size, split evenly across the queries (at least one hit each)";

const COURTS_TAIL = "Combined with court, both filters must match.";

/** Each admitted country with the apex abbreviations its courts answer to. */
const apexCourtExamples = (): string =>
  PUBLIC_CASE_LAW_COUNTRIES.flatMap((country) => {
    const abbreviations = apexCourtAbbreviations(country);
    return abbreviations.length === 0
      ? []
      : [`${country} ${JSON.stringify(abbreviations).replaceAll(",", ", ")}`];
  }).join("; ");

const CONTINUATION_TAIL =
  ' Under load it may answer status "running": not a failure. After retryAfterMs, repeat the call with continuation_token; "partial" is never the full answer. A run that ran out of time answers public_read_timeout instead: follow its hint.';

const SEARCH_CASE_LAW_TEXTS = {
  off: {
    description: `${DESCRIPTION_HEAD}${DESCRIPTION_TAIL}${CONTINUATION_TAIL}`,
    queries: `Several phrasings of ONE question, at most ${String(LIMITS.caseLawSearchQueriesMax)}. ${QUERIES_TAIL}`,
    limit: LIMIT_OFF,
    courts: `Match any listed court. For Czech apex courts use ["NS", "NSS", "ÚS"]. ${COURTS_TAIL}`,
  },
  v1: {
    description: `${DESCRIPTION_HEAD} Put the most central phrasing first; three are usually enough.${DESCRIPTION_TAIL}${CONTINUATION_TAIL}`,
    queries:
      `Several phrasings of ONE question, at most ${String(LIMITS.caseLawSearchQueriesMax)}. ` +
      "A full match needs every word of a phrasing except function words, " +
      "so each extra word narrows the full matches: give each phrasing the " +
      "words that define the issue, and put an alternative wording in a " +
      "phrasing of its own rather than lengthening one. Write a provision as `§ N` " +
      `plus the act's name or abbreviation. ${QUERIES_TAIL}`,
    limit: `${LIMIT_OFF}, so a phrasing added takes slots from the others: put the most central first.`,
    courts: `Match any listed court. Apex courts by abbreviation: ${apexCourtExamples()}. ${COURTS_TAIL}`,
  },
} as const satisfies Record<CaseLawSearchGuidanceMode, SearchCaseLawTexts>;

export const searchCaseLawTexts = (
  mode: CaseLawSearchGuidanceMode,
): SearchCaseLawTexts => SEARCH_CASE_LAW_TEXTS[mode];
