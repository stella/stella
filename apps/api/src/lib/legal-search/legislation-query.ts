import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import {
  isLegislationWindowStatus,
  type LegislationDocumentStatus,
} from "@stll/api-contract/legislation-status";
import {
  corpusMorphologyLanguage,
  documentMorphologyLanguage,
} from "@stll/legal-morphology/corpus-language";
import {
  functionWordKey,
  functionWordsFor,
} from "@stll/legal-morphology/function-words";
import { normalizeUnicode } from "@stll/text-normalize";
import type { Temporal } from "@stll/time";

import {
  corpusIndexReadContract,
  type LegislationIndexReadContract,
} from "@/api/lib/legal-search/corpus-index-read-contract";
import {
  corpusFreeTextClause,
  type CorpusStemming,
  quoteCorpusValue,
  tokenizeCorpusFreeText,
} from "@/api/lib/legal-search/corpus-query";
import {
  legislationTodayWindow,
  legislationWindowClause,
} from "@/api/lib/legal-search/legislation-index-window";

const CURRENT_STATUS = "current" satisfies LegislationDocumentStatus;

/** Dates and amounts add noise to coverage ranking; section numbers identify passages. */
const NUMERIC_VALUE =
  /(?<![\p{L}\p{M}\p{N}])\d+(?:[.,/–-]\d+)*(?![\p{L}\p{M}\p{N}])/gu;
const SECTION_DESIGNATION =
  /(?<![\p{L}\p{M}\p{N}])(?:§|odst\.?|p[íi]sm\.?)\s*(\d+[a-z]*|[a-z])(?![\p{L}\p{M}\p{N}])/giu;

type LegislationQueryScope = {
  jurisdiction?: string | undefined;
  language?: string | undefined;
};

/**
 * The language a statute search is taken to be written in, or null. The
 * documents' own where the request filters on one, and otherwise the searched
 * country's, so the words are stemmed and their function words dropped under
 * the stemmer that wrote the stems they are compared with.
 */
const legislationQueryLanguage = ({
  jurisdiction,
  language,
}: LegislationQueryScope) =>
  language === undefined
    ? corpusMorphologyLanguage(jurisdiction)
    : documentMorphologyLanguage(language);

type RelaxedLegislationClauseOptions = LegislationQueryScope & {
  query: string;
  stemming?: CorpusStemming | null | undefined;
};

export const relaxedLegislationClause = ({
  query,
  jurisdiction,
  language,
  stemming,
}: RelaxedLegislationClauseOptions): string | null => {
  const designations: string[] = [];
  const rest = normalizeUnicode(query, "NFC").replace(
    SECTION_DESIGNATION,
    (_designation, value: string) => {
      designations.push(value);
      return " ";
    },
  );
  // Quoted designations survive function-word filtering and take the first leaves.
  const text = `${designations.map(quoteCorpusValue).join(" ")} ${rest.replace(NUMERIC_VALUE, " ")}`;
  const functionWords = functionWordsFor(
    legislationQueryLanguage({ jurisdiction, language }),
  );
  // Strict searches retain an all-function-word query; relaxing it would
  // OR unrelated passages without a content word to anchor coverage.
  if (
    functionWords !== null &&
    tokenizeCorpusFreeText(text).every(
      (token) =>
        token.type === "term" &&
        functionWords.has(functionWordKey(token.value)),
    )
  ) {
    return null;
  }
  return corpusFreeTextClause(text, {
    match: "any",
    functionWords,
    stemming,
  });
};

const legislationStemming = (
  { textStemField, positionalFields }: LegislationIndexReadContract,
  scope: LegislationQueryScope,
): CorpusStemming | null => {
  const language = legislationQueryLanguage(scope);
  return textStemField === null || language === null
    ? null
    : {
        language,
        fields: [textStemField],
        positionlessFields: positionalFields.has(textStemField)
          ? []
          : [textStemField],
      };
};

type LegislationCorpusQueryRequest = LegislationQueryScope & {
  query: string;
  documentType?: string | undefined;
  status?: string | undefined;
  source?: string | undefined;
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  asOf?: string | undefined;
};

type LegislationCorpusQueryOptions = {
  request: LegislationCorpusQueryRequest;
  /** The generation the query is sent to. It names the fields it may use. */
  generation: string;
  match: "strict" | "relaxed";
  now: () => Temporal.Instant;
};

/**
 * The versions a date asks for, where the generation can answer it. Only
 * versions PostgreSQL would reject are left out, and it still decides.
 */
const legislationDateClauses = (
  { window }: LegislationIndexReadContract,
  { asOf, status }: LegislationCorpusQueryRequest,
  now: () => Temporal.Instant,
): string[] => {
  if (window === null) {
    return [];
  }
  if (asOf !== undefined) {
    return [legislationWindowClause(window, { openedBy: asOf, openOn: asOf })];
  }
  return status === CURRENT_STATUS
    ? [legislationWindowClause(window, legislationTodayWindow(now()))]
    : [];
};

/** A statute search as the engine reads it, or null where no word is left. */
export const legislationCorpusQuery = ({
  request,
  generation,
  match,
  now,
}: LegislationCorpusQueryOptions): string | null => {
  const contract = corpusIndexReadContract("legislation", generation);
  const stemming = legislationStemming(contract, request);
  const freeText =
    match === "strict"
      ? corpusFreeTextClause(request.query, { stemming })
      : relaxedLegislationClause({ ...request, stemming });
  if (freeText === null) {
    return null;
  }
  const clauses = [
    freeText,
    `(${PUBLIC_LEGISLATION_COUNTRIES.map((country) => `jurisdiction:${quoteCorpusValue(country)}`).join(" OR ")})`,
  ];
  if (request.documentType) {
    clauses.push(`document_type:${quoteCorpusValue(request.documentType)}`);
  }
  // The index holds the stored status. Only a publisher statement is read
  // from it; `current` and `historical` move with the date, so they are
  // filtered when candidates are re-read (`legislationRequestFilters`).
  if (request.status && !isLegislationWindowStatus(request.status)) {
    clauses.push(`status:${quoteCorpusValue(request.status)}`);
  }
  if (request.source) {
    clauses.push(`source:${quoteCorpusValue(request.source)}`);
  }
  if (request.language) {
    clauses.push(`language:${quoteCorpusValue(request.language)}`);
  }
  if (request.dateFrom || request.dateTo) {
    clauses.push(
      `effective_date:[${request.dateFrom ?? "*"} TO ${request.dateTo ?? "*"}]`,
    );
  }
  clauses.push(...legislationDateClauses(contract, request, now));
  return clauses.join(" AND ");
};
