import { panic, Result } from "better-result";
import type * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import type { publicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import { TEXT_FIELD_TYPE } from "@stll/api-contract/case-law-text-field";
import {
  caseLawHitGroup,
  type CaseLawHitOrder,
  type CaseLawSearchWarningCode,
  mergedScanOutcome,
  partialMatchesUnread,
  SEARCH_PAGE_END,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
  searchPageEnd,
  searchPageOutcome,
} from "@stll/api-contract/search";
import {
  euProvisionAnchor,
  locateEuProvisionCitations,
} from "@stll/legal-atlas/eu-provision-citations";
import { provisionCitationProfileFor } from "@stll/legal-atlas/provision-citation-profiles";
import {
  checkProvisionPath,
  renderProvisionAnchor,
  resolveProvisionCitation,
} from "@stll/legal-atlas/provision-citation-resolve";
import { Temporal } from "@stll/time";

import { envBase } from "@/api/env-base";
import {
  readCaseLawServingTarget,
  servedProvisionIndexFilter,
} from "@/api/handlers/case-law/decisions/search";
import type { CaseLawSearchCallScope } from "@/api/handlers/case-law/decisions/search-call-scope";
import {
  SEARCH_INPUT_ROLE,
  searchCallCountry,
  type SearchCallProfile,
  searchCallProfileOf,
  type SearchInputRoles,
  searchPhrasingClass,
} from "@/api/handlers/case-law/decisions/search-call-shape";
import {
  type CaseLawProvisionKeyFilter,
  keyDecidesMembership,
  provisionFilterUnavailableBody,
} from "@/api/handlers/case-law/decisions/search-provision-key";
import {
  answeredSearchCallOutcome,
  SEARCH_CALL_OUTCOME,
  type SearchCallOutcome,
  type SearchCallSettlement,
  timeCaseLawSearchPhrasing,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  type CaseLawProvisionFilter,
  caseLawProvisionFilterOf,
  type CaseLawProvisionScope,
  readCaseLawProvisionScopeWithinBudget,
  readProvisionWorkLinked,
} from "@/api/lib/case-law/provision-filter";
import {
  type AgentCaseLawSearchWarning,
  citationCountsUnreadWarning,
  manyRequiredTermsWarning,
  partialMatchesUnreadWarning,
  partialMatchesWarning,
  phrasingTimedOutWarning,
  provisionCitedWidelyWarning,
  provisionScopeUnreadWarning,
} from "@/api/lib/case-law/search-warnings";
import {
  readUsProvisionFilter,
  type UsProvisionRefusalReason,
} from "@/api/lib/case-law/us-provision-filter";
import { projectCaseLawCourt } from "@/api/lib/chat/case-law-court-projection";
import { projectDecisionReference } from "@/api/lib/chat/case-law-result-projections";
import { SEARCH_CASE_LAW_PROJECTION } from "@/api/lib/chat/projections";
import { caseLawJurisdictionProvisionKeySource } from "@/api/lib/legal-search/case-law-index-groups";
import { runInCorpusSearchLane } from "@/api/lib/legal-search/corpus-index-admission";
import { tokenizeCorpusFreeText } from "@/api/lib/legal-search/corpus-query";
import {
  answeredPageOutcome,
  answeredSearchPart,
  mergedSearchContinues,
  type MergedSearchPart,
  mergedSearchPartWire,
  readMergedSearchPart,
  settledPartOutcome,
} from "@/api/lib/legal-search/merged-search-part";
import { runBeforeRequestDeadline } from "@/api/lib/load/request-latency-budget";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { projectionPayload } from "@/api/lib/projection-totality";
import {
  getTenantActionSizePolicy,
  normalizeTenantPageLimit as normalizePage,
} from "@/api/lib/rate-limit/action-size-limits";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedCaseLawSourceId,
} from "@/api/lib/safe-id-boundaries";
import { toolSearchOutcome } from "@/api/lib/search/pagination-outcome-projection";
import { resolveCourtFilter } from "@/api/mcp/case-law-court-filter";
import {
  caseLawJudgmentOf,
  hitInReadingLanguage,
  mcpCaseLawReadingLanguages,
} from "@/api/mcp/case-law-reading-languages";
import {
  MANY_REQUIRED_TERMS_THRESHOLD,
  searchCaseLawTexts,
} from "@/api/mcp/case-law-search-guidance";
import {
  SEARCH_CASE_LAW_TOOL,
  searchCaseLawArgsSchema,
} from "@/api/mcp/case-law-search-input";
import {
  projectMcpRefusal,
  statusCodeToErrorCode,
} from "@/api/mcp/error-codes";
import {
  defaultListCaseLawProvisionDecisions,
  isSearchCaseLawSuccess,
  type SearchCaseLawAnswer,
  type SearchCaseLawSuccess,
} from "@/api/mcp/public-law-handlers";
import { serializeAuthorizedCorpusMcpResourceName } from "@/api/mcp/resource-serialization";
import type {
  InternalToolErrorResult,
  InternalToolResult,
} from "@/api/mcp/tool-types";
import {
  buildCaseLawDecisionAppUrl,
  caseLawSearchTimeoutResult,
  DEFAULT_SEARCH_LIMIT,
  handlerResultMessage,
  handlerStatusOf,
  internalFailureResult,
  invalidCursorResult,
  isCaseLawSearchTimeout,
  legalCitationLinkFields,
  legalNotFound,
  searchRefusalResult,
  searchToolCallOutcome,
  structuredErrorResult,
  toolDataResult,
  toPlainTextSnippet,
} from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

import { boundCaseLawSearchHeadnotes } from "./case-law-search-headnotes";
import { searchNotesForCall } from "./search-notes";

/** What the engine answers for a cursor it cannot decode. */
const INVALID_CURSOR_MESSAGE = "Invalid cursor";

/** Read once at module load: tools/list is fixed for a running server. */
export const SEARCH_CASE_LAW_TEXTS = searchCaseLawTexts(
  envBase.MCP_CASE_LAW_SEARCH_GUIDANCE,
);
export const searchCaseLawArgs = searchCaseLawArgsSchema(SEARCH_CASE_LAW_TEXTS);

type CaseLawSearchHit = SearchCaseLawSuccess["hits"][number];

/**
 * One decision in the merged page: the hit as the best-ranking query returned
 * it, that rank, and which queries returned it at all.
 */
type MergedCaseLawHit = {
  hit: CaseLawSearchHit;
  /** `all_terms` when any query returned the decision as holding every word. */
  match: CaseLawSearchHit["match"];
  matchedQueries: number[];
  rank: number;
  /** The query whose hit represents the decision, which its words are of. */
  queryIndex: number;
};

/**
 * Merge one page per query into one page of distinct judgments.
 *
 * A hit carries no score on the wire, so its rank position within its own
 * query's page is the only comparable signal: a decision keeps the hit from
 * the query that ranked it highest, and ties go to the decision more
 * phrasings agree on, then to its id so the order is total.
 *
 * Within the page, and deliberately not across pages. Suppressing a repeat on
 * a later page means carrying every emitted id in the cursor: at the page
 * sizes this tool serves that is kilobytes of opaque string a model has to
 * copy back verbatim, and bounding it means a page count past which paging
 * simply stops. Repeating a decision costs a slot; refusing to page costs the
 * results. The input descriptions say which guarantee this is, and
 * `decisionId` is the key a caller dedupes on.
 */
