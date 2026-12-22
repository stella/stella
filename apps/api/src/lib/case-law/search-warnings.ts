import { panic } from "better-result";

import type {
  CaseLawHitOrder,
  CaseLawSearchWarning,
  CaseLawSearchWarningCode,
} from "@stll/api-contract/search";

/**
 * The agent-facing wording of each case-law search warning.
 *
 * A warning never fails a search: the page it rides on is the page the search
 * found. It explains query interpretation and why a page is empty; a caller
 * that cannot distinguish those outcomes cannot act on them. Every code
 * names its corrective action in `hint`.
 *
 * The codes are the contract's (`@stll/api-contract/search`), shared with the
 * web, which renders its own translated wording from the same code. This
 * module owns only the sentences the API surfaces read verbatim: the MCP
 * tool, the CLI, and the HTTP response. `search-warnings.test.ts` holds the
 * census that keeps producers and codes in step.
 */

/**
 * The filters a request narrowed with, named as the caller spells them in the
 * request. Order is the schema's, so two requests carrying the same filters
 * produce the same sentence.
 */
type CaseLawSearchFilterNames = readonly string[];

type CaseLawSearchWarningsOptions = {
  /**
   * Function words the query stopped requiring, as the reader wrote them.
   * Empty when the query required every word it carried.
   */
  droppedFunctionWords: readonly string[];
  partialHitCount?: number;
  /** The order the page's hits are in, which decides how partial hits are told. */
  hitOrder: CaseLawHitOrder;
  /** Filters the request narrowed with, empty for an unnarrowed search. */
  filters: CaseLawSearchFilterNames;
  /**
   * Whether the search found nothing at all. False on a continuation page,
   * which cannot say: a continuation is empty at the end of every result set
   * that had hits, so "nothing matched" would be false there.
   */
  emptyResultSet: boolean;
};

export const functionWordsWarning = (
  dropped: readonly string[],
): CaseLawSearchWarning => ({
  code: "function_words_optional",
  // Named, not counted: a reader deciding whether the search answered their
  // question needs to know which words it stopped requiring, not how many.
  message: `The search did not require these words, which are grammar rather than subject matter: ${dropped.join(", ")}.`,
  hint: "Pass strict: true to require every word, or quote a phrase to require its words adjacently.",
});

export const collectionCitationUnresolvedWarning = (
  citation: string,
): CaseLawSearchWarning => ({
  code: "collection_citation_unresolved",
  message: `No exact decision identity was found for the collection citation ${citation}.`,
  hint: "Call resolve_case_law_decision with the citation and country CZE to check coverage, or supply the decision’s docket or ECLI.",
});

const noHitsWarning = (): CaseLawSearchWarning => ({
  code: "no_hits",
  message:
    "Nothing matched the words this search required, so the result set is empty rather than narrow.",
  hint: "Search fewer or different words: the terms a judgment would use for the subject, rather than the sentence a question is asked in.",
});

const noHitsFilteredWarning = (
  filters: CaseLawSearchFilterNames,
): CaseLawSearchWarning => ({
  code: "no_hits_filtered",
  // The filters are named because the reader chose them and can drop them.
  // The other reading of an empty page — that the corpus holds nothing on the
  // subject — is the one this warning exists to rule out.
  message: `Nothing matched under the filters this search narrowed with: ${filters.join(", ")}.`,
  hint: `Drop or widen ${filters.length === 1 ? "that filter" : "those filters"} and search again; the same words may match outside it.`,
});

/**
 * Every warning one search earned, in a fixed order: what the query did
 * before what the result was, because the first explains the second.
 *
 * The two empty-page codes are exclusive. An empty page under a filter is
 * reported as the filter's, because that is the reading the caller can act
 * on: a filter is something they chose and can drop, where "nothing matched"
 * is not.
 */
export const caseLawSearchWarnings = ({
  droppedFunctionWords,
  partialHitCount = 0,
  hitOrder,
  filters,
  emptyResultSet,
}: CaseLawSearchWarningsOptions): CaseLawSearchWarning[] => {
  const warnings: CaseLawSearchWarning[] = [];
  if (droppedFunctionWords.length > 0) {
    warnings.push(functionWordsWarning(droppedFunctionWords));
  }
  if (partialHitCount > 0) {
    warnings.push(
      partialMatchesWarning({
        partial: partialHitCount,
        countsStrictSet: true,
        order: hitOrder,
      }),
    );
  }
  if (!emptyResultSet) {
    return warnings;
  }
  warnings.push(
    filters.length > 0 ? noHitsFilteredWarning(filters) : noHitsWarning(),
  );
  return warnings;
};

