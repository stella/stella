import { panic } from "better-result";
import type * as v from "valibot";

import {
  type DecisionQueryIntent,
  isWholeEntryIdentifier,
} from "@stll/api-contract/decision-query-intent";
import {
  type CaseLawHitOrder,
  type CaseLawSearchWarning,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PHASE_NOT_DUE,
  type SearchPhaseCompletion,
} from "@stll/api-contract/search";
import { functionWordsFor } from "@stll/legal-morphology/function-words";

import type { TermDecisionCounts } from "@/api/handlers/case-law/decisions/search-relaxed";
import type { searchDecisionsBodySchema } from "@/api/handlers/case-law/decisions/search-schema";
import { caseLawSearchWarnings } from "@/api/lib/case-law/search-warnings";
import { caseLawQueryLanguage } from "@/api/lib/legal-search/corpus-index-read-contract";
import {
  formatCorpusQueryTokens,
  partitionCorpusQueryTokens,
  tokenizeCorpusFreeText,
} from "@/api/lib/legal-search/corpus-query";
import {
  type CorpusIndexQueryVariant,
  corpusQueryVariant,
} from "@/api/lib/legal-search/corpus-query-variant-policy";
import {
  type LegalAlternatives,
  normalizeLegalAlternatives,
} from "@/api/lib/legal-search/legal-alternatives";

/**
 * What a case-law search will require of the corpus, and what it has to say
 * about the answer.
 *
 * Its own module because both providers read it: which words a search
 * required is a property of the request, not of the engine that answered it,
 * so the corpus-index branch and the Postgres branch must answer identically
 * or the same query means two things depending on a deployment flag.
 */

type PublicSearchBody = v.InferOutput<typeof searchDecisionsBodySchema>;

type SearchDecisionsBody = PublicSearchBody & {
  /** The same filter as `provision`, where the index answers it by key. */
  provisionKey?: string;
};

/** Every request key that is not the query itself or the index it selects. */
type SearchOptionKey = Exclude<keyof PublicSearchBody, "country" | "query">;

/**
 * Whether an option cuts the result set or only shapes it.
 *
 * `narrows` is what an empty page can be blamed on and what a reader can drop
 * to widen one; `shapes` orders, trims, paginates or summarizes a set it does not cut.
 * `country` is neither and is absent above: it is required and selects the
 * index rather than filtering within it, so no reader can drop it.
 *
 * Total over the body's own option keys, so a filter added to the schema
 * fails to compile until it says which it is. A hand-kept list of filter
 * names beside the schema is exactly how an empty page starts being reported
 * as the corpus's fault instead of the new filter's.
 */
const SEARCH_OPTION_EFFECT = {
  // Alternatives only widen: an empty page is never theirs to blame.
  alternatives: "shapes",
  court: "narrows",
  courts: "narrows",
  category: "narrows",
  hasLegalSentence: "narrows",
  docketRegisters: "narrows",
  senate: "narrows",
  provision: "narrows",
  cursor: "shapes",
  dateFrom: "narrows",
  dateTo: "narrows",
  decisionType: "narrows",
  excerpt: "shapes",
  facets: "shapes",
  language: "narrows",
  limit: "shapes",
  offset: "shapes",
  sort: "shapes",
  sourceId: "narrows",
  strict: "shapes",
  termDecisionCounts: "shapes",
} as const satisfies Record<SearchOptionKey, "narrows" | "shapes">;

/** The keys {@link SEARCH_OPTION_EFFECT} marks as cutting the result set. */
type NarrowingOption = {
  [
    TKey in SearchOptionKey
  ]: (typeof SEARCH_OPTION_EFFECT)[TKey] extends "narrows" ? TKey : never;
}[SearchOptionKey];

/**
 * Whether a request carries each narrowing filter. Total over the union the
 * effect map derives, so the two cannot drift in either direction: a key that
 * becomes `narrows` has to gain a reader here, and a reader for a key that no
 * longer narrows stops compiling.
 */
const NARROWING_FILTERS = {
  court: ({ court }) => court !== undefined,
  courts: ({ courts }) => courts !== undefined,
  category: ({ category }) => category !== undefined,
  hasLegalSentence: ({ hasLegalSentence }) => hasLegalSentence !== undefined,
  docketRegisters: ({ docketRegisters }) => docketRegisters !== undefined,
  senate: ({ senate }) => senate !== undefined,
  provision: ({ provision, provisionKey }) =>
    provision !== undefined || provisionKey !== undefined,
  dateFrom: ({ dateFrom }) => dateFrom !== undefined,
  dateTo: ({ dateTo }) => dateTo !== undefined,
  decisionType: ({ decisionType }) => decisionType !== undefined,
  language: ({ language }) => language !== undefined,
  sourceId: ({ sourceId }) => sourceId !== undefined,
} as const satisfies Record<
  NarrowingOption,
  (body: SearchDecisionsBody) => boolean
>;

/**
 * The narrowing filters this request carries, named as the request spells
 * them, in a fixed order: two requests carrying the same filters have to
 * produce the same sentence.
 */
export const narrowingFilters = (body: SearchDecisionsBody): string[] =>
  Object.entries(NARROWING_FILTERS)
    .filter(([, carriesFilter]) => carriesFilter(body))
    .map(([name]) => name)
    .toSorted();