export const mergeCaseLawSearchHits = (
  pagesByQuery: readonly (readonly CaseLawSearchHit[])[],
  // The order the search answered in: the merge keeps it, so a phrasing
  // reads in the same order here as from the search itself.
  order: CaseLawHitOrder,
): readonly MergedCaseLawHit[] => {
  const merged = new Map<string, MergedCaseLawHit>();
  for (const [queryIndex, hits] of pagesByQuery.entries()) {
    for (const [rank, hit] of hits.entries()) {
      const judgment = caseLawJudgmentOf(hit).key;
      const seen = merged.get(judgment);
      if (seen === undefined) {
        merged.set(judgment, {
          hit,
          match: hit.match,
          matchedQueries: [queryIndex],
          rank,
          queryIndex,
        });
      } else {
        // Queries are walked in index order, so this stays ascending.
        if (seen.matchedQueries.at(-1) !== queryIndex) {
          seen.matchedQueries.push(queryIndex);
        }
        // A full match represents the decision over any partial one: its hit
        // (excerpt) and rank stand, and ranks compare only within one class,
        // so a promoted decision never sorts by its partial rank.
        const group = caseLawHitGroup(hit.match, order);
        const seenGroup = caseLawHitGroup(seen.match, order);
        if (group < seenGroup || (group === seenGroup && rank < seen.rank)) {
          seen.hit = hit;
          seen.rank = rank;
          seen.match = hit.match;
          seen.queryIndex = queryIndex;
        }
      }
    }
  }
  // The id tiebreak is a code-unit comparison, not a collation: a decision id
  // is an opaque key, and all the order has to be is total and stable.
  return [...merged.values()].toSorted(
    (left, right) =>
      // Under `all_words_first` partial matches follow every full match:
      // within one query they are appended after it, and ranks of different
      // queries are not comparable across that line. Under `score` both
      // matches share one group and rank decides.
      caseLawHitGroup(left.match, order) -
        caseLawHitGroup(right.match, order) ||
      left.rank - right.rank ||
      right.matchedQueries.length - left.matchedQueries.length ||
      (left.hit.decisionId < right.hit.decisionId ? -1 : 1),
  );
};

/**
 * The order the merged page keeps: the one every phrasing's page names. All
 * phrasings of a call read one generation, so they name the same order; a
 * call whose pages disagree keeps full matches first, which no page's own
 * order contradicts within itself.
 */
export const mergedCaseLawHitOrder = (
  pages: readonly Pick<SearchCaseLawSuccess, "hitOrder">[],
): CaseLawHitOrder => {
  const orders = new Set(pages.map(({ hitOrder }) => hitOrder));
  const [only] = orders;
  return orders.size === 1 && only !== undefined ? only : "all_words_first";
};

/** Where each query of a call resumes (`MergedSearchPart`). */
type CaseLawSearchCursors =
  | { type: "cursors"; parts: readonly MergedSearchPart[] }
  | { type: "invalid" }
  | { type: "count_mismatch"; encoded: number };

/**
 * A single query pages on the engine's own cursor, passed through verbatim;
 * several queries page on one envelope carrying a sub-cursor each. The two
 * grammars are disjoint (an engine cursor never decodes to a JSON array), so
 * one decode tells them apart and a cursor issued for a different number of
 * queries is rejected rather than silently continuing the wrong one.
 */
export const resolveCaseLawSearchCursors = ({
  cursor,
  queryCount,
}: {
  cursor: string | undefined;
  queryCount: number;
}): CaseLawSearchCursors => {
  // An empty string is a model spelling an absent optional, not a page
  // boundary: decoding it would answer "invalid cursor" for a first page.
  if (cursor === undefined || cursor.length === 0) {
    return {
      type: "cursors",
      parts: Array.from({ length: queryCount }, () => ({
        type: "first" as const,
      })),
    };
  }
  const parts = decodePaginationCursor(cursor);
  if (parts === null) {
    // One query pages on the engine's own cursor, which the engine decodes.
    // Several page on this envelope, and a string that is not one was never
    // issued for them: it is an unreadable cursor, not a cursor for a
    // different number of queries.
    return queryCount === 1
      ? { type: "cursors", parts: [{ type: "continues", cursor }] }
      : { type: "invalid" };
  }
  const read = parts.map(readMergedSearchPart);
  if (!read.every((part) => part !== null)) {
    return { type: "invalid" };
  }
  return read.length === queryCount
    ? { type: "cursors", parts: read }
    : { type: "count_mismatch", encoded: read.length };
};

/**
 * The values each filter the request set could have taken, from a page's own
 * facets: each facet counts its dimension under the other filters, so these
 * are the values that would have matched. Named on an empty page so the next
 * call picks one rather than guessing another.
 */
export const facetValuesForFilters = ({
  facets,
  filters,
}: {
  facets: SearchCaseLawSuccess["facets"];
  filters: {
    /** The court spellings the search narrowed by, from either court filter. */
    court: readonly string[] | undefined;
    decisionType: string | undefined;
    language: string | undefined;
  };
}): { filter: string; values: string[] }[] => {
  if (facets === null) {
    return [];
  }
  return [
    ...(filters.court === undefined
      ? []
      : [
          {
            filter: "court",
            values: facets.court.flatMap((tier) =>
              tier.courts.map((bucket) => bucket.value),
            ),
          },
        ]),
    ...(filters.decisionType === undefined
      ? []
      : [
          {
            filter: "decision_type",
            values: facets.decisionType.map((bucket) => bucket.value),
          },
        ]),
    ...(filters.language === undefined
      ? []
      : [
          {
            filter: "language",
            values: facets.language.map((bucket) => bucket.value),
          },
        ]),
  ];
};

/** A query not run again: its results ended, or a budget stopped it. */
type SettledSearchPart = Extract<
  MergedSearchPart,
  { type: "ended" | "stopped" }
>;

/** A query run this call: its first page or a continuation. */
type AskedSearchPart = Extract<
  MergedSearchPart,
  { type: "first" | "continues" }
>;

/**
 * One query's page, a query settled on an earlier page, or a query the
 * call's time budget stopped before it answered. A timed-out query keeps the
 * position it ran from, so the merged page's continuation runs it again.
 */
type CaseLawQueryOutcome =
  | { type: "settled"; part: SettledSearchPart }
  | { type: "page"; part: AskedSearchPart; page: SearchCaseLawSuccess }
  | { type: "timed_out"; part: AskedSearchPart };

type CaseLawSearchAnswer =
  | { type: "page"; page: SearchCaseLawSuccess }
  | { type: "failed"; result: InternalToolErrorResult }
  /** The search ran out of its time budget; `result` is the retryable error. */
  | { type: "timed_out"; result: InternalToolErrorResult };