/**
 * Warnings only an agent surface raises, about a filter value it had to read
 * before searching or a phrasing it was sent. The web sends filters it took
 * from its own facets and one query per search, so it never meets these; they
 * stay out of the shared contract for that reason.
 *
 * - `filter_read`: the value named one known value in another spelling (a
 *   case, an abbreviation, an English name), and the search used that value.
 * - `filter_dropped`: the value named no known value, or several different
 *   ones, so the search ran without that filter rather than returning
 *   nothing for it.
 * - `filter_unread`: the known values could not be read within the search's
 *   budget, so the value was used exactly as sent, unread.
 * - `many_required_terms`: a phrasing has many words and fewer decisions
 *   than its result slots hold every one, so dropping a word is the likelier
 *   fix than paging. Raised in every guidance mode, from the page already
 *   returned: it costs no search.
 * - `provision_cited_widely`: the provision filter is cited by more decisions
 *   than one search can filter by, so the page holds the topic's best matches
 *   that cite it rather than every one; the count and the narrowing are said.
 * - `provision_scope_unread`: the provision's citing decisions could not be
 *   enumerated within the search's budget, so the page holds the topic's best
 *   matches that cite it; how widely it is cited was not established.
 * - `phrasing_timed_out`: one of several phrasings ran out of the call's time
 *   budget, so the page holds the phrasings that finished and none of its
 *   hits; the returned cursor runs it again.
 * - `partial_matches_unread`: the partial matches a short page tops up with
 *   were due and could not be read, so the list is shorter than usual.
 * - `citation_counts_unread`: a hit's `citationCount` is 0 because not every
 *   decision that could cite it is read, so the count is unknown.
 */
export const AGENT_CASE_LAW_SEARCH_WARNING_CODES = [
  "filter_read",
  "filter_dropped",
  "filter_unread",
  "many_required_terms",
  "provision_cited_widely",
  "provision_scope_unread",
  "phrasing_timed_out",
  "partial_matches_unread",
  "citation_counts_unread",
] as const;

type AgentCaseLawSearchWarningCode =
  (typeof AGENT_CASE_LAW_SEARCH_WARNING_CODES)[number];

export type AgentCaseLawSearchWarning = {
  readonly code: CaseLawSearchWarningCode | AgentCaseLawSearchWarningCode;
  readonly message: string;
  readonly hint: string;
};

/**
 * Why a `query` inside one decision found no paragraph. The answer stays empty:
 * a paragraph holding only some of the words must not read as a match, so the
 * words are reported and the caller chooses the narrower call.
 *
 * - `query_words_apart`: at least one word occurs, but no paragraph holds them
 *   all; the hint carries the largest set one paragraph does hold.
 * - `query_words_absent`: no word of the query occurs in this decision.
 */
export const DECISION_QUERY_WARNING_CODES = [
  "query_words_apart",
  "query_words_absent",
] as const;

type DecisionQueryWarningCode = (typeof DECISION_QUERY_WARNING_CODES)[number];

export type DecisionQueryWarning = {
  readonly code: DecisionQueryWarningCode;
  readonly message: string;
  readonly hint: string;
};

export const queryWordsApartWarning = ({
  absentWords,
  presentWords,
  retry,
}: {
  absentWords: readonly string[];
  presentWords: readonly string[];
  retry: { query: string; hitCount: number };
}): DecisionQueryWarning => ({
  code: "query_words_apart",
  message: [
    "No paragraph of this decision holds every word of this query.",
    ...(absentWords.length === 0
      ? []
      : [`Nowhere in the decision: ${absentWords.join(", ")}.`]),
    `In the decision, but without the rest: ${presentWords.join(", ")}.`,
  ].join(" "),
  hint: `Call read_case_law_decision for this decision with query ${JSON.stringify(retry.query)}: ${String(retry.hitCount)} ${retry.hitCount === 1 ? "paragraph holds" : "paragraphs hold"} those words, which is not the whole query.`,
});

