import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import {
  isLegislationWindowStatus,
  type LegislationDocumentStatus,
} from "@stll/api-contract/legislation-status";
import { pushEach } from "@stll/collections";
import {
  corpusDocumentStemLanguages,
  corpusMorphologyLanguage,
  documentMorphologyLanguage,
} from "@stll/legal-morphology/corpus-language";
import {
  functionWordKey,
  functionWordsFor,
} from "@stll/legal-morphology/function-words";
import type { MorphologyLanguage } from "@stll/legal-morphology/stem";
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
  legislationEffectiveDateClause,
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
 * The language whose function words a statute search may drop, or null: the
 * documents' own where the request filters on one, and otherwise the searched
 * country's.
 */
const legislationQueryLanguage = ({
  jurisdiction,
  language,
}: LegislationQueryScope) =>
  language === undefined
    ? corpusMorphologyLanguage(jurisdiction)
    : documentMorphologyLanguage(language);

/** The first language's stems for every word, the others' as the leaves allow. */
const stemmingOptions = ([
  stemming,
  ...furtherStemmings
]: readonly CorpusStemming[]) => ({ stemming, furtherStemmings });

type RelaxedLegislationClauseOptions = LegislationQueryScope & {
  query: string;
  stemmings?: readonly CorpusStemming[] | undefined;
};

export const relaxedLegislationClause = ({
  query,
  jurisdiction,
  language,
  stemmings = [],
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
    ...stemmingOptions(stemmings),
  });
};

/**
 * The languages the searched versions were stemmed in: those their countries
 * declare, or the one the request's `language` names. The countries' own
 * languages come first, so a long query keeps those stems when the leaf budget
 * cannot pay for every language.
 */
const legislationStemLanguages = ({
  jurisdiction,
  language,
}: LegislationQueryScope): MorphologyLanguage[] => {
  if (language !== undefined) {
    const stated = documentMorphologyLanguage(language);
    return stated === null ? [] : [stated];
  }
  const countries =
    jurisdiction === undefined ? PUBLIC_LEGISLATION_COUNTRIES : [jurisdiction];
  const own = countries.flatMap((country) => {
    const primary = corpusMorphologyLanguage(country);
    return primary === null ? [] : [primary];
  });
  return [...new Set([...own, ...corpusDocumentStemLanguages(countries)])];
};

const legislationStemmings = (
  { textStemField, positionalFields }: LegislationIndexReadContract,
  scope: LegislationQueryScope,
): CorpusStemming[] =>
  textStemField === null
    ? []
    : legislationStemLanguages(scope).map((language) => ({
        language,
        fields: [textStemField],
        positionlessFields: positionalFields.has(textStemField)
          ? []
          : [textStemField],
      }));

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
  const stemmings = legislationStemmings(contract, request);
  const freeText =
    match === "strict"
      ? corpusFreeTextClause(request.query, stemmingOptions(stemmings))
      : relaxedLegislationClause({ ...request, stemmings });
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
      legislationEffectiveDateClause(contract.window, {
        from: request.dateFrom,
        to: request.dateTo,
      }),
    );
  }
  pushEach(clauses, legislationDateClauses(contract, request, now));
  return clauses.join(" AND ");
};