/** One query's handler answer read as its page or the tool's refusal. */
/**
 * A search the handler refused or failed, in the typed envelope every other
 * failure of this tool uses. A caller's mistake keeps its message and gains a
 * code; anything else is captured and answered generically.
 */
const caseLawSearchFailedResult = (
  answer: unknown,
): InternalToolErrorResult => {
  const unfiltered = provisionFilterUnavailableBody(answer);
  if (unfiltered !== null) {
    return provisionRefusal(unfiltered.message, unfiltered.hint).result;
  }
  const status = handlerStatusOf(answer);
  const code = status?.code ?? 500;
  return status?.message && statusCodeToErrorCode(code) !== "internal_error"
    ? structuredErrorResult(
        projectMcpRefusal({ status: code, message: status.message }),
      )
    : internalFailureResult(answer, "mcp.searchRefusal");
};

const readCaseLawSearchAnswer = (
  answer: SearchCaseLawAnswer,
  cursor: string | undefined,
): CaseLawSearchAnswer => {
  const timeout = caseLawSearchTimeoutResult(answer);
  if (timeout !== null) {
    return { type: "timed_out", result: timeout };
  }
  const refusal = searchRefusalResult(answer);
  if (refusal !== null) {
    return { type: "failed", result: refusal };
  }
  const resultMessage = handlerResultMessage(answer);
  if (resultMessage === INVALID_CURSOR_MESSAGE) {
    return {
      type: "failed",
      result: invalidCursorResult({
        cursor: cursor ?? "",
        tool: SEARCH_CASE_LAW_TOOL,
      }),
    };
  }
  if (resultMessage || !isSearchCaseLawSuccess(answer)) {
    return { type: "failed", result: caseLawSearchFailedResult(answer) };
  }
  // Every reader of the page below takes the outcome its reach implies.
  return {
    type: "page",
    page: { ...answer, paginationOutcome: answeredPageOutcome(answer) },
  };
};

type SearchProvisionRead =
  | { type: "resolved"; provision: CaseLawProvisionFilter }
  | { type: "refused"; result: InternalToolErrorResult };

/** The refusal when a provision's own profile cannot spell the path a filter seeks. */
const UNSPELLED_PROVISION =
  "The provision's path cannot be spelled in its act's anchors";

const provisionRefusal = (
  message: string,
  hint: string,
): Extract<SearchProvisionRead, { type: "refused" }> => ({
  type: "refused",
  result: structuredErrorResult({
    code: "validation_error",
    message,
    hint,
    issues: [
      {
        path: "provision",
        message,
        reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
      },
    ],
  }),
});

/**
 * No EU provision links are recorded yet, so a corrected EU filter would only
 * answer not_found: the next call a refusal names is the text search.
 */
const EU_PROVISION_FILTER_HINT =
  "Omit provision and name the EU provisions in queries.";

const US_PROVISION_EXAMPLE = '"42 U.S.C. § 2000e-2(a)(1)"';

/** What a refused United States provision is, and what to write instead. */
const US_PROVISION_REFUSALS = {
  no_section: {
    message: "The provision names no section of the United States Code",
    hint: `Write its title, code and section, for example ${US_PROVISION_EXAMPLE}, or name it in queries.`,
  },
  regulation: {
    message: "The provision is a regulation, which no filter covers",
    hint: "Omit provision and name the regulation in queries.",
  },
  range: {
    message: "The provision names a range",
    hint: `Pass one section or paragraph without "et seq." or a dash to another, for example ${US_PROVISION_EXAMPLE}; name the others in queries.`,
  },
  several_provisions: {
    message: "The provision names several provisions",
    hint: `Pass one provision per search, for example ${US_PROVISION_EXAMPLE}; search the others separately, or name them in queries.`,
  },
  unread_text: {
    message: "The provision contains text beside the citation",
    hint: `Write the section and its paragraphs alone, without spaces between them, a year or other words, for example ${US_PROVISION_EXAMPLE}; put the rest in queries.`,
  },
  printed_twice: {
    message:
      "The United States Code prints two sections under this number, so it names neither alone",
    hint: "Omit provision and name the section and its subject in queries.",
  },
  too_deep: {
    message: "The provision names more levels than a filter holds",
    hint: "Leave out its innermost paragraphs: a section includes all of them.",
  },
} as const satisfies Record<
  UsProvisionRefusalReason,
  { message: string; hint: string }
>;

/**
 * The provision as the key the index answers it by. The index ranks the
 * decisions for a question, so a call without one is told to add it.
 */
const readUsSearchProvision = (
  text: string,
  queries: readonly string[] | undefined,
): SearchProvisionArgRead => {
  const read = readUsProvisionFilter(text);
  if (read.type === "refused") {
    const { message, hint } = US_PROVISION_REFUSALS[read.reason];
    return provisionRefusal(message, hint);
  }
  if (queries === undefined) {
    return provisionRefusal(
      "A United States provision narrows a search and lists nothing alone",
      "Add queries with the question.",
    );
  }
  return { type: "read", body: { provisionKey: read.key }, warnings: [] };
};

/**
 * Reads the provision a caller names against the country's citation profile,
 * the vocabulary the corpus's provision links were extracted with, as the act
 * in force today. Every refusal names what to send instead.
 */
const resolveSearchProvision = (
  text: string,
  country: string,
): SearchProvisionRead => {
  const citedOn = Temporal.Now.plainDateISO("UTC").toString();
  const euCitations = locateEuProvisionCitations(text, { citedOn });
  if (euCitations.length > 1) {
    return provisionRefusal(
      "The provision names several provisions or a range",
      EU_PROVISION_FILTER_HINT,
    );
  }
  const euCitation = euCitations.at(0);
  if (euCitation !== undefined) {
    const before = text.slice(0, euCitation.start).trim();
    const after = text.slice(euCitation.end).trim();
    if (before.length > 0 || (after.length > 0 && after !== ".")) {
      return provisionRefusal(
        "The provision names several provisions or contains unsupported text",
        EU_PROVISION_FILTER_HINT,
      );
    }
    const { reference } = euCitation;
    const provision = caseLawProvisionFilterOf({
      jurisdiction: "EU",
      work: euCitation.act.celex,
      path: reference,
      anchorOf: (named) =>
        euProvisionAnchor({ ...named, openEnded: false, sentence: null }),
    });
    return provision === null
      ? provisionRefusal(UNSPELLED_PROVISION, EU_PROVISION_FILTER_HINT)
      : { type: "resolved", provision };
  }
  const profile = provisionCitationProfileFor(country);
  if (profile === null) {
    return provisionRefusal(
      `Provision filtering is not available for ${country}`,
      "Omit provision and put the provision in queries instead.",
    );
  }
  const read = resolveProvisionCitation({
    text,
    profile,
    citedOn,
  });
  switch (read.status) {
    case "resolved": {
      // The filter seeks a shortened path of the resolved one: its anchor is
      // minted only once the profile's check has passed that path.
      const provision = caseLawProvisionFilterOf({
        work: read.workIdentifier,
        path: read,
        anchorOf: (path) => {
          const anchor = checkProvisionPath(profile, path).andThen(
            (checkedPath) => renderProvisionAnchor(profile, checkedPath),
          );
          return anchor.isOk() ? anchor.value : null;
        },
      });
      return provision === null
        ? provisionRefusal(
            UNSPELLED_PROVISION,
            'Name the provision as its act prints it, for example "§ 316 odst. 2 ZP".',
          )
        : { type: "resolved", provision };
    }
    case "no_provision":
      return provisionRefusal(
        "The provision names no section",
        'Write it with its section, for example "§ 316 odst. 2 ZP" or "čl. 10 Listiny".',
      );
    case "multiple_provisions":
      return provisionRefusal(
        "The provision names several provisions or a range",
        'Pass one provision per search, for example "§ 316 odst. 2 ZP"; search the others separately, or name them in queries.',
      );
    case "no_act":
      return provisionRefusal(
        "The provision names no act this corpus recognises",
        'Name the act by abbreviation, title or number, for example "§ 316 ZP", "§ 316 zákoníku práce" or "§ 316 zákona č. 262/2006 Sb.".',
      );
    case "ambiguous_act":
      return provisionRefusal(
        "The provision's act name fits more than one act",
        `Name the act by number: ${read.candidates
          .map(({ workIdentifier }) => workIdentifier)
          .join(", ")}.`,
      );
    case "unit_mismatch":
      return provisionRefusal(
        `${read.workIdentifier} is not divided into the units the provision names`,
        "Use the act's own unit: articles (čl.) or sections (§).",
      );
    default:
      read satisfies never;
      return panic(`Unknown provision resolution ${String(read)}`);
  }
};