export const queryWordsAbsentWarning = ({
  language,
  words,
}: {
  language: string;
  words: readonly string[];
}): DecisionQueryWarning => ({
  code: "query_words_absent",
  message: `None of these words occurs in this decision: ${words.join(", ")}.`,
  hint: `Query in the decision's language (${language}), read it by page, or call search_case_law to find decisions that use these words.`,
});

/** Each decision-query code's producer, total over its set like the others. */
export const DECISION_QUERY_WARNING_PRODUCERS = {
  query_words_apart: () =>
    queryWordsApartWarning({
      absentWords: ["zzvz"],
      presentWords: ["změna", "nabídky"],
      retry: { query: "změna nabídky", hitCount: 2 },
    }),
  query_words_absent: () =>
    queryWordsAbsentWarning({ language: "cs", words: ["innocence"] }),
} as const satisfies Record<
  DecisionQueryWarningCode,
  () => DecisionQueryWarning
>;

/**
 * A court the corpus stores under several spellings (with and without the
 * country, say) is one court, so a value naming it reads as every spelling,
 * and the note lists them: the caller sees the filter that ran.
 */
export const filterReadWarning = ({
  filter,
  received,
  values: [value, ...others],
}: {
  filter: string;
  received: string;
  values: readonly [string, ...string[]];
}): AgentCaseLawSearchWarning =>
  others.length === 0
    ? {
        code: "filter_read",
        message: `Read ${filter} ${received} as "${value}".`,
        hint: `Pass ${filter} "${value}" to search the same way without this note.`,
      }
    : {
        code: "filter_read",
        message: `Read ${filter} ${received} as one ${filter} stored under ${String(others.length + 1)} spellings, and matched each: ${[value, ...others].map((spelling) => `"${spelling}"`).join(", ")}.`,
        hint: `Pass ${filter} "${value}" to search the same ${filter} the same way.`,
      };

export const filterDroppedWarning = ({
  filter,
  received,
  known,
}: {
  filter: string;
  received: string;
  /** The values the caller could have meant, most useful first; bounded. */
  known: string;
}): AgentCaseLawSearchWarning => ({
  code: "filter_dropped",
  message: `${received} names no single ${filter}, so this search ran without the ${filter} filter.`,
  hint: `To narrow by ${filter}, pass one of the stored values. ${known}`,
});

/**
 * The filter named one value the data knows, but no stored record carries
 * it: a court no decision in the corpus is filed under. Narrowing to it would
 * empty the search, and narrowing to a neighbour would answer for a value the
 * caller did not name, so the filter is dropped and both are said.
 */
export const filterNotHeldWarning = ({
  filter,
  received,
  value,
  known,
}: {
  filter: string;
  received: string;
  /** The value the filter was read as. */
  value: string;
  /** The stored values the caller could narrow to instead; bounded. */
  known: string;
}): AgentCaseLawSearchWarning => ({
  code: "filter_dropped",
  message: `${received} names ${filter} "${value}", which no stored decision is filed under, so this search ran without the ${filter} filter.`,
  hint: `To narrow by ${filter}, pass one of the stored values. ${known}`,
});

/**
 * The stored values a filter is read against were unavailable in time, so
 * the search compared the value as sent: an exact stored spelling still
 * matches, any other spelling matches nothing.
 */
export const filterUnreadWarning = ({
  filter,
}: {
  filter: string;
}): AgentCaseLawSearchWarning => ({
  code: "filter_unread",
  message: `The stored ${filter} values could not be read in time, so the ${filter} filter was used exactly as sent.`,
  hint: `If this page looks narrower than expected, pass ${filter} as the corpus stores it, or search again.`,
});

/**
 * A phrasing of a several-phrasing search stopped on the call's time budget
 * while the others finished. Its absence from the page is not "nothing
 * matched", so it is said, and the page's cursor runs it again from where it
 * stood: its continuation, or its first page if it had not returned one.
 */
export const phrasingTimedOutWarning = ({
  query,
}: {
  query: string;
}): AgentCaseLawSearchWarning => ({
  code: "phrasing_timed_out",
  // The phrasing is named: two phrasings can time out on one page, and the
  // call keeps each distinct note once, so identical wording would merge them.
  message: `The phrasing ${JSON.stringify(query)} ran out of the search's time budget, so the page holds none of its hits; the phrasings that finished are on the page.`,
  hint: "Pass the returned nextCursor as cursor, with the same queries in the same order, to run this phrasing again; the phrasings that finished continue from their next page. If it times out again, search it on its own or narrow it with a court, date range or provision filter.",
});

