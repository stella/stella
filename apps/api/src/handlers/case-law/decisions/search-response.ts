import { panic } from "better-result";
import type * as v from "valibot";

import { COURT_TIER_LABELS } from "@stll/api-contract/case-law-court-tiers";
import { DECISION_TYPE_KINDS } from "@stll/api-contract/case-law-decision-types";
import {
  CASE_LAW_SEARCH_WARNING_CODES,
  caseLawPageOutcome,
  type CaseLawPagePhases,
  searchPageOutcome,
} from "@stll/api-contract/search";
import type { DecisionHeadnoteMaxChars } from "@stll/case-law-ingestion-core/decision-headnote";
import { shownDecisionIdentifiers } from "@stll/legal-ast/decision-identifier";

import { CORPUS_SEARCH_CURSOR_WITH_GROUPS_MAX_LENGTH } from "@/api/lib/legal-search/corpus-search-cursor";
import type {
  LegalSearchDefaultProjection,
  LegalSearchProjected,
  LegalSearchProjection,
  LegalSearchUnreadAbsent,
} from "@/api/lib/legal-search/search-projection";
import { LIMITS } from "@/api/lib/limits";
import {
  nullableText,
  truncateHeadlineBytes,
  truncateTextBytes,
} from "@/api/lib/search/response-text-bounds";

import { CASE_SEARCH_TEXT_BYTES as bytes } from "./search-response-limits";
import type { searchDecisionsSuccessResponseSchema } from "./search-schema";

type SearchResponse = v.InferOutput<
  typeof searchDecisionsSuccessResponseSchema
>;
type SearchHit = SearchResponse["hits"][number];
/**
 * A hit before projection: it holds every identifier the decision stores, and
 * only the projection counts what it does not show.
 */
type SearchAnswerHit = Omit<
  SearchHit,
  "identifiersOmitted" | "identifiersOmittedByType"
>;
// The headnote's keywords branch is the readonly contract type; the
// standalone field reads the same shape mutably, so accept the wider one.
const projectKeywords = (
  keywords: Extract<SearchHit["headnote"], { type: "keywords" }>,
) => ({
  type: keywords.type,
  items: keywords.items
    .slice(0, LIMITS.caseLawHeadnoteKeywords)
    .map((text) => truncateTextBytes(text, LIMITS.caseLawHeadnoteMaxChars * 4)),
  omitted:
    keywords.omitted +
    Math.max(0, keywords.items.length - LIMITS.caseLawHeadnoteKeywords),
});

const projectHeadnote = (
  headnote: SearchHit["headnote"],
  maxChars: number,
): SearchHit["headnote"] => {
  switch (headnote.type) {
    case "absent":
      return headnote;
    case "present": {
      const text = truncateTextBytes(headnote.text, maxChars * 4);
      return {
        type: "present",
        text,
        truncated: headnote.truncated || text !== headnote.text,
      };
    }
    case "keywords":
      return projectKeywords(headnote);
    default: {
      headnote satisfies never;
      return panic(`Unhandled headnote: ${String(headnote)}`);
    }
  }
};

const projectIdentifiers = (
  hit: SearchAnswerHit,
): Pick<
  SearchHit,
  "identifiers" | "identifiersOmitted" | "identifiersOmittedByType"
> => {
  const shown = shownDecisionIdentifiers(hit.identifiers, hit);
  const [first, ...rest] = shown.identifiers;
  return {
    ...shown,
    identifiers: [
      {
        type: first.type,
        value: truncateTextBytes(first.value, bytes.identifier),
      },
      ...rest.map((identifier) => ({
        type: identifier.type,
        value: truncateTextBytes(identifier.value, bytes.identifier),
      })),
    ],
  };
};

const projectTerms = (terms: readonly string[]): string[] =>
  terms
    .slice(0, LIMITS.caseLawSearchTermsMax)
    .map((term) => truncateTextBytes(term, bytes.queryUsed));