export const caseLawSearchRequestFilters = ({
  category,
  docket_registers: docketRegisters,
  senate,
  has_legal_sentence: hasLegalSentence,
  language,
  decision_type: decisionType,
  source_id: sourceId,
  date_from: dateFrom,
  date_to: dateTo,
  sort,
  strict,
}: v.InferOutput<typeof searchCaseLawArgs>) => ({
  ...(category === undefined ? {} : { category }),
  ...(hasLegalSentence === undefined ? {} : { hasLegalSentence }),
  ...(docketRegisters === undefined ? {} : { docketRegisters }),
  ...(senate === undefined ? {} : { senate }),
  ...(language === undefined ? {} : { language }),
  ...(decisionType === undefined ? {} : { decisionType }),
  ...(sourceId === undefined
    ? {}
    : { sourceId: brandPersistedCaseLawSourceId(sourceId) }),
  ...(dateFrom === undefined ? {} : { dateFrom }),
  ...(dateTo === undefined ? {} : { dateTo }),
  sort,
  strict,
});

export const validateSearchQueryPage = (limit: number, queryCount: number) => {
  if (getTenantActionSizePolicy() !== undefined && limit < queryCount) {
    return structuredErrorResult({
      code: "validation_error",
      message: "The configured page limit cannot include every search query",
      issues: [
        {
          path: "queries",
          message: "Each query needs at least one result slot.",
          reason: AGENT_INPUT_REFUSAL_REASON.outOfRange,
        },
      ],
      hint: `Send at most ${String(limit)} queries per search_case_law call, keeping the same queries when continuing a cursor.`,
    });
  }
  return undefined;
};

export const mismatchedSearchCursorResult = (
  encoded: number,
  queryCount: number,
) =>
  structuredErrorResult({
    code: "validation_error",
    message: "Cursor was issued for a different set of queries",
    issues: [
      {
        path: "cursor",
        message: `This cursor continues ${String(encoded)} queries; the call carries ${String(queryCount)}.`,
        reason: AGENT_INPUT_REFUSAL_REASON.foreignCursor,
      },
    ],
    hint: `Send the same ${String(encoded)} queries this cursor was issued for, in the same order, or omit 'cursor' to start a new search.`,
  });

export const mcpCorpusQueryVariant = ({
  testDependencies,
}: AuthorizedMcpRequestContext) =>
  testDependencies?.corpusIndexQueryVariant ??
  envBase.CORPUS_INDEX_QUERY_VARIANT;

type ManyRequiredTermsOptions = {
  /** Where the phrasing ran from this call. */
  part: AskedSearchPart;
  /**
   * The page the phrasing returned. What follows it is read from everything
   * the search answered (`searchPageEnd`): only `complete` proves the
   * phrasing was exhausted. Its `queryUsed` is a fixed point of the
   * tokenizer.
   */
  page: Pick<
    SearchCaseLawSuccess,
    "hits" | "nextCursor" | "pageReach" | "paginationOutcome" | "queryUsed"
  >;
  /** The result slots the phrasing was given. */
  slots: number;
};

/**
 * `many_required_terms` for a long phrasing exhausted on its first page,
 * read from the page already returned. A continuation is not asked about: it
 * is short at the end of every result set. A short first page that still
 * carries a cursor (a ranked row gone before hydration) has unread results,
 * and one whose scan stopped on a budget may have them too, so neither is
 * exhausted. A quoted phrase requires each of its words.
 */
const manyRequiredTermsWarnings = ({
  part,
  page,
  slots,
}: ManyRequiredTermsOptions): AgentCaseLawSearchWarning[] => {
  const end = searchPageEnd({
    nextCursor: page.nextCursor,
    paginationOutcome: page.paginationOutcome,
    reach: page.pageReach,
  });
  // Partial matches can fill the slots without one decision holding every
  // word, so only the hits that hold them all count against the slots.
  if (
    part.type !== "first" ||
    end !== SEARCH_PAGE_END.COMPLETE ||
    page.hits.filter(({ match }) => match === "all_terms").length >= slots
  ) {
    return [];
  }
  const tokens = tokenizeCorpusFreeText(page.queryUsed);
  let wordCount = tokens.length;
  for (const { value } of tokens) {
    for (
      let space = value.indexOf(" ");
      space !== -1;
      space = value.indexOf(" ", space + 1)
    ) {
      wordCount += 1;
    }
  }
  return wordCount < MANY_REQUIRED_TERMS_THRESHOLD
    ? []
    : [
        manyRequiredTermsWarning({
          terms: tokens.map((token) =>
            token.type === "phrase" ? `"${token.value}"` : token.value,
          ),
          wordCount,
          slots,
        }),
      ];
};

/** The codes a phrasing's partial matches are told under, in either order. */
export const PARTIAL_MATCH_WARNING_CODES: ReadonlySet<string> = new Set([
  "partial_matches_appended",
  "partial_matches_ranked",
] satisfies readonly CaseLawSearchWarningCode[]);

type PartialMatchWarningOptions = {
  merged: readonly MergedCaseLawHit[];
  /** The order the merged page is in, which decides the warning's wording. */
  order: CaseLawHitOrder;
  queryIndex: number;
  countsStrictSet: boolean;
};

/**
 * The partial-match warning for a phrasing, counted on the merged response
 * the caller reads: a hit another phrasing matched in full is returned as
 * `all_terms`, so it is not counted here. Worded from the merged page's own
 * order, so it never says partial hits follow the full ones on a page that
 * ranks them together.
 */