/**
 * A short page whose top-up with partial matches did not finish. What it holds
 * is correct but not everything it would normally hold, which the caller cannot
 * tell from the hits, so the page is never `complete` and its cursor runs the
 * phrasing again. The phrasing is named for the same reason as above.
 */
export const partialMatchesUnreadWarning = ({
  query,
}: {
  query: string;
}): AgentCaseLawSearchWarning => ({
  code: "partial_matches_unread",
  message: `Decisions holding only some of the words of ${JSON.stringify(query)} could not be read in time, so this page may hold fewer "some_terms" hits than usual, or none. Do not read the shorter list as all there is.`,
  hint: "Pass the returned nextCursor as cursor, with the same queries in the same order, to run this phrasing again with its partial matches; it may repeat the hits above. If they stay unread after a rerun, search this phrasing on its own or narrow it with a court, date range or provision filter. Pass strict: true if only decisions holding every word are wanted.",
});

export const manyRequiredTermsWarning = ({
  terms,
  wordCount,
  slots,
}: {
  /** The terms and quoted phrases the phrasing required, as `queryUsed` spells them. */
  terms: readonly string[];
  /** The words those terms hold, a phrase counting each of its words. */
  wordCount: number;
  /** The result slots the phrasing was given on this page. */
  slots: number;
}): AgentCaseLawSearchWarning => ({
  code: "many_required_terms",
  message: `This phrasing has ${String(wordCount)} words and fewer decisions than its ${String(slots)} result slots hold every one of them: ${terms.join(", ")}.`,
  hint: "Each hit's terms.missing names the words it lacks. Drop the least central of these words, or move an alternative wording into a phrasing of its own, to find decisions that hold all of them.",
});

export const provisionCitedWidelyWarning = ({
  provision,
}: {
  /** The provision as the caller wrote it. */
  provision: string;
}): AgentCaseLawSearchWarning => ({
  code: "provision_cited_widely",
  message: `${provision} has more citation links than one search can enumerate, so only the topic's best-ranked matches this search scans are checked against them: a decision that cites it and matches the topic but ranks past that scan may be missing.`,
  hint: "Add a subsection or letter to the provision, or more topic words, to narrow; or omit queries to page through decisions with a recorded link to the provision.",
});

export const provisionScopeUnreadWarning = ({
  provision,
}: {
  /** The provision as the caller wrote it. */
  provision: string;
}): AgentCaseLawSearchWarning => ({
  code: "provision_scope_unread",
  message: `The decisions citing ${provision} could not be enumerated within this search's time budget, so only the topic's best-ranked matches this search scans are checked against its citations: a decision that cites it and matches the topic but ranks past that scan may be missing.`,
  hint: "Repeat this search to try again, or omit queries to page through decisions with a recorded link to the provision.",
});

export const citationCountsUnreadWarning = ({
  countries,
}: {
  /** The countries of the hits whose count is unknown. */
  countries: readonly string[];
}): AgentCaseLawSearchWarning => ({
  code: "citation_counts_unread",
  message: `Not every decision that could cite a decision from ${countries.join(", ")} is read, so a citationCount of 0 there means the count is unknown, not that nothing cites it.`,
  hint: "Do not rank or describe those hits by citationCount; judge them by court, date and text.",
});

/**
 * The warning for a page that holds partial matches, chosen by where the page
 * put them. A page that lists them after the full matches and one that ranks
 * them among the full matches are told apart, because "appended after" read
 * off a page in score order sends the caller to the wrong end of the list.
 */