const projectHit = (
  hit: SearchAnswerHit,
  headnoteMaxChars: number,
): SearchHit => ({
  decisionId: truncateTextBytes(hit.decisionId, bytes.id),
  caseNumber: truncateTextBytes(hit.caseNumber, bytes.caseNumber),
  caseNumberType: hit.caseNumberType,
  slug: nullableText(hit.slug, bytes.slug),
  ecli: nullableText(hit.ecli, bytes.identifier),
  ...projectIdentifiers(hit),
  court: truncateTextBytes(hit.court, bytes.court),
  courtAbbreviation: nullableText(
    hit.courtAbbreviation,
    bytes.courtAbbreviation,
  ),
  courtTier: hit.courtTier,
  country: truncateTextBytes(hit.country, bytes.country),
  language: truncateTextBytes(hit.language, bytes.language),
  languageAlternates: hit.languageAlternates
    .slice(0, LIMITS.caseLawLanguageAlternatesPerGroupMax)
    .map((alternate) => ({
      caseNumber: truncateTextBytes(alternate.caseNumber, bytes.caseNumber),
      caseNumberType: alternate.caseNumberType,
      country: truncateTextBytes(alternate.country, bytes.country),
      court: truncateTextBytes(alternate.court, bytes.court),
      decisionDate: nullableText(alternate.decisionDate, bytes.date),
      id: truncateTextBytes(alternate.id, bytes.id),
      language: truncateTextBytes(alternate.language, bytes.language),
      slug: nullableText(alternate.slug, bytes.slug),
    })),
  decisionDate: nullableText(hit.decisionDate, bytes.date),
  decisionType: nullableText(hit.decisionType, bytes.decisionType),
  decisionTypeKind: hit.decisionTypeKind,
  sourceUrl: nullableText(hit.sourceUrl, bytes.sourceUrl),
  headnote: projectHeadnote(hit.headnote, headnoteMaxChars),
  keywords: hit.keywords === null ? null : projectKeywords(hit.keywords),
  textAvailability: hit.textAvailability,
  textWithheldReason: hit.textWithheldReason,
  headline:
    hit.headline === null
      ? null
      : truncateHeadlineBytes(hit.headline, bytes.headline),
  anchorId: nullableText(hit.anchorId, bytes.anchorId),
  citationCount: hit.citationCount,
  citationAuthority: hit.citationAuthority,
  matchingPassages: hit.matchingPassages,
  match: hit.match,
  matchedTerms: projectTerms(hit.matchedTerms),
  missingTerms: projectTerms(hit.missingTerms),
  createdAt: truncateTextBytes(hit.createdAt, bytes.date),
});

type FacetBucket = NonNullable<SearchResponse["facets"]>["year"][number];
const projectBucket = (bucket: FacetBucket) => ({
  value: truncateTextBytes(bucket.value, bytes.facet),
  label: nullableText(bucket.label, bytes.label),
  count: bucket.count,
});

// Both backends pass their entire successful envelope through this boundary.
/**
 * A search answer before projection: everything the response carries except
 * its pagination outcome, which is derived here from every phase the search
 * ran. No producer states `complete` itself; a page is complete only when
 * `caseLawPageOutcome` says every phase let it be, and an empty page with a
 * cursor never is (`searchPageOutcome`).
 */
export type CaseLawSearchAnswer = Omit<
  SearchResponse,
  "paginationOutcome" | "hits"
> & {
  hits: readonly SearchAnswerHit[];
  phases: CaseLawPagePhases;
};

export const projectCaseLawSearchResponse = (
  response: CaseLawSearchAnswer,
  headnoteMaxChars: DecisionHeadnoteMaxChars = LIMITS.caseLawHeadnoteMaxChars,
): SearchResponse => ({
  hits: response.hits
    .slice(0, LIMITS.caseLawSearchPageSizeMax)
    .map((hit) => projectHit(hit, headnoteMaxChars)),
  facets:
    response.facets === null
      ? null
      : {
          courtYear: response.facets.courtYear,
          court: response.facets.court
            .slice(0, COURT_TIER_LABELS.length)
            .map((tier) => ({
              tierLabel: tier.tierLabel,
              courts: tier.courts
                .slice(0, LIMITS.caseLawFacetLimit)
                .map(projectBucket),
            })),
          year: response.facets.year
            .slice(0, LIMITS.caseLawYearFacetLimit)
            .map(projectBucket),
          // A kind is a short closed value, so only the label needs bounding.
          decisionType: response.facets.decisionType
            .slice(0, DECISION_TYPE_KINDS.length)
            .map(({ count, label, value }) => ({
              value,
              label: nullableText(label, bytes.label),
              count,
            })),
          source: response.facets.source
            .slice(0, LIMITS.caseLawYearFacetLimit)
            .map((bucket) => ({
              ...projectBucket(bucket),
              countType: bucket.countType,
            })),
          language: response.facets.language
            .slice(0, LIMITS.caseLawYearFacetLimit)
            .map(projectBucket),
        },
  total: response.total,
  hitOrder: response.hitOrder,
  relaxedHitCount: response.relaxedHitCount,
  termDecisionCounts:
    response.termDecisionCounts === null
      ? null
      : {
          allTerms: response.termDecisionCounts.allTerms,
          terms: response.termDecisionCounts.terms
            .slice(0, LIMITS.caseLawSearchTermCountsMax)
            .map(({ term, count }) => ({
              term: truncateTextBytes(term, bytes.queryUsed),
              count,
            })),
          countType: response.termDecisionCounts.countType,
        },
  nextCursor: nullableText(
    response.nextCursor,
    CORPUS_SEARCH_CURSOR_WITH_GROUPS_MAX_LENGTH,
  ),
  // Read off the page as it leaves: a row dropped after the scan can empty a
  // page the scan filled.
  paginationOutcome: searchPageOutcome({
    hitCount: response.hits.length,
    nextCursor: response.nextCursor,
    outcome: caseLawPageOutcome(response.phases),
  }),
  pageReach: response.pageReach,
  queryUsed: truncateTextBytes(response.queryUsed, bytes.queryUsed),
  warnings: response.warnings
    .slice(0, CASE_LAW_SEARCH_WARNING_CODES.length)
    .map((warning) => ({
      code: warning.code,
      message: truncateTextBytes(warning.message, bytes.warning),
      hint: truncateTextBytes(warning.hint, bytes.warning),
    })),
});