const partialMatchWarnings = ({
  merged,
  order,
  queryIndex,
  countsStrictSet,
}: PartialMatchWarningOptions): AgentCaseLawSearchWarning[] => {
  const partial = merged.filter(
    (result) =>
      result.match === "some_terms" &&
      result.matchedQueries.includes(queryIndex),
  ).length;
  return partial === 0
    ? []
    : [partialMatchesWarning({ partial, countsStrictSet, order })];
};

/** Says which countries' hits have an unknown `citationCount`, served as 0. */
const citationCountWarnings = ({
  merged,
  queryIndex,
}: Pick<
  PartialMatchWarningOptions,
  "merged" | "queryIndex"
>): AgentCaseLawSearchWarning[] => {
  const countries = new Set(
    merged
      .filter(
        ({ hit, matchedQueries }) =>
          hit.citationCount === null && matchedQueries.includes(queryIndex),
      )
      .map(({ hit }) => hit.country),
  );
  return countries.size === 0
    ? []
    : [citationCountsUnreadWarning({ countries: [...countries].toSorted() })];
};

const caseLawSearchResult = ({
  hit: matchedHit,
  match,
  matchedQueries,
  queryIndex,
  readingLanguages,
}: ReturnType<typeof mergeCaseLawSearchHits>[number] & {
  readingLanguages: readonly string[] | null;
}) => {
  const hit = hitInReadingLanguage(matchedHit, readingLanguages);
  const resource = resourceRef({
    type: RESOURCE_TYPE.CASE_LAW_DECISION,
    id: brandPersistedCaseLawDecisionId(hit.decisionId),
  });
  return {
    matchedQueries,
    ...legalCitationLinkFields({
      url: buildCaseLawDecisionAppUrl({
        caseNumber: hit.caseNumber,
        country: hit.country,
        court: hit.court,
        decisionId: hit.decisionId,
        language: hit.language,
        languageAlternates: hit.languageAlternates,
        slug: hit.slug,
      }),
      sourceUrl: hit.sourceUrl,
    }),
    ...projectDecisionReference(hit),
    citationAuthority: hit.citationAuthority,
    citationCount: hit.citationCount ?? 0,
    country: hit.country,
    ...projectCaseLawCourt(hit),
    decisionDate: hit.decisionDate,
    decisionId: hit.decisionId,
    resourceName: serializeAuthorizedCorpusMcpResourceName(resource),
    decisionType: hit.decisionType,
    decisionTypeKind: hit.decisionTypeKind,
    ecli: hit.ecli,
    language: hit.language,
    matchingPassages: hit.matchingPassages,
    textAvailability: hit.textAvailability,
    match,
    terms: {
      query: queryIndex,
      matched: matchedHit.matchedTerms,
      missing: matchedHit.missingTerms,
    },
    ...(hit.textWithheldReason === null
      ? {
          snippet: toPlainTextSnippet(hit.headline),
          keywords:
            hit.keywords === null
              ? null
              : { ...hit.keywords, items: [...hit.keywords.items] },
          headnote:
            hit.headnote.type === TEXT_FIELD_TYPE.PRESENT ? hit.headnote : null,
        }
      : {
          excerpt: {
            type: "withheld" as const,
            reason: hit.textWithheldReason,
          },
          // Headnote and classifications are the source's own text: the
          // licence that withholds the excerpt withholds them too.
          keywords: null,
          headnote: null,
        }),
  };
};

/**
 * The page's results, one per decision the caller's reading languages serve
 * alike (`mcpCaseLawReadingLanguages`). A language filter asked for the
 * versions it names, so a filtered page stays as matched.
 */
export const caseLawSearchResults = async (
  merged: ReturnType<typeof mergeCaseLawSearchHits>,
  args: v.InferOutput<typeof searchCaseLawArgs>,
  context: Parameters<typeof mcpCaseLawReadingLanguages>[0],
) => {
  // Only a decision with another version has one to stand as, so a page
  // without one reads no settings.
  const shownIn =
    args.language === undefined &&
    merged.some(({ hit }) => hit.languageAlternates.length > 0)
      ? await mcpCaseLawReadingLanguages(context, args.preferred_language)
      : null;
  const served = new Map<string, ReturnType<typeof caseLawSearchResult>>();
  for (const entry of merged) {
    const result = caseLawSearchResult({
      ...entry,
      readingLanguages: shownIn,
    });
    const earlier = served.get(result.decisionId);
    served.set(
      result.decisionId,
      earlier === undefined
        ? result
        : {
            ...earlier,
            matchedQueries: [
              ...new Set([...earlier.matchedQueries, ...result.matchedQueries]),
            ].toSorted((left, right) => left - right),
          },
    );
  }
  return [...served.values()];
};

const queryPartAfter = (outcome: CaseLawQueryOutcome): MergedSearchPart => {
  switch (outcome.type) {
    case "settled":
    case "timed_out":
      return outcome.part;
    case "page":
      return answeredSearchPart(outcome.page).next;
    default:
      outcome satisfies never;
      return panic("Unhandled case-law query outcome");
  }
};

/**
 * The merged page's continuation: null when no query can answer a further
 * page, which makes the merged page the last one; otherwise each query's
 * position, a stopped one included so later pages still report its stop.
 */
const mergedCaseLawSearchCursor = (
  pages: readonly CaseLawQueryOutcome[],
): string | null => {
  const parts = pages.map(queryPartAfter);
  return mergedSearchContinues(parts)
    ? encodePaginationCursor(parts.map(mergedSearchPartWire))
    : null;
};

/**
 * The merged page's outcome: truncated on the time budget when a phrasing
 * timed out (the page's cursor runs it again), else the phrasings' own stops
 * merged by their precedence.
 */
const mergedCaseLawPaginationOutcome = (
  pages: readonly CaseLawQueryOutcome[],
) => {
  if (pages.some(({ type }) => type === "timed_out")) {
    return SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET;
  }
  return mergedScanOutcome(
    pages.flatMap((outcome) => {
      switch (outcome.type) {
        case "page":
          return [outcome.page.paginationOutcome];
        case "settled":
          return [settledPartOutcome(outcome.part)];
        case "timed_out":
          return [];
        default:
          outcome satisfies never;
          return panic("Unhandled case-law query outcome");
      }
    }),
  );
};

type MergedCaseLawPageEndOptions = {
  pages: readonly CaseLawQueryOutcome[];
  /** The page of a call that sent one phrasing. */
  single: SearchCaseLawSuccess | undefined;
  /** Hits on the merged page. */
  hitCount: number;
};

/** How the page a call answers ends: its cursor, and what its reads left. */
export const mergedCaseLawPageEnd = ({
  pages,
  single,
  hitCount,
}: MergedCaseLawPageEndOptions) => {
  // A single phrasing pages on the engine's cursor, except a page whose
  // partial matches went unread: only the envelope can say "run this first
  // page again".
  const nextCursor =
    single === undefined || partialMatchesUnread(single.paginationOutcome)
      ? mergedCaseLawSearchCursor(pages)
      : single.nextCursor;
  return {
    nextCursor,
    // Over the merged hits: a phrasing that read empty keeps its stop beside
    // another one's hits, so the page is never kept as the whole answer.
    paginationOutcome: toolSearchOutcome(
      searchPageOutcome({
        hitCount,
        nextCursor,
        outcome: mergedCaseLawPaginationOutcome(pages),
      }),
    ),
  };
};

