import { panic, Result } from "better-result";
import * as v from "valibot";

import { courtSentenceRecordsSchema } from "@stll/api-contract/case-law-court-sentences";
import type { CourtSentenceRecord } from "@stll/api-contract/case-law-court-sentences";
import {
  createCaseLawDecisionPath,
  createCaseLawDecisionRouteParams,
} from "@stll/api-contract/case-law-decision-route";
import { PUBLIC_CASE_LAW_PAGE_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import type { PublicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import {
  DECISION_BODY_UNAVAILABLE_REASON,
  TEXT_ABSENCE_REASON,
  TEXT_ABSENCE_REASONS,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import type {
  DecisionBodyUnavailableReason,
  ReadDecisionTextFields,
} from "@stll/api-contract/case-law-text-field";
import {
  SEARCH_PAGE_END,
  SEARCH_PAGE_END_UNRECOGNIZED,
  searchPageEnd,
} from "@stll/api-contract/search";
import type { SearchPageEnd } from "@stll/api-contract/search";
import {
  CASE_LAW_SEARCH_PAGINATION_OUTCOME_SCHEMA,
  SEARCH_PAGE_REACH_SCHEMA,
} from "@stll/api-contract/search-schemas";
import {
  DECISION_IDENTIFIER_TYPES,
  DECISION_PRIMARY_REFERENCE_TYPES,
} from "@stll/legal-ast/decision-identifier";
import type { DecisionPrimaryReferenceType } from "@stll/legal-ast/decision-identifier";
import { parseDocumentAst } from "@stll/legal-ast/document-ast";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { UiLocale } from "@stll/locales";

import type { Fetch } from "@/connection/http";
import { ApiRequestError, requestPublicApi } from "@/state/api-request";

/** The public corpus routes the web's case-law pages read. */
const DECISIONS_PATH = "/v1/case/decisions";
const SEARCH_PATH = "/v1/case/decisions/search";

/** Rows a page asks for, as the web's case-law grid does. */
const PAGE_SIZE = 25;

/** The jurisdictions the web's case-law pages offer, in its order. */
export const CASE_LAW_COUNTRIES = PUBLIC_CASE_LAW_PAGE_COUNTRIES;

export type CaseLawCountry = PublicCaseLawCountry;

/**
 * The jurisdiction a reader starts in, by the app's language: the web's
 * `DEFAULT_COUNTRY_BY_LOCALE`, falling back to the first public one.
 */
const COUNTRY_BY_LOCALE: Partial<Record<UiLocale, string>> = {
  cs: "CZE",
  hu: "HUN",
  pl: "POL",
  sk: "SVK",
};

export const defaultCaseLawCountry = (locale: string): CaseLawCountry => {
  const wanted = Object.entries(COUNTRY_BY_LOCALE).find(
    ([language]) => language === locale,
  )?.[1];
  return (
    CASE_LAW_COUNTRIES.find((country) => country === wanted) ??
    CASE_LAW_COUNTRIES[0] ??
    panic("The case-law contract names no public jurisdiction")
  );
};

/** One decision in a list: what its row shows and what opens it. */
const listedDecisionFields = {
  caseNumber: v.string(),
  court: v.string(),
  decisionDate: v.nullish(v.string()),
  decisionType: v.nullish(v.string()),
  headnote: v.optional(v.unknown()),
};

const listResponseSchema = v.object({
  items: v.array(
    v.object({
      id: v.pipe(v.string(), v.minLength(1)),
      ...listedDecisionFields,
    }),
  ),
  nextCursor: v.nullish(v.string()),
});

// A kind, reason or reach a newer server states and this build does not
// know reads as an incomplete answer instead of failing the page.
const paginationOutcomeSchema = v.union([
  CASE_LAW_SEARCH_PAGINATION_OUTCOME_SCHEMA,
  v.pipe(
    v.object({ type: v.string(), reason: v.optional(v.string()) }),
    v.transform(() => SEARCH_PAGE_END_UNRECOGNIZED),
  ),
]);

const pageReachSchema = v.union([
  SEARCH_PAGE_REACH_SCHEMA,
  v.pipe(
    v.string(),
    v.transform(() => SEARCH_PAGE_END_UNRECOGNIZED),
  ),
]);

const searchResponseSchema = v.object({
  hits: v.array(
    v.object({
      decisionId: v.pipe(v.string(), v.minLength(1)),
      ...listedDecisionFields,
    }),
  ),
  nextCursor: v.nullish(v.string()),
  // What follows the page: a search that stopped on a budget ends without a
  // cursor too, and must not read as the end of the results.
  paginationOutcome: paginationOutcomeSchema,
  pageReach: pageReachSchema,
});

export type DecisionSummary = {
  readonly id: string;
  readonly caseNumber: string;
  readonly court: string;
  readonly decisionDate: string | null;
  readonly decisionType: string | null;
  /** The headnote's opening, or the publisher's keywords; null when it has none. */
  readonly preview: string | null;
};

export type DecisionsPage = {
  readonly decisions: readonly DecisionSummary[];
  readonly nextCursor: string | null;
  /** What follows the page; `stopped` when a search ended before its results did. */
  readonly end: SearchPageEnd;
};

/**
 * A page of decisions: the newest in a jurisdiction when nothing is searched
 * for, else the search's matches, as the web's case-law index lists them.
 */
export const listDecisions = async ({
  country,
  cursor,
  fetch,
  query,
  serverUrl,
}: {
  readonly country: CaseLawCountry;
  readonly cursor?: string | null | undefined;
  readonly fetch: Fetch;
  readonly query: string;
  readonly serverUrl: string;
}): Promise<Result<DecisionsPage, ApiRequestError>> => {
  const search = query.trim();
  const after = cursor === null || cursor === undefined ? {} : { cursor };
  if (search === "") {
    const params = new URLSearchParams({
      country,
      limit: String(PAGE_SIZE),
      ...after,
    });
    const listed = await requestPublicApi({
      fetch,
      path: `${DECISIONS_PATH}?${params.toString()}`,
      schema: listResponseSchema,
      serverUrl,
    });
    // The newest decisions page through every one: no budget stops them.
    return listed.map(({ items, nextCursor }) => ({
      decisions: items.map((item) => summarize(item.id, item)),
      nextCursor: nextCursor ?? null,
      end:
        nextCursor === null || nextCursor === undefined
          ? SEARCH_PAGE_END.COMPLETE
          : SEARCH_PAGE_END.MORE,
    }));
  }
  const found = await requestPublicApi({
    body: { country, limit: PAGE_SIZE, query: search, ...after },
    fetch,
    path: SEARCH_PATH,
    schema: searchResponseSchema,
    serverUrl,
  });
  return found.map(({ hits, nextCursor, pageReach, paginationOutcome }) => ({
    decisions: hits.map((hit) => summarize(hit.decisionId, hit)),
    nextCursor: nextCursor ?? null,
    end: searchPageEnd({
      nextCursor: nextCursor ?? null,
      paginationOutcome,
      reach: pageReach,
    }),
  }));
};

/** The next page's decisions after those already shown, each once. */
export const appendDecisionsPage = (
  loaded: readonly DecisionSummary[],
  next: readonly DecisionSummary[],
): DecisionSummary[] => {
  const seen = new Set(loaded.map((decision) => decision.id));
  return [...loaded, ...next.filter((decision) => !seen.has(decision.id))];
};

/**
 * The next page from `cursor`, read on past pages that hold no decision but
 * continue: an empty page with a cursor is not the end of the list. Stops at
 * a page with decisions, the last page or an error. A cursor read before
 * would read the same pages forever, so it fails the read rather than end
 * the list as empty.
 */
export const readNextDecisions = async (
  cursor: string,
  read: (cursor: string) => Promise<Result<DecisionsPage, ApiRequestError>>,
): Promise<Result<DecisionsPage, ApiRequestError>> => {
  const visited = new Set([cursor]);
  let next = await read(cursor);
  while (
    Result.isOk(next) &&
    next.value.decisions.length === 0 &&
    next.value.nextCursor !== null
  ) {
    const at = next.value.nextCursor;
    if (visited.has(at)) {
      return Result.err(
        new ApiRequestError({
          message: "The next page of decisions repeats one already read",
        }),
      );
    }
    visited.add(at);
    next = await read(at);
  }
  return next;
};

const headnoteSchema = v.variant("type", [
  v.object({ type: v.literal("present"), text: v.string() }),
  v.object({
    type: v.literal("keywords"),
    items: v.array(v.string()),
    omitted: v.optional(v.number()),
  }),
]);

/**
 * What a row or the reader shows of a headnote: the text the publisher wrote,
 * or the terms it filed the decision under. Absent, withheld or a kind this
 * build does not know, nothing.
 */
export const headnoteText = (headnote: unknown): string | null => {
  const parsed = v.safeParse(headnoteSchema, headnote);
  if (!parsed.success) {
    return null;
  }
  const value = parsed.output;
  const text =
    value.type === "present" ? value.text.trim() : value.items.join(" · ");
  return text === "" ? null : text;
};

const documentSchema = v.object({
  blocks: v.array(v.unknown()),
  // Keep the legacy block envelope and let parseDocumentAst validate its version.
  version: v.optional(v.unknown()),
});

/** Retain the block envelope accepted by earlier mobile readers. */
const legacyDecisionBlocks = (raw: unknown): readonly unknown[] | null => {
  const parsed = v.safeParse(documentSchema, raw);
  return parsed.success ? parsed.output.blocks : null;
};

const absentField = {
  type: TEXT_FIELD_TYPE.ABSENT,
  reason: TEXT_ABSENCE_REASON.NOT_PUBLISHED,
} as const;
const textFieldSchema = v.variant("type", [
  v.object({ type: v.literal(TEXT_FIELD_TYPE.PRESENT), text: v.string() }),
  v.object({
    type: v.literal(TEXT_FIELD_TYPE.ABSENT),
    reason: v.picklist(TEXT_ABSENCE_REASONS),
  }),
]);
const textFieldsSchema = v.object({
  abstract: v.optional(textFieldSchema, absentField),
  headnote: v.optional(textFieldSchema, absentField),
  legalSentence: v.optional(textFieldSchema, absentField),
  summary: v.optional(textFieldSchema, absentField),
});

/** A court's own legal sentences about a decision, as this app could read them. */
type DecisionCourtSentences =
  | { readonly type: "none" }
  | {
      readonly type: "records";
      readonly records: readonly CourtSentenceRecord[];
    }
  | { readonly type: "unreadable" };

const courtSentencesSchema = v.pipe(
  courtSentenceRecordsSchema,
  v.transform((records): DecisionCourtSentences => ({
    type: "records",
    records,
  })),
);

const decisionSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  caseNumber: v.string(),
  court: v.string(),
  country: v.string(),
  language: v.nullish(v.string()),
  languageAlternates: v.nullish(v.array(v.object({ language: v.string() }))),
  slug: v.nullish(v.string()),
  ecli: v.nullish(v.string()),
  decisionDate: v.nullish(v.string()),
  decisionType: v.nullish(v.string()),
  headnote: v.optional(v.unknown()),
  // Installed apps outlive the vocabulary: a type added later still opens.
  caseNumberType: v.fallback(
    v.picklist(DECISION_PRIMARY_REFERENCE_TYPES),
    DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  ),
  documentAst: v.nullish(documentSchema),
  bodyUnavailableReason: v.optional(
    v.nullable(v.enum(DECISION_BODY_UNAVAILABLE_REASON)),
  ),
  textFields: v.optional(textFieldsSchema, () => v.parse(textFieldsSchema, {})),
  // An unreadable record never costs the decision, and never reads as none:
  // the fallback sits inside, since outside it would answer an absent key too.
  courtLegalSentences: v.optional(
    v.fallback(courtSentencesSchema, { type: "unreadable" }),
  ),
  fulltext: v.nullish(v.string()),
  sourceUrl: v.nullish(v.string()),
});

export type Decision = {
  readonly id: string;
  readonly caseNumber: string;
  readonly court: string;
  readonly ecli: string | null;
  readonly decisionDate: string | null;
  readonly decisionType: string | null;
  readonly headnote: string | null;
  /** The structured text's blocks, as the web's reader draws them. */
  readonly documentAst: DocumentAst | null;
  readonly bodyUnavailableReason?:
    DecisionBodyUnavailableReason | null | undefined;
  readonly blocks: readonly unknown[] | null;
  readonly caseNumberType: DecisionPrimaryReferenceType;
  readonly textFields: ReadDecisionTextFields;
  /** A court's own legal sentences about the decision, with their source. */
  readonly courtLegalSentences: DecisionCourtSentences;
  /** Plain judgment text when the structured document has no body. */
  readonly fulltext: string | null;
  readonly sourceUrl: string | null;
  /** The decision's page on the web, relative to the web app's origin. */
  readonly webPath: string;
};

/** One decision, to read in full. */
export const readDecision = async ({
  decisionId,
  fetch,
  serverUrl,
}: {
  readonly decisionId: string;
  readonly fetch: Fetch;
  readonly serverUrl: string;
}): Promise<Result<Decision, ApiRequestError>> => {
  const read = await requestPublicApi({
    fetch,
    path: `${DECISIONS_PATH}/${encodeURIComponent(decisionId)}`,
    schema: decisionSchema,
    serverUrl,
  });
  return read.map((decision) => ({
    id: decision.id,
    caseNumber: decision.caseNumber,
    court: decision.court,
    ecli: decision.ecli ?? null,
    decisionDate: decision.decisionDate ?? null,
    decisionType: decision.decisionType ?? null,
    headnote: headnoteText(decision.headnote),
    documentAst: parseDocumentAst(decision.documentAst),
    ...(decision.bodyUnavailableReason === undefined
      ? {}
      : { bodyUnavailableReason: decision.bodyUnavailableReason }),
    blocks: legacyDecisionBlocks(decision.documentAst),
    caseNumberType: decision.caseNumberType,
    textFields: decision.textFields,
    courtLegalSentences: decision.courtLegalSentences ?? { type: "none" },
    fulltext: decision.fulltext ?? null,
    sourceUrl: decision.sourceUrl ?? null,
    webPath: createCaseLawDecisionPath(
      createCaseLawDecisionRouteParams({
        caseNumber: decision.caseNumber,
        country: decision.country,
        court: decision.court,
        decisionId: decision.id,
        language: decision.language ?? null,
        languageAlternates: decision.languageAlternates ?? null,
        slug: decision.slug ?? null,
      }),
    ),
  }));
};

function summarize(
  id: string,
  decision: {
    caseNumber: string;
    court: string;
    decisionDate?: string | null | undefined;
    decisionType?: string | null | undefined;
    headnote?: unknown;
  },
): DecisionSummary {
  return {
    id,
    caseNumber: decision.caseNumber,
    court: decision.court,
    decisionDate: decision.decisionDate ?? null,
    decisionType: decision.decisionType ?? null,
    preview: headnoteText(decision.headnote),
  };
}

/** A jurisdiction's flag and short name, for the choice over the list. */
const COUNTRY_LABELS: Readonly<Record<string, string>> = {
  CZE: "🇨🇿 CZ",
  EU: "🇪🇺 EU",
  HUN: "🇭🇺 HU",
  POL: "🇵🇱 PL",
  SVK: "🇸🇰 SK",
};

export const countryLabel = (country: CaseLawCountry): string =>
  COUNTRY_LABELS[country] ?? country;
