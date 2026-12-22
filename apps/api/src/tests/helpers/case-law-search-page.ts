import {
  countedSearchTotal,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_TOTAL_TYPE,
} from "@stll/api-contract/search";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

/**
 * What the decisions search handler answers for one phrasing: a complete
 * page with one decision, `dec-<query>`, so a merged page shows which
 * phrasings it came from.
 */
export const answeredCaseLawSearchPage = (query: string) => {
  const caseNumber = `25 Cdo ${String(query.length)}/2024`;
  return {
    paginationOutcome: SEARCH_PAGINATION_COMPLETE,
    pageReach: SEARCH_PAGE_REACH.REACHED,
    facets: null,
    hits: [
      {
        caseNumber,
        caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        citationAuthority: 1,
        citationCount: 0,
        country: "CZE",
        court: "Nejvyšší soud",
        courtAbbreviation: "NS",
        decisionDate: "2024-02-01",
        decisionId: `dec-${query}`,
        decisionType: "judgment",
        decisionTypeKind: "judgment",
        ecli: null,
        headline: query,
        textWithheldReason: null,
        identifiers: [
          { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: caseNumber },
        ],
        language: "cs",
        languageAlternates: [],
        headnote: { type: "absent", reason: "not_published" },
        keywords: null,
        textAvailability: "available",
        matchingPassages: 1,
        match: "all_terms",
        matchedTerms: [],
        missingTerms: [],
        slug: `slug-${query}`,
        sourceUrl: "https://nsoud.cz/rozhodnuti",
      },
    ],
    nextCursor: null,
    total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
    queryUsed: query,
    warnings: [],
  };
};