export type SearchProvisionArgRead =
  | { type: "refused"; result: InternalToolErrorResult }
  | {
      type: "read";
      /** What every phrasing's search body carries for the provision. */
      body: {
        provision?: CaseLawProvisionFilter;
        provisionScope?: CaseLawProvisionScope;
        /** The same filter, where the index holds the country's citations. */
        provisionKey?: string;
      };
      warnings: AgentCaseLawSearchWarning[];
    };

/** The public case-law reader of a call: production's, or the one a test measures. */
export const caseLawReaderFor = (context: AuthorizedMcpRequestContext) =>
  context.testDependencies?.caseLawPublicReadDb ?? caseLawPublicReadDb;

/**
 * The provision argument, resolved and, for a search with queries, its
 * citing set read once for every phrasing. A set too wide for one search to
 * filter by is said in a warning on each phrasing, without enumerating every citation.
 */
export const readSearchProvision = async ({
  args,
  callScope,
  context,
  country,
}: {
  args: v.InferOutput<typeof searchCaseLawArgs>;
  /** The call's shared reads, which its phrasings' searches use too. */
  callScope: CaseLawSearchCallScope;
  context: AuthorizedMcpRequestContext;
  country: string;
}): Promise<SearchProvisionArgRead> => {
  const text = args.provision;
  if (text === undefined) {
    return { type: "read", body: {}, warnings: [] };
  }
  if (caseLawJurisdictionProvisionKeySource(country) === "us_code_reader") {
    return readUsSearchProvision(text, args.queries);
  }
  const resolved = resolveSearchProvision(text, country);
  if (resolved.type === "refused") {
    return resolved;
  }
  const { provision } = resolved;
  // An act no recorded link names would read as an exact 0 ("nothing cites
  // it") when its citations were never extracted; the caller is told so and
  // sent to the text search, which reads the decisions themselves.
  const readWorkLinked =
    context.testDependencies?.readProvisionWorkLinked ??
    (async (scope) =>
      await caseLawReaderFor(context)(
        async (tx) => await readProvisionWorkLinked(tx, scope),
      ));
  if (!(await readWorkLinked({ jurisdiction: country, provision }))) {
    return {
      type: "refused",
      result: legalNotFound({
        message: `The case-law corpus records no provision links to ${provision.work} yet, so it cannot list the decisions citing ${text}`,
        hint: `Search for the provision as text instead: omit provision and pass queries, for example ${JSON.stringify([text])}.`,
        legalAnswer: {
          reason: "no_stored_links",
          basis: {
            read: "provision",
            scope: provision.work,
            asOf: null,
            completeness: "unchecked",
          },
        },
      }),
    };
  }
  // A provision-only list is complete by construction: no set to read.
  if (args.queries === undefined) {
    return { type: "read", body: { provision }, warnings: [] };
  }
  const readScope =
    context.testDependencies?.readCaseLawProvisionScope ??
    (async (scope) =>
      await readCaseLawProvisionScopeWithinBudget(
        caseLawReaderFor(context),
        scope,
      ));
  const provisionScope = await readScope({ jurisdiction: country, provision });
  if (provisionScope.type === "decisions") {
    return { type: "read", body: { provision, provisionScope }, warnings: [] };
  }
  return {
    type: "read",
    body: { provision, provisionScope },
    warnings: provisionScopeWarnings(
      provisionScope,
      text,
      await readProvisionCandidateCheck({
        callScope,
        context,
        scope: { jurisdiction: country, provision },
      }),
    ),
  };
};

type ReadProvisionIndexFilterOptions = {
  callScope: CaseLawSearchCallScope;
  context: AuthorizedMcpRequestContext;
  scope: { jurisdiction: string; provision: CaseLawProvisionFilter };
};

/**
 * Which decisions the phrasings' searches check against the provision's
 * links: every decision matching the query under the database search, whose
 * statement filters by the links; under the index, the candidates its scan
 * reaches, unless the serving index filters by the provision's key (`filter`,
 * null where it filters by none).
 */
type ProvisionCandidateCheck =
  | { type: "database" }
  | { type: "index"; filter: CaseLawProvisionKeyFilter | null };

/**
 * How the phrasings' searches will check the provision. The database search
 * reads no serving target, so asking for one there would add a statement.
 */
const readProvisionCandidateCheck = async ({
  callScope,
  context,
  scope,
}: ReadProvisionIndexFilterOptions): Promise<ProvisionCandidateCheck> => {
  const provider =
    context.testDependencies?.legalSearchProvider ??
    envBase.LEGAL_SEARCH_PROVIDER;
  if (provider !== "corpus-index") {
    return { type: "database" };
  }
  const readTarget =
    context.testDependencies?.readCaseLawServingTarget ??
    (async (country: string) =>
      await readCaseLawServingTarget(caseLawReaderFor(context), country));
  // The phrasings' own searches read this target through the call scope, so
  // asking it here adds no read. A read that throws keeps the warning: every
  // phrasing awaits the same shared read and answers its failure in its own
  // typed outcome.
  const target = await Result.tryPromise(
    async () =>
      await callScope.servingTarget(
        scope.jurisdiction,
        async () => await readTarget(scope.jurisdiction),
      ),
  );
  return {
    type: "index",
    filter: Result.isError(target)
      ? null
      : servedProvisionIndexFilter(target.value, scope),
  };
};

/**
 * What a search cited too widely for a set tells the caller: nothing under
 * the database search, which checks every match against the links, or where
 * the serving index filters by the provision itself, so the ranking runs over
 * its citing decisions only; otherwise that only the best-ranked candidates
 * the index scans are checked against the links, so a citing match ranked
 * past them may be missing.
 */
const provisionScopeWarnings = (
  scope: Exclude<CaseLawProvisionScope, { type: "decisions" }>,
  provision: string,
  check: ProvisionCandidateCheck,
): AgentCaseLawSearchWarning[] => {
  if (check.type === "database" || keyDecidesMembership(check.filter)) {
    return [];
  }
  switch (scope.type) {
    case "broad":
      return [provisionCitedWidelyWarning({ provision })];
    case "unread":
      return [provisionScopeUnreadWarning({ provision })];
    default:
      scope satisfies never;
      return panic("Unhandled provision scope");
  }
};

type ListSearchCaseLawProvisionOptions = {
  args: v.InferOutput<typeof searchCaseLawArgs>;
  context: AuthorizedMcpRequestContext;
  country: NonNullable<ReturnType<typeof publicCaseLawCountry>>;
  /** Absent when the call named neither queries nor a provision. */
  provision: CaseLawProvisionFilter | undefined;
};

/**
 * A provision with no queries: decisions with a recorded link to it, one
 * page at a time, in the same result shape a search returns. The cursor is
 * the list's own, passed through unchanged.
 */
/** A provision list is the one phrasing of its call. */
export const listSearchCaseLawProvision = async (
  options: ListSearchCaseLawProvisionOptions,
): Promise<InternalToolResult<SearchCaseLawData>> =>
  await timeCaseLawSearchPhrasing({
    index: 0,
    run: async () => await listCaseLawProvisionPage(options),
    answered: (response) => response.status === "success",
  });