export const partialMatchesWarning = ({
  partial,
  countsStrictSet,
  order,
}: {
  /** How many returned hits hold only some of the phrasing's words. */
  partial: number;
  /**
   * Whether the response's total and facets are this phrasing's strict set:
   * true for a single phrasing, false once several are merged (the total is
   * uncounted and the facets describe the first phrasing only).
   */
  countsStrictSet: boolean;
  /** The order the page's hits are in. */
  order: CaseLawHitOrder;
}): CaseLawSearchWarning => {
  const hits = `${String(partial)} hit${partial === 1 ? "" : "s"} marked match "some_terms"`;
  const counted = countsStrictSet
    ? "; the total and facets count only the decisions holding every word"
    : "";
  switch (order) {
    case "all_words_first":
      return {
        code: "partial_matches_appended",
        message: `Few decisions held every word, so ${hits} ${partial === 1 ? "was" : "were"} appended after the ones that did${counted}.`,
        hint: 'Read the "all_terms" hits first; judge each "some_terms" hit by its snippet, or pass strict: true to search only for decisions holding every word.',
      };
    case "score":
      return {
        code: "partial_matches_ranked",
        message: `${hits} ${partial === 1 ? "holds" : "hold"} only some of the words and ${partial === 1 ? "is" : "are"} ranked among the decisions holding every word, by how many of the words and how rare${counted}.`,
        hint: "Each hit's terms say which words it holds and which it lacks; pass strict: true to search only for decisions holding every word.",
      };
    default:
      order satisfies never;
      return panic("Unhandled case-law hit order");
  }
};

/**
 * The values a facet counted for an empty page's filters, appended to its
 * `no_hits_filtered` hint so the next call can pick a value that exists
 * rather than guess another. A facet counts its own dimension under the
 * request's other filters, so these are the values that would have matched.
 */
export const withFacetValues = (
  warning: CaseLawSearchWarning,
  values: readonly { filter: string; values: readonly string[] }[],
): CaseLawSearchWarning => {
  const listed = values.filter((entry) => entry.values.length > 0);
  if (warning.code !== "no_hits_filtered" || listed.length === 0) {
    return warning;
  }
  const sentences = listed.map(
    ({ filter, values: known }) =>
      `${filter} values with hits under the other filters: ${known.map((value) => `"${value}"`).join(", ")}.`,
  );
  return { ...warning, hint: `${warning.hint} ${sentences.join(" ")}` };
};

/**
 * The producer of each code, for the census. A code is guidance a caller
 * reads verbatim, so one no search can produce has to be deleted rather than
 * left in the list; total over the code set, so a new code cannot land
 * without a producer to point at.
 */
export const CASE_LAW_SEARCH_WARNING_PRODUCERS = {
  function_words_optional: () => functionWordsWarning(["na"]),
  collection_citation_unresolved: () =>
    collectionCitationUnresolvedWarning("Rc 60/2015"),
  no_hits: noHitsWarning,
  no_hits_filtered: () => noHitsFilteredWarning(["court"]),
  partial_matches_appended: () =>
    partialMatchesWarning({
      partial: 3,
      countsStrictSet: true,
      order: "all_words_first",
    }),
  partial_matches_ranked: () =>
    partialMatchesWarning({
      partial: 3,
      countsStrictSet: true,
      order: "score",
    }),
} as const satisfies Record<
  CaseLawSearchWarningCode,
  () => CaseLawSearchWarning
>;

/** The agent-only codes' producers, total over their set like the above. */
export const AGENT_CASE_LAW_SEARCH_WARNING_PRODUCERS = {
  filter_read: () =>
    filterReadWarning({
      filter: "court",
      received: '"NS"',
      values: ["Nejvyšší soud"],
    }),
  filter_dropped: () =>
    filterDroppedWarning({
      filter: "court",
      received: '"Česká republika"',
      known: 'Known values include "Nejvyšší soud".',
    }),
  filter_unread: () => filterUnreadWarning({ filter: "court" }),
  provision_cited_widely: () =>
    provisionCitedWidelyWarning({
      provision: "§ 2910 OZ",
    }),
  provision_scope_unread: () =>
    provisionScopeUnreadWarning({
      provision: "§ 2910 OZ",
    }),
  many_required_terms: () =>
    manyRequiredTermsWarning({
      terms: [
        "promlčení",
        "náhrady",
        "škody",
        "subjektivní",
        "lhůta",
        "vědomost",
      ],
      wordCount: 6,
      slots: 5,
    }),
  phrasing_timed_out: () =>
    phrasingTimedOutWarning({ query: "náhrada škody promlčení" }),
  partial_matches_unread: () =>
    partialMatchesUnreadWarning({ query: "náhrada škody promlčení" }),
  citation_counts_unread: () =>
    citationCountsUnreadWarning({ countries: ["USA"] }),
} as const satisfies Record<
  AgentCaseLawSearchWarningCode,
  () => AgentCaseLawSearchWarning
>;