export type DecisionQueryInterpretation = {
  queryVariant: CorpusIndexQueryVariant;
  /** The query as executed, itself re-readable as a query. */
  queryUsed: string;
  /** Function words left out, as the reader wrote them. */
  droppedFunctionWords: readonly string[];
  /** What the clause builder drops, or null to require every word. */
  functionWords: ReadonlySet<string> | null;
  /**
   * The legal-vocabulary alternatives the clause builder ORs in, normalized
   * against this query; empty where the search matches the words as typed.
   */
  legalAlternatives: LegalAlternatives;
};

/**
 * Which of a request's words the search will require, and which alternatives
 * it will accept beside them.
 *
 * Two requests never drop or add a word. `strict` is the caller asking for
 * exactly the words typed, and an identifier is a docket or an ECLI, whose
 * parts are not words at all and whose fall-through to the text index exists
 * precisely to find the decision it names.
 */
type InterpretDecisionQueryOptions = {
  body: SearchDecisionsBody;
  intent: DecisionQueryIntent;
  configuredVariant: CorpusIndexQueryVariant;
};

export const interpretDecisionQuery = ({
  body,
  intent,
  configuredVariant,
}: InterpretDecisionQueryOptions): DecisionQueryInterpretation => {
  // An identifier found among other words leaves them a text search, read
  // like any other should the reference name nothing.
  const verbatim = body.strict === true || isWholeEntryIdentifier(intent);
  const functionWords = verbatim
    ? null
    : functionWordsFor(
        caseLawQueryLanguage({
          jurisdiction: body.country,
          language: body.language,
        }),
      );
  const queryVariant = corpusQueryVariant({ configuredVariant, verbatim });
  const {
    partition: { dropped, required },
  } = partitionCorpusQueryTokens({
    tokens: tokenizeCorpusFreeText(body.query),
    functionWords,
    queryVariant,
    jurisdiction: body.country,
  });
  return {
    queryVariant,
    // The reader's own string wherever nothing was dropped, so a search that
    // changed nothing reports itself back byte for byte rather than a
    // re-tokenised spelling of itself.
    queryUsed:
      dropped.length === 0 ? body.query : formatCorpusQueryTokens(required),
    droppedFunctionWords: dropped,
    functionWords,
    // Normalized again here because the request comes from a client: only
    // words this search requires keep alternatives, within the same bounds
    // the endpoint that proposed them applies.
    legalAlternatives:
      verbatim || body.alternatives === undefined
        ? []
        : normalizeLegalAlternatives(body.alternatives, {
            functionWords,
            query: body.query,
          }),
  };
};

type SearchAnswerOptions = {
  body: SearchDecisionsBody;
  interpretation: DecisionQueryInterpretation;
  /** Hits this page carries. */
  hitCount: number;
  partialHitCount?: number;
  /**
   * Whether this page can speak for the whole result set. A continuation
   * page cannot: it comes back empty at the end of every result set that had
   * hits, so "nothing matched" would be false there.
   */
  countsResultSet: boolean;
  /** How the partial-match phase ended; `not_due` when it had no place here. */
  partialMatches?: SearchPhaseCompletion;
  /** Per-word decision counts, when few decisions hold every word. */
  termDecisionCounts?: TermDecisionCounts | null;
  /** The order the page's hits are in; passage pages tier by construction. */
  hitOrder?: CaseLawHitOrder;
};

export type SearchAnswer = {
  hitOrder: CaseLawHitOrder;
  queryUsed: string;
  relaxedHitCount: number;
  termDecisionCounts: TermDecisionCounts | null;
  warnings: CaseLawSearchWarning[];
};

/** Whether the partial-match phase left nothing unread. */
const partialMatchesAllRead = (phase: SearchPhaseCompletion): boolean => {
  switch (phase.state) {
    case "not_due":
      return true;
    case "skipped":
      return false;
    case "finished":
      return phase.outcome.type === SEARCH_PAGINATION_COMPLETE.type;
    default:
      phase satisfies never;
      return panic("Unhandled search phase state");
  }
};

/**
 * The fields every answer carries beside its page. One builder, so the two
 * providers cannot describe the same request differently.
 */
export const searchAnswer = ({
  body,
  interpretation,
  hitCount,
  partialHitCount = 0,
  countsResultSet,
  partialMatches = SEARCH_PHASE_NOT_DUE,
  termDecisionCounts = null,
  hitOrder = "all_words_first",
}: SearchAnswerOptions): SearchAnswer => ({
  hitOrder,
  queryUsed: interpretation.queryUsed,
  relaxedHitCount: partialHitCount,
  termDecisionCounts,
  warnings: caseLawSearchWarnings({
    droppedFunctionWords: interpretation.droppedFunctionWords,
    partialHitCount,
    hitOrder,
    filters: narrowingFilters(body),
    // With partial matches unread, or a partial pass that stopped before it
    // read them all, an empty page has not shown that nothing matched.
    emptyResultSet:
      countsResultSet &&
      hitCount === 0 &&
      partialMatchesAllRead(partialMatches),
  }),
});