const listCaseLawProvisionPage = async ({
  args,
  context,
  country,
  provision,
}: ListSearchCaseLawProvisionOptions): Promise<
  InternalToolResult<SearchCaseLawData>
> => {
  if (provision === undefined) {
    const message = "Pass queries, a provision, or both";
    return structuredErrorResult({
      code: "validation_error",
      message,
      hint: 'Add queries with the question, or provision with the cited statute provision, for example "§ 316 odst. 2 ZP".',
      issues: [
        {
          path: "queries",
          message,
          reason: AGENT_INPUT_REFUSAL_REASON.missing,
        },
      ],
    });
  }
  const {
    court: courtFilter,
    courts: courtListFilter,
    warnings: filterWarnings,
  } = await resolveCourtFilter({
    context,
    country,
    court: args.court,
    courts: args.courts,
  });
  const list =
    context.testDependencies?.listCaseLawProvisionDecisions ??
    defaultListCaseLawProvisionDecisions;
  const provisionText =
    args.provision ?? panic("A provision list has no provision");
  const answer = readCaseLawSearchAnswer(
    await list({
      body: {
        // The list ranks no text; the provision as written is what it reads.
        query: provisionText,
        facets: args.facets,
        sentenceAlignedExcerpt: true,
        headnotePresentation: "expanded",
        limit: normalizePage(args.limit ?? DEFAULT_SEARCH_LIMIT),
        ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
        ...(courtFilter === undefined ? {} : { court: courtFilter }),
        ...(courtListFilter === undefined ? {} : { courts: courtListFilter }),
        ...caseLawSearchRequestFilters(args),
        provision,
        country,
      },
      caseLawDb: caseLawReaderFor(context),
    }),
    args.cursor,
  );
  if (answer.type !== "page") {
    return answer.result;
  }
  const { page } = answer;
  const merged = mergeCaseLawSearchHits([page.hits], page.hitOrder);
  const payload = boundCaseLawSearchHeadnotes({
    headnotes: "included",
    facets: page.facets,
    searches: searchNotesForCall(
      [
        {
          query: provisionText,
          queryUsed: page.queryUsed,
          paginationOutcome: toolSearchOutcome(page.paginationOutcome),
          warnings: [
            ...filterWarnings,
            ...page.warnings,
            ...citationCountWarnings({ merged, queryIndex: 0 }),
          ],
        },
      ],
      [],
    ),
    nextCursor: page.nextCursor,
    paginationOutcome: toolSearchOutcome(page.paginationOutcome),
    results: await caseLawSearchResults(merged, args, context),
    total: page.total,
  });
  return toolDataResult(projectionPayload(SEARCH_CASE_LAW_PROJECTION, payload));
};

type CaseLawSearchCallOutcome =
  | { type: "settled"; part: SettledSearchPart }
  | {
      type: "answered";
      part: AskedSearchPart;
      result: Parameters<typeof readCaseLawSearchAnswer>[0];
    }
  | {
      /**
       * The search rejected. `run` is the search's own promise, so the
       * original failure can still reach the tool boundary unchanged.
       */
      type: "rejected";
      part: AskedSearchPart;
      // oxlint-disable-next-line no-retained-promise/no-retained-promise -- one call's own search outcome
      run: Promise<Parameters<typeof readCaseLawSearchAnswer>[0]>;
      error: unknown;
    };

/**
 * The rejected search the call hands to the tool boundary, if any.
 *
 * A rejection that is the time budget running out is that phrasing's alone,
 * and stays with the phrasings. Any other rejected search goes to the boundary
 * unchanged, which reads it as it always has (an admission outcome, its
 * failure grade).
 */
const caseLawSearchRejectionForBoundary = (
  outcomes: readonly CaseLawSearchCallOutcome[],
): Extract<CaseLawSearchCallOutcome, { type: "rejected" }> | null =>
  outcomes
    .filter(
      (
        outcome,
      ): outcome is Extract<CaseLawSearchCallOutcome, { type: "rejected" }> =>
        outcome.type === "rejected",
    )
    .find(({ error }) => !isCaseLawSearchTimeout(error)) ?? null;

/**
 * Each phrasing's outcome, the call's failure, or the rejected search the call
 * hands to the tool boundary.
 *
 * A phrasing that failed for any reason but its time budget sinks the call.
 * A phrasing that ran out of time while another answered does not: the page
 * carries the phrasings that finished, and the timed-out one is reported as
 * such (`phrasing_timed_out`, truncated outcome) rather than left out, since a
 * merged page silently missing one phrasing reads as "that phrasing found
 * nothing", which is a different answer. `none_finished` is every phrasing
 * run this call having run out of time, however each one expired.
 */
export const readCaseLawQueryPages = (
  outcomes: readonly CaseLawSearchCallOutcome[],
  cursor: string | undefined,
):
  | { type: "failed"; result: InternalToolErrorResult }
  | { type: "none_finished"; result: InternalToolErrorResult }
  | {
      type: "rejected";
      run: Promise<Parameters<typeof readCaseLawSearchAnswer>[0]>;
    }
  | { type: "pages"; pages: CaseLawQueryOutcome[] } => {
  const boundary = caseLawSearchRejectionForBoundary(outcomes);
  if (boundary !== null) {
    return { type: "rejected", run: boundary.run };
  }
  const pages: CaseLawQueryOutcome[] = [];
  let timeout: InternalToolErrorResult | null = null;
  const rejectedTimeouts: unknown[] = [];
  for (const outcome of outcomes) {
    switch (outcome.type) {
      case "settled":
        pages.push(outcome);
        break;
      case "rejected":
        // Only a time-budget rejection reaches here.
        rejectedTimeouts.push(outcome.error);
        pages.push({ type: "timed_out", part: outcome.part });
        break;
      case "answered": {
        const answer = readCaseLawSearchAnswer(outcome.result, cursor);
        switch (answer.type) {
          case "failed":
            return answer;
          case "timed_out":
            timeout ??= answer.result;
            pages.push({ type: "timed_out", part: outcome.part });
            break;
          case "page":
            pages.push({ type: "page", part: outcome.part, page: answer.page });
            break;
          default:
            answer satisfies never;
            return panic("Unhandled case-law search answer");
        }
        break;
      }
      default:
        outcome satisfies never;
        return panic("Unhandled case-law search call outcome");
    }
  }
  if (pages.some(({ type }) => type === "page")) {
    // No error answers these, so reading each is what records it, as an
    // answered timeout is recorded.
    for (const error of rejectedTimeouts) {
      caseLawSearchTimeoutResult(error);
    }
    return { type: "pages", pages };
  }
  // A thrown expiry keeps the answer the tool boundary gives it, so a search
  // reads the same whichever phrasing count it ran with.
  const rejected = rejectedTimeouts.at(0);
  const expired =
    rejected === undefined
      ? timeout
      : (searchRefusalResult(rejected) ??
        caseLawSearchTimeoutResult(rejected) ??
        panic("A rejection kept with the phrasings is not a timeout"));
  return expired === null
    ? { type: "pages", pages }
    : { type: "none_finished", result: expired };
};