/** A case-law hit's fields by the read that fills them. */
type CaseLawHitFieldsByRead = {
  excerpt: "headline" | "anchorId";
  words: "match" | "matchedTerms" | "missingTerms";
};

/**
 * The answer's own fields the hits' words decide. Partial matches exist
 * because a page holds decisions with only some of the words (appended after
 * the full matches, or ranked among them by how many words and how rare);
 * `relaxedHitCount` counts them and `warnings` tells them, so a page whose
 * words were not read can state neither. A list of warnings without the
 * partial one would read as complete, so the list goes with the count. What
 * says the answer itself is incomplete (`paginationOutcome`, `pageReach`)
 * comes from the page's phases, not from the words, and every projection
 * keeps it.
 */
type CaseLawAnswerFieldsByRead = {
  excerpt: never;
  words: "relaxedHitCount" | "warnings";
};

/** A case-law search hit as a caller that named `Projection` receives it. */
export type CaseLawSearchHit<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> = LegalSearchProjected<SearchHit, Projection, CaseLawHitFieldsByRead>;

/**
 * A case-law search's answer as a caller that named `Projection` receives
 * it: the fields that projection did not read are absent, never filled with
 * a value that would read as found-nothing.
 */
export type CaseLawSearchResult<
  Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
> = LegalSearchProjected<
  Omit<SearchResponse, "hits">,
  Projection,
  CaseLawAnswerFieldsByRead
> & { hits: CaseLawSearchHit<Projection>[] };

const CASE_LAW_RESULT_PROJECTIONS: {
  [Projection in LegalSearchProjection]: (
    response: SearchResponse,
  ) => CaseLawSearchResult<Projection> &
    LegalSearchUnreadAbsent<Projection, CaseLawAnswerFieldsByRead> & {
      hits: LegalSearchUnreadAbsent<Projection, CaseLawHitFieldsByRead>[];
    };
} = {
  reading: (response) => response,
  preview: ({
    relaxedHitCount: _relaxedHitCount,
    warnings: _warnings,
    hits,
    ...response
  }) => ({
    ...response,
    hits: hits.map(
      ({
        match: _match,
        matchedTerms: _matchedTerms,
        missingTerms: _missingTerms,
        ...hit
      }) => hit,
    ),
  }),
  citation: ({
    relaxedHitCount: _relaxedHitCount,
    warnings: _warnings,
    hits,
    ...response
  }) => ({
    ...response,
    hits: hits.map(
      ({
        headline: _headline,
        anchorId: _anchorId,
        match: _match,
        matchedTerms: _matchedTerms,
        missingTerms: _missingTerms,
        ...hit
      }) => hit,
    ),
  }),
};

/** A projected search's answer with the fields its projection did not read taken off. */
export const projectCaseLawSearchResult = <
  Projection extends LegalSearchProjection,
>(
  projection: Projection,
  response: SearchResponse,
): CaseLawSearchResult<Projection> =>
  CASE_LAW_RESULT_PROJECTIONS[projection](response);