/**
 * How long before the call's deadline each phrasing stops, so the call can
 * still answer from the phrasings that finished: merging, projecting and
 * writing the response come after the last phrasing, against the same
 * deadline.
 */
const CASE_LAW_PHRASING_ANSWER_RESERVE_MS = 1000;

/**
 * Run one phrasing's search and keep its promise: a statement the time budget
 * cancelled rejects rather than answers, and whether that rejection is this
 * phrasing's alone is decided once every phrasing has settled. Its index
 * reads queue in lane `lane` (`corpus-index-admission.ts`), so under load
 * the first phrasings finish before the last instead of all of them
 * finishing late together.
 */
export const runCaseLawPhrasing = async (
  part: MergedSearchPart,
  lane: number,
  start: () => Promise<Parameters<typeof readCaseLawSearchAnswer>[0]>,
): Promise<CaseLawSearchCallOutcome> => {
  if (part.type === "ended" || part.type === "stopped") {
    return { type: "settled", part };
  }
  const run = timeCaseLawSearchPhrasing({
    index: lane,
    run: async () =>
      await runInCorpusSearchLane(
        lane,
        async () =>
          await runBeforeRequestDeadline(
            {
              label: "search_case_law.phrasing",
              reserveMs: CASE_LAW_PHRASING_ANSWER_RESERVE_MS,
            },
            start,
          ),
      ),
    answered: isSearchCaseLawSuccess,
  });
  const answered = await Result.tryPromise({
    try: async () => await run,
    catch: (cause) => cause,
  });
  return Result.isOk(answered)
    ? { type: "answered", part, result: answered.value }
    : { type: "rejected", part, run, error: answered.error };
};

/**
 * The `searches[]` entry of a phrasing settled on an earlier page: the
 * interpretation it was asked with, no new warnings, and the stop of one a
 * budget stopped.
 */
export const settledPhrasingNote = ({
  query,
  queryUsed,
  part,
  warnings,
}: {
  query: string;
  queryUsed: string;
  part: SettledSearchPart;
  warnings: readonly AgentCaseLawSearchWarning[];
}) => ({
  query,
  queryUsed,
  paginationOutcome: toolSearchOutcome(settledPartOutcome(part)),
  warnings: [...warnings],
});

/** The `searches[]` entry of a phrasing the time budget stopped. */
export const timedOutPhrasingNote = ({
  query,
  queryUsed,
  warnings,
}: {
  query: string;
  queryUsed: string;
  warnings: readonly AgentCaseLawSearchWarning[];
}) => ({
  query,
  queryUsed,
  paginationOutcome: SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
  warnings: [...warnings, phrasingTimedOutWarning({ query })],
});

export const SEARCH_ADMISSION = {
  domain: "caseLaw",
  surface: "search",
} as const;

/**
 * What a phrasing reads about its result set. Aggregations are read over the
 * whole result set, beside the scan and from the same engine slots, so only a
 * call that names facets pays for them, on its first phrasing. The total is
 * read with those facets; a call that names none gets the hits alone. Every
 * phrasing reads its per-word decision counts, which the answer reports when
 * few decisions hold every word.
 */
export const phrasingResultSet = <Facet>(
  index: number,
  facets: Facet[],
): { facets?: Facet[]; termDecisionCounts: true } =>
  index === 0 && facets.length > 0
    ? { facets, termDecisionCounts: true }
    : { termDecisionCounts: true };

type AnsweredPhrasingWarningsOptions = Parameters<
  typeof manyRequiredTermsWarnings
>[0] &
  PartialMatchWarningOptions & {
    query: string;
    page: { paginationOutcome: { type: string; reason?: string } };
  };

/** What a phrasing that returned a page says about that page. */
export const answeredPhrasingWarnings = ({
  query,
  part,
  page,
  slots,
  merged,
  order,
  queryIndex,
  countsStrictSet,
}: AnsweredPhrasingWarningsOptions): AgentCaseLawSearchWarning[] => [
  ...(partialMatchesUnread(page.paginationOutcome)
    ? [partialMatchesUnreadWarning({ query })]
    : []),
  ...manyRequiredTermsWarnings({ part, page, slots }),
  ...partialMatchWarnings({ merged, order, queryIndex, countsStrictSet }),
  ...citationCountWarnings({ merged, queryIndex }),
];

export type SearchCaseLawArgs = v.InferOutput<typeof searchCaseLawArgs>;

/**
 * Every `search_case_law` parameter's part in a call's shape. The country is
 * reported beside the shape.
 */
const SEARCH_CASE_LAW_INPUT_ROLES = {
  facets: SEARCH_INPUT_ROLE.unshaped,
  queries: SEARCH_INPUT_ROLE.query,
  limit: SEARCH_INPUT_ROLE.unshaped,
  cursor: SEARCH_INPUT_ROLE.page,
  court: SEARCH_INPUT_ROLE.court,
  courts: SEARCH_INPUT_ROLE.courts,
  category: SEARCH_INPUT_ROLE.filter,
  docket_registers: SEARCH_INPUT_ROLE.filter,
  senate: SEARCH_INPUT_ROLE.filter,
  provision: SEARCH_INPUT_ROLE.provision,
  has_legal_sentence: SEARCH_INPUT_ROLE.filter,
  country: SEARCH_INPUT_ROLE.unshaped,
  language: SEARCH_INPUT_ROLE.filter,
  preferred_language: SEARCH_INPUT_ROLE.unshaped,
  decision_type: SEARCH_INPUT_ROLE.filter,
  source_id: SEARCH_INPUT_ROLE.filter,
  date_from: SEARCH_INPUT_ROLE.filter,
  date_to: SEARCH_INPUT_ROLE.filter,
  sort: SEARCH_INPUT_ROLE.unshaped,
  strict: SEARCH_INPUT_ROLE.unshaped,
} as const satisfies SearchInputRoles<SearchCaseLawArgs>;

/** The profile of a validated `search_case_law` call. */
export const searchCaseLawCallProfile = (
  args: SearchCaseLawArgs,
): SearchCallProfile => {
  const country = searchCallCountry(args.country);
  return searchCallProfileOf({
    input: args,
    roles: SEARCH_CASE_LAW_INPUT_ROLES,
    phrasingClasses:
      args.queries?.map((query) => searchPhrasingClass(query, country)) ?? null,
  });
};

/** How a `search_case_law` call ended, from the result its caller is given. */
export const searchCaseLawCallOutcome = (
  settled: SearchCallSettlement<InternalToolResult<SearchCaseLawData>>,
): SearchCallOutcome =>
  searchToolCallOutcome(settled, (data) => {
    // The answer for a country whose search is not available.
    if (!("results" in data)) {
      return SEARCH_CALL_OUTCOME.refused;
    }
    return answeredSearchCallOutcome({
      outcome: data.paginationOutcome,
      shown: data.results.length,
    });
  });
export type SearchCaseLawData = v.InferInput<typeof SEARCH_CASE_LAW_PROJECTION>;
