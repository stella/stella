import { panic, Result } from "better-result";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import type { AgentInputRefusalReason } from "@stll/agent-input";
import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_NORMALIZATION_KIND,
  AGENT_INPUT_REFUSAL_REASON,
} from "@stll/agent-input";
import {
  CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
  RESOURCE_TYPE,
  resourceRef,
} from "@stll/api-contract";
import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { publicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import {
  DECISION_TEXT_FIELD_KEYS,
  DECISION_TEXT_SOURCE,
  type DecisionBodyUnavailableReason,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import { parseDecisionQuery } from "@stll/api-contract/decision-query-intent";
import { decisionReporterGrammarForJurisdiction } from "@stll/api-contract/decision-reporter-grammar";
import { legalFileFormat } from "@stll/api-contract/document-format";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { publicCountryUnavailable } from "@stll/api-contract/public-country-capability";
import {
  SEARCH_TOTAL_NOT_COUNTED,
  stoppedOnTimeBudget,
} from "@stll/api-contract/search";
import { decisionDocketGrammarForCountry } from "@stll/case-law-ingestion-core/adapter-manifest";
import { mapWithConcurrency } from "@stll/concurrency";
import { COUNTRY_CODES } from "@stll/country-codes";
import { decisionBodyContent } from "@stll/decision-reader/reader-text-pieces.logic";
import { decisionParagraphNumbering } from "@stll/legal-ast/court-paragraph-number";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { corpusTokens } from "@stll/legal-morphology/corpus-tokens";
import {
  CASE_LAW_RESULTS_RESOURCE_URI,
  CITATION_GRAPH_RESOURCE_URI,
} from "@stll/mcp-apps/resource-uri";

import { workspaces } from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { readGatedDecisionCitationDigest } from "@/api/handlers/case-law/decisions/citation-digest";
import {
  caseLawCompletenessReasonSentence,
  caseLawIngestionRunSentence,
  caseLawPublisherStatementSentence,
  caseLawSourceCompletenessSentence,
  caseLawSourceHealthSentence,
} from "@/api/handlers/case-law/decisions/coverage-verdict-sentences";
import {
  DECISION_DOCUMENT_STATE,
  DECISION_TEXT_HOLD,
  decisionDocumentState,
  type DecisionTextHold,
  decisionTextHold,
  type readGatedDecisionWithDocument,
  readsSharedPublicLawCorpus,
} from "@/api/handlers/case-law/decisions/get-deferred-document";
import { createCaseLawSearchCallScope } from "@/api/handlers/case-law/decisions/search-call-scope";
import { searchCallCountry } from "@/api/handlers/case-law/decisions/search-call-shape";
import { interpretDecisionQuery } from "@/api/handlers/case-law/decisions/search-interpretation";
import {
  recordCaseLawSearchCall,
  SEARCH_CALL_SURFACE,
} from "@/api/handlers/case-law/decisions/search-telemetry";
import { dateOfBirthFromColumns } from "@/api/handlers/contacts/person-details";
import { savePracticeJurisdictions } from "@/api/handlers/organization-settings/practice-jurisdictions";
import type { RawJurisdictionInput } from "@/api/handlers/organization-settings/practice-jurisdictions";
import type { readWorkspaceHandler } from "@/api/handlers/workspaces/get";
import type { readOverviewHandler } from "@/api/handlers/workspaces/read-overview";
import type { readWorkspaceContactsHandler } from "@/api/handlers/workspaces/workspace-contacts-read";
import type { readWorkspaceMembersHandler } from "@/api/handlers/workspaces/workspace-members-read";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { parseCachedDecisionAst } from "@/api/lib/case-law/decision-ast-normalization";
import { resolvedDecisionBodyOf } from "@/api/lib/case-law/decision-body-payload";
import { normalizePublicDecisionLanguage } from "@/api/lib/case-law/decision-language";
import { DECISION_READ_STATUS } from "@/api/lib/case-law/decision-read-vocabulary";
import {
  readDecisionReviews,
  requireDecisionReviews,
} from "@/api/lib/case-law/decision-reviews";
import { readPublicDecisionSummaries } from "@/api/lib/case-law/decision-summaries";
import { readPreferredLanguageVersionIds } from "@/api/lib/case-law/language-alternates";
import { withFacetValues } from "@/api/lib/case-law/search-warnings";
import { CASE_LAW_PANEL_PROJECTION } from "@/api/lib/chat/case-law-result-projections";
import { withPublisherLinkKeys } from "@/api/lib/chat/decision-body-source-projection";
import {
  CASE_LAW_COVERAGE_PROJECTION,
  LIST_MATTERS_PROJECTION,
  READ_CASE_LAW_CITATIONS_PROJECTION,
  READ_CASE_LAW_DECISION_PROJECTION,
  READ_CONTACT_PROJECTION,
  READ_CONTENT_ACROSS_MATTERS_PROJECTION,
  SEARCH_ACROSS_MATTERS_PROJECTION,
  SEARCH_CASE_LAW_PROJECTION,
  SET_PRACTICE_JURISDICTIONS_PROJECTION,
} from "@/api/lib/chat/projections";
import { loadPracticeJurisdictions } from "@/api/lib/db/practice-jurisdictions";
import {
  type ExtractedContentSourceProvenance,
  loadCurrentExtractedContents,
  resolveCurrentFileSourceField,
} from "@/api/lib/document-content-provenance";
import { versionForRead } from "@/api/lib/entity-versions/shown-version";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import { LEGAL_FILE_READERS } from "@/api/lib/files/read-legal-file";
import { externalRefFromColumns } from "@/api/lib/imports/external-ref";
import { storedCorpusValidationFailure } from "@/api/lib/legal-search/corpus-storage";
import type { MergedSearchPart } from "@/api/lib/legal-search/merged-search-part";
import { getPublicReadSignal } from "@/api/lib/legal-search/public-read-timeout-context";
import type {
  LegalSearchDefaultProjection,
  LegalSearchProjection,
} from "@/api/lib/legal-search/search-projection";
import { LIMITS } from "@/api/lib/limits";
import { getAppBaseUrl } from "@/api/lib/mcp-connectors/app-urls";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { recordReadWork } from "@/api/lib/observability/request-work";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
} from "@/api/lib/pagination";
import { projectionPayload } from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit as normalizePage } from "@/api/lib/rate-limit/action-size-limits";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedContactId,
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import { decodeCursor } from "@/api/lib/search/cursor";
import {
  describeMissingText,
  loadMissingTextPages,
  loadUnreadPages,
} from "@/api/lib/search/missing-text";
import { toolSearchOutcome } from "@/api/lib/search/pagination-outcome-projection";
import { getSearchReader } from "@/api/lib/search/provider";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import { authorizedWorkspaceIds } from "@/api/lib/workspaces/authorized-workspace-ids";
import { resolveCourtFilter } from "@/api/mcp/case-law-court-filter";
import { decisionBlockDeepLink } from "@/api/mcp/case-law-decision-link";
import {
  decisionEditions,
  decisionOutline,
  type LocatedDecisionBlock,
  locateDecisionBlocks,
} from "@/api/mcp/case-law-decision-outline";
import {
  citationBasisOutput,
  citationSummaryOutput,
  compactDecisionMetadata,
  DECISION_QUERY_SECTIONS,
  decisionParagraphs,
  decisionTextAllowances,
  decisionTextVersion,
  decodeDecisionQueryCursor,
  encodeDecisionQueryCursor,
  pageOfOffset,
  paragraphsMatching,
  paragraphWordsMatcher,
  textPageSpan,
  textPageStarts,
} from "@/api/mcp/case-law-decision-read";
import type {
  DecisionQueryCursorRead,
  DecisionQuerySection,
} from "@/api/mcp/case-law-decision-read";
import { caseLawAgentSearchTotal } from "@/api/mcp/case-law-search-guidance";
import {
  ADMITTED_CASE_LAW_COUNTRIES,
  SEARCH_CASE_LAW_INPUT_ABSENCE,
  SEARCH_CASE_LAW_INPUT_NORMALIZATION,
  SEARCH_CASE_LAW_TOOL,
} from "@/api/mcp/case-law-search-input";
import {
  readDocxVersionMarkdown,
  readEarlierVersionText,
  shownVersionGoneResult,
} from "@/api/mcp/document-version-text";
import { hasEffectiveAuthority } from "@/api/mcp/effective-authority";
import {
  countryInputSchema,
  countryNormalization,
  cursorInput,
  MAX_SEARCH_LIMIT,
  nullAsAbsent,
  uuidInputSchema,
} from "@/api/mcp/input-schemas";
import { legalFileReadError } from "@/api/mcp/legal-file-read-error";
import {
  fullReadPage,
  listDetailInput,
  listIdsInput,
  resolveListSelection,
} from "@/api/mcp/list-selection";
import {
  defaultReadCaseLawCoverageHandler,
  defaultReadGatedDecisionCitationDigest,
  defaultReadGatedDecisionCitations,
  defaultReadGatedDecisionWithDocument,
  defaultSearchDecisionsHandler,
  isReadCaseLawDecisionSuccess,
  type ReadCaseLawDecisionSuccess,
} from "@/api/mcp/public-law-handlers";
import { runPublicSearch } from "@/api/mcp/public-read-request";
import { READ_CONTACT_COLUMNS } from "@/api/mcp/read-contact-columns";
import { serializeAuthorizedCorpusMcpResourceName } from "@/api/mcp/resource-serialization";
import {
  deriveTextFieldPaths,
  runTextFieldSpecs,
} from "@/api/mcp/text-field-spec";
import type {
  InternalToolResult,
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  bindWorkspaceRecorder,
  buildCaseLawDecisionAppUrl,
  DEFAULT_LIST_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  ensureWorkspaceAccess,
  errorResult,
  handlerResultMessage,
  internalFailureResult,
  invalidCursorResult,
  legalCitationLinkFields,
  MAX_LIST_LIMIT,
  MCP_CONTENT_MAX_CHARS,
  notFoundResult,
  structuredEgressPlan,
  structuredErrorResult,
  toolDataResult,
  toPlainCorpusText,
  toPlainTextSnippet,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import { extractedWindowTextCache } from "@/api/mcp/window-read-cache";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { openMcpRead } from "@/api/mcp/write-tool-authority";

import {
  CITATION_READ_DETAIL,
  readCaseLawCitationsArgsSchema,
} from "./case-law-citations-input";
import { boundCaseLawSearchHeadnotes } from "./case-law-search-headnotes";
import { searchNotesForCall } from "./search-notes";
import {
  answeredPhrasingWarnings,
  caseLawReaderFor,
  caseLawSearchRequestFilters,
  caseLawSearchResults,
  facetValuesForFilters,
  listSearchCaseLawProvision,
  mcpCorpusQueryVariant,
  mergeCaseLawSearchHits,
  mergedCaseLawHitOrder,
  mergedCaseLawPageEnd,
  mismatchedSearchCursorResult,
  PARTIAL_MATCH_WARNING_CODES,
  phrasingResultSet,
  readCaseLawQueryPages,
  readSearchProvision,
  resolveCaseLawSearchCursors,
  runCaseLawPhrasing,
  SEARCH_ADMISSION,
  SEARCH_CASE_LAW_TEXTS,
  type SearchCaseLawArgs,
  searchCaseLawArgs,
  searchCaseLawCallOutcome,
  searchCaseLawCallProfile,
  type SearchCaseLawData,
  type SearchProvisionArgRead,
  settledPhrasingNote,
  timedOutPhrasingNote,
  validateSearchQueryPage,
} from "./stella-tools-case-law-helpers";
import {
  buildContactTextFieldSpecs,
  LIST_MATTERS_DETAIL_TEXT_FIELD_SPECS,
  LIST_MATTERS_LIST_TEXT_FIELD_SPECS,
  READ_CONTENT_ACROSS_MATTERS_TEXT_FIELD_SPECS,
  SEARCH_ACROSS_MATTERS_TEXT_FIELD_SPECS,
} from "./stella-tools-text-fields";
import { MCP_NOTE_AUDIENCE } from "./tool-note-audience";

const defaultReadWorkspaceHandler: typeof readWorkspaceHandler = async (
  input,
) =>
  await (
    await import("@/api/handlers/workspaces/get")
  ).readWorkspaceHandler(input);
const defaultReadOverviewHandler: typeof readOverviewHandler = async (input) =>
  await (
    await import("@/api/handlers/workspaces/read-overview")
  ).readOverviewHandler(input);
const defaultReadWorkspaceContactsHandler: typeof readWorkspaceContactsHandler =
  async (input) =>
    await (
      await import("@/api/handlers/workspaces/workspace-contacts-read")
    ).readWorkspaceContactsHandler(input);
const defaultReadWorkspaceMembersHandler: typeof readWorkspaceMembersHandler =
  async (input) =>
    await (
      await import("@/api/handlers/workspaces/workspace-members-read")
    ).readWorkspaceMembersHandler(input);

// --- Input schemas --------------------------------------------------------
// One Valibot schema per tool: the handler parses it and the advertised JSON
// Schema is projected from it, so an unknown key is rejected on both.

const listMattersArgsSchema = nullAsAbsent(
  v.strictObject({
    ids: listIdsInput(),
    detail: listDetailInput(),
    status: v.optional(
      v.pipe(
        v.picklist(["active", "all"]),
        v.description("Default active; all with ids"),
      ),
    ),
    limit: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.mcpListPageSizeMin),
        v.maxValue(MAX_LIST_LIMIT),
        v.description("Max matters to return"),
      ),
    ),
    cursor: cursorInput({
      description: "nextCursor from the previous page",
    }),
  }),
);

const searchAcrossMattersArgsSchema = nullAsAbsent(
  v.strictObject({
    query: v.pipe(
      v.string(),
      v.minLength(LIMITS.mcpNonEmptyMin),
      v.maxLength(LIMITS.searchQueryMaxLength),
      v.description("Search query"),
    ),
    limit: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.mcpPageSizeMin),
        v.maxValue(MAX_SEARCH_LIMIT),
        v.description("Max results to return"),
      ),
    ),
    cursor: cursorInput({
      description: "nextCursor from the previous page",
    }),
  }),
);

const CASE_LAW_PANEL_TOOL = "preview_case_law_results";
export const previewCaseLawResultsArgs = nullAsAbsent(
  v.strictObject({
    groups: v.pipe(
      v.array(
        v.strictObject({
          label: v.pipe(
            v.string(),
            v.minLength(LIMITS.mcpNonEmptyMin),
            v.maxLength(LIMITS.caseLawFilterValueMaxChars),
            v.description("Short topic in the user’s language."),
          ),
          decision_ids: v.pipe(
            v.array(uuidInputSchema("decisionId")),
            v.nonEmpty(),
            v.maxLength(LIMITS.caseLawDecisionBatchMax),
            v.description(
              "Copy decisionId values from search hits, best first.",
            ),
          ),
        }),
      ),
      v.nonEmpty(),
      v.maxLength(LIMITS.caseLawSearchQueriesMax),
      v.description("One tab per legal issue. Combine alternate phrasings."),
    ),
  }),
);

const CASE_LAW_COVERAGE_TOOL = "case_law_coverage";
const caseLawCoverageArgsSchema = nullAsAbsent(
  v.strictObject({
    country: v.optional(
      v.pipe(
        countryInputSchema(
          "Corpus country; omit for all jurisdictions, including in preparation.",
        ),
        v.minLength(LIMITS.caseLawCoverageCountryMinLength),
      ),
    ),
  }),
);

const SET_PRACTICE_JURISDICTIONS_TOOL = "set_practice_jurisdictions";

const readContentAcrossMattersArgsSchema = nullAsAbsent(
  v.strictObject({
    document_id: uuidInputSchema("Document ID"),
    cursor: cursorInput({
      description: "nextCursor from the previous window",
    }),
  }),
);

const DECISION_READ_INCLUDE = [
  "details",
  "metadata",
  "textFields",
  "source",
  "citations",
  "outline",
] as const;

/** The most decision text one windowed read_case_law_decision call answers with. */
export const READ_DECISION_BATCH_MAX_TEXT_CHARS = 40_000;

/**
 * The most text a `full` read answers with, for one decision or a whole
 * batch: the window a reasoning or citation task reads at once.
 */
export const READ_DECISION_FULL_MAX_TEXT_CHARS = 200_000;

const readCaseLawDecisionArgsSchema = nullAsAbsent(
  v.strictObject({
    decision_ids: v.pipe(
      v.array(uuidInputSchema("Case-law decision ID")),
      v.minLength(LIMITS.mcpNonEmptyMin),
      v.maxLength(LIMITS.caseLawDecisionBatchMax),
      v.description(
        `Decisions, max ${LIMITS.caseLawDecisionBatchMax}/call; each id answered independently, including unknown ids.`,
      ),
    ),
    max_chars: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.mcpPageSizeMin),
        v.maxValue(MCP_CONTENT_MAX_CHARS),
        v.description(
          `Page chars per decision: ${LIMITS.mcpPageSizeMin}–${MCP_CONTENT_MAX_CHARS}. Batch cap ${READ_DECISION_BATCH_MAX_TEXT_CHARS}: equal shares; unused chars finish whole decisions in input order; still-cut decisions keep equal shares. Omitted: share ${MCP_CONTENT_MAX_CHARS} chars by the same rule.`,
        ),
      ),
    ),
    page: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.caseLawDecisionFirstPage),
        v.description(
          "Page N: Nth text window, default 1; applies to every batch decision. Keep max_chars fixed while paging.",
        ),
      ),
    ),
    full: v.optional(
      v.pipe(
        v.boolean(),
        v.description(
          `true: whole text, cap ${READ_DECISION_FULL_MAX_TEXT_CHARS} chars shared per batch; unused shares finish whole decisions in input order. Longer text continues on page 2. No max_chars.`,
        ),
      ),
    ),
    text_version: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(LIMITS.caseLawDecisionTextVersionMaxLength),
        v.description(
          "Prior textVersion; changed text returns the requested current page with versionChanged. Single decision only.",
        ),
      ),
    ),
    preferred_language: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(LIMITS.mcpLanguageCodeMaxChars),
        v.description(
          "A language code such as cs or en. Each decision with a version in this language is read as that version; requestedDecisionId then names the id you passed.",
        ),
      ),
    ),
    query: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(LIMITS.caseLawIdentifierMaxLength),
        v.description(
          "Find all words (any inflection): paragraphs with same-text neighbours, 1-based position, label, headingPath and deep link. otherEdition marks further source text. Cite using the returned link; position is for navigation. No match: matches.warnings suggests a query. Replaces paging; no page/full.",
        ),
      ),
    ),
    matches_cursor: cursorInput({
      maxLength: LIMITS.caseLawDecisionQueryCursorMaxLength,
      description:
        "nextMatchesCursor; reuse with the same single decision id, query, section, preferred_language.",
    }),
    section: v.optional(
      v.pipe(
        v.picklist(DECISION_QUERY_SECTIONS),
        v.description(
          "With query, court_reasoning keeps matches from the first heading opening the court's own assessment, reported in matches.section. Recognised by wording (cs, sk, en); where none is found status is not_found and all matches return.",
        ),
      ),
    ),
    include: v.optional(
      v.pipe(
        v.array(v.picklist(DECISION_READ_INCLUDE)),
        v.description(
          "details (court/date/ECLI/url/source_url), metadata (other fields), textFields (abstract/headnote/legalSentence/summary; courtLegalSentences: not its text), source (publisher), citations (summary), outline (one decision). Omit: all on page 1, none later or with query. []: text/identity only.",
        ),
      ),
    ),
  }),
);

const readContactArgsSchema = nullAsAbsent(
  v.strictObject({
    contact_id: uuidInputSchema("Contact ID"),
  }),
);

const practiceJurisdictionInputSchema = v.strictObject({
  // The picklist stays: alpha-2 is what the row holds, and membership is worth
  // enforcing structurally. The country kind is bound to the same property so a
  // name or an alpha-3 code is read into that alpha-2 before it is checked.
  country_code: v.pipe(
    v.picklist(COUNTRY_CODES),
    v.description("Country of this practice jurisdiction"),
  ),
  is_primary: v.pipe(
    v.boolean(),
    v.description("Whether this is the organization's primary jurisdiction"),
  ),
});

const setPracticeJurisdictionsArgsSchema = nullAsAbsent(
  v.strictObject({
    jurisdictions: v.pipe(
      v.array(practiceJurisdictionInputSchema),
      v.minLength(LIMITS.mcpNonEmptyMin),
      v.maxLength(LIMITS.practiceJurisdictionsPerOrganization),
      v.description(
        "Practice jurisdictions for this organization. country_code is an " +
          "ISO 3166-1 alpha-2 code; exactly one entry should set is_primary " +
          "to true.",
      ),
    ),
  }),
);

// MCP tool inputs are snake_case; the persisted jurisdiction shape is
// camelCase.
type PracticeJurisdictionHandlerInput = RawJurisdictionInput;

const toPracticeJurisdiction = (
  jurisdiction: v.InferOutput<typeof practiceJurisdictionInputSchema>,
): PracticeJurisdictionHandlerInput => ({
  countryCode: jurisdiction.country_code,
  isPrimary: jurisdiction.is_primary,
});

export const STELLA_TOOL_DEFINITIONS = [
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "List matters",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "List the matters you can access (filter with status, page with " +
      "cursor); list first when the user does not name a matter or you need " +
      'matter IDs for follow-up tools. detail "full" ' +
      "adds the matter's overview: counts, recent entities, linked " +
      "contacts, and members.",
    inputSchema: listMattersArgsSchema,
    // Left out, status is active, or every status beside ids.
    inputAbsence: {
      status: AGENT_INPUT_ABSENCE.derived,
    },
    access: "read",
    permissions: openMcpRead(
      "reads only matters admitted by the caller scoped database",
    ),
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: [
        ...deriveTextFieldPaths(LIST_MATTERS_LIST_TEXT_FIELD_SPECS),
        ...deriveTextFieldPaths(LIST_MATTERS_DETAIL_TEXT_FIELD_SPECS),
      ],
    },
    name: "list_matters",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Search across matters",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Search across all accessible matters. Use this when the user explicitly " +
      "asks to search outside a single matter or you do not yet know the right matter.",
    inputSchema: searchAcrossMattersArgsSchema,
    access: "read",
    permissions: openMcpRead(
      "searches only matters admitted by the caller search allowlist",
    ),
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: deriveTextFieldPaths(SEARCH_ACROSS_MATTERS_TEXT_FIELD_SPECS),
    },
    name: "search_across_matters",
    scope: "stella:search",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Search case law",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description: `${SEARCH_CASE_LAW_TEXTS.description} Reader: \`url\`; publisher: \`source_url\`. In Apps, finish with preview_case_law_results once.`,
    inputSchema: searchCaseLawArgs,
    inputNormalization: SEARCH_CASE_LAW_INPUT_NORMALIZATION,
    inputAbsence: SEARCH_CASE_LAW_INPUT_ABSENCE,
    access: "read",
    permissions: openMcpRead("public case-law corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    // Backed by the public case-law corpus (caseLawPublicReadDb), the same
    // surface the public routes gate behind the same feature flag.
    feature: "FEATURE_PUBLIC_LAW",
    name: SEARCH_CASE_LAW_TOOL,
    scope: "stella:search",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Show case-law results",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "In MCP Apps call once per answer after all search_case_law calls. Group decisionIds by legal issue, not search attempt. Use short labels without names or matter details. All merges duplicates.",
    inputSchema: previewCaseLawResultsArgs,
    access: "read",
    permissions: openMcpRead("public case-law corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    feature: "FEATURE_PUBLIC_LAW",
    _meta: {
      ui: { resourceUri: CASE_LAW_RESULTS_RESOURCE_URI, visibility: ["model"] },
    },
    name: CASE_LAW_PANEL_TOOL,
    scope: "stella:search",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read case-law coverage",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Check case-law years, sync, pending text, courts and reconciled knownGaps before flagging gaps. publisherCensus: unknown/none-recorded/known; publisher/stored/text counts (slices may overlap). Unmeasured cannot prove completeness. Unadmitted countries return unavailable.",
    inputSchema: caseLawCoverageArgsSchema,
    inputNormalization: {
      country: countryNormalization({
        spelling: "alpha-3",
        admitted: CASE_LAW_JURISDICTIONS,
        tool: CASE_LAW_COVERAGE_TOOL,
      }),
    },
    inputAbsence: {
      country: AGENT_INPUT_ABSENCE.noFilter,
    },
    access: "read",
    permissions: openMcpRead("public case-law coverage metadata"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    feature: "FEATURE_PUBLIC_LAW",
    name: CASE_LAW_COVERAGE_TOOL,
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read content across matters",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Read a document's content, found anywhere in your accessible matters. " +
      "DOCX files are converted to Markdown with structure preserved " +
      "(headings, tables, lists); other formats return their extracted plain " +
      "text. Use after search_across_matters. Long documents are returned in " +
      "windows; pass the returned nextCursor back as cursor to read more. " +
      "If missingText is set, name those pages before relying on the text.",
    inputSchema: readContentAcrossMattersArgsSchema,
    access: "read",
    permissions: openMcpRead(
      "reads only documents admitted by the caller scoped database",
    ),
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      textFields: deriveTextFieldPaths(
        READ_CONTENT_ACROSS_MATTERS_TEXT_FIELD_SPECS,
      ),
    },
    name: "read_content_across_matters",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read case-law decision",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Read `decision_ids[]` in order. `page`: `max_chars` window. " +
      "page/pageCount, textSource ast/fulltext. textVersion as " +
      "text_version; versionChanged flags changes. " +
      `\`full: true\`: ${READ_DECISION_FULL_MAX_TEXT_CHARS} chars max. ` +
      "`query`: matches/neighbours/deep links, matches.nextMatchesCursor. Page 1: " +
      "reader/publisher URLs, metadata, textFields, top " +
      `citers of ${CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT} edges. ` +
      "Counts are recorded citations. citationBasis says how far they were read, " +
      "never proof of absence. appealReviews not_read: check court records. " +
      "More: read_case_law_citations. One id adds outline. " +
      "`include`: fields; []: text/identity.",
    inputSchema: readCaseLawDecisionArgsSchema,
    inputNormalization: {
      max_chars: {
        kind: AGENT_INPUT_NORMALIZATION_KIND.number,
        range: "clamp",
      },
      page: { kind: AGENT_INPUT_NORMALIZATION_KIND.number, range: "clamp" },
      include: { kind: "string-list" },
      preferred_language: { kind: AGENT_INPUT_NORMALIZATION_KIND.filter },
    },
    // Each depends on the batch, the page or the query it is left out of.
    inputAbsence: {
      max_chars: AGENT_INPUT_ABSENCE.derived,
      page: AGENT_INPUT_ABSENCE.derived,
      include: AGENT_INPUT_ABSENCE.derived,
    },
    access: "read",
    permissions: openMcpRead("public case-law corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    // Backed by the public case-law corpus (caseLawPublicReadDb), the same
    // surface the public routes gate behind the same feature flag.
    feature: "FEATURE_PUBLIC_LAW",
    name: "read_case_law_decision",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read case-law citations",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    // Against a per-tool character ceiling, so each clause earns its place:
    // what the tool answers, what a direction does not imply, the closed
    // polarity vocabulary and the two readings a model would otherwise guess
    // at, the passage's bounds, and the next call spelled out.
    description:
      "Recorded citations. appealReviews not_read: check court records. " +
      "Filter by `doctrine` AND `polarity`. " +
      "'unclassified': unread; 'mixed': mentions disagreed. " +
      "`doctrine`: reviewed 'distinguishes'/'limits'; rejected when unavailable. " +
      "'not_stated' does not mean followed. 'unread': no review. " +
      "Null if doctrineAvailability is unavailable. " +
      "`passage.evidenceQuote`: verbatim when " +
      `available. \`passage.text\` max ${LIMITS.caseLawCitationPassageChars} ` +
      "chars. `passage.truncated` flags cuts. `passage.mention`: " +
      "'sole', 'classified_section' (polarity source mention) or " +
      "'latest_of_several' (may not be). `detail`, `passage_query` narrow " +
      "replies. nextCursor as cursor. " +
      "Reader `url`, publisher `source_url`.",
    inputSchema: readCaseLawCitationsArgsSchema,
    inputAbsence: {
      doctrine: AGENT_INPUT_ABSENCE.noFilter,
      polarity: AGENT_INPUT_ABSENCE.noFilter,
    },
    access: "read",
    permissions: openMcpRead("public case-law corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    // Backed by the public case-law corpus (caseLawPublicReadDb), the same
    // surface the public routes gate behind the same feature flag.
    feature: "FEATURE_PUBLIC_LAW",
    _meta: {
      ui: {
        resourceUri: CITATION_GRAPH_RESOURCE_URI,
        visibility: ["model", "app"],
      },
    },
    name: "read_case_law_citations",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read contact",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Read a contact by ID. Use this after matter overview or entity metadata " +
      "surfaces a contact the user wants to inspect more closely.",
    inputSchema: readContactArgsSchema,
    access: "read",
    permissions: openMcpRead(
      "reads only contacts in matters admitted by the caller scoped database",
    ),
    readClass: "tenant",
    anonymized: {
      exposure: "anonymize",
      // Placeholder org id: derivation only ever reads `.path`, see
      // `buildContactTextFieldSpecs`'s doc comment above.
      textFields: deriveTextFieldPaths(buildContactTextFieldSpecs("")),
    },
    name: "read_contact",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    description:
      "Set the practice jurisdictions for the user's stella organization. " +
      "Call this when the org's practice jurisdictions are empty (e.g., the " +
      "user signed up via an OAuth client and skipped onboarding). Pass an " +
      "array of {country_code, is_primary}; exactly one entry should be " +
      "primary.",
    inputSchema: setPracticeJurisdictionsArgsSchema,
    // Not idempotent: the handler records a fresh audit event and bumps
    // updatedAt on every call even when the jurisdictions are unchanged, so a
    // repeat with identical args has an observable additional effect (a
    // duplicate audit entry) in this compliance context.
    annotations: {
      title: "Set practice jurisdictions",
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
      readOnlyHint: false,
    },
    access: "write",
    accountAccess: "standard",
    permissions: {
      type: "all",
      permissions: { organizationSettings: ["update"] },
    },
    anonymized: { exposure: "excluded", reason: "write" },
    name: SET_PRACTICE_JURISDICTIONS_TOOL,
    inputNormalization: {
      "jurisdictions[].country_code": countryNormalization({
        spelling: "alpha-2",
        tool: SET_PRACTICE_JURISDICTIONS_TOOL,
      }),
    },
    scope: "stella:onboarding",
  }),
] as const satisfies readonly McpToolDefinition[];

const buildOnboardingNextStep = () =>
  `This organization has no practice jurisdictions yet. Call ` +
  `${SET_PRACTICE_JURISDICTIONS_TOOL} with \`jurisdictions: [{ country_code, ` +
  `is_primary }]\` to enable jurisdiction-aware tools, or have the user ` +
  `complete onboarding at ${getAppBaseUrl()}.`;

/**
 * The onboarding step an empty result carries as its `nextStep` while the
 * organization has no practice jurisdictions. It is a field of the tool's own
 * output contract, so the model sees it whichever result representation the
 * host shows. Callers ask only for an empty result.
 */
const onboardingNextStep = async (
  context: AuthorizedMcpRequestContext,
): Promise<{ nextStep?: string }> => {
  const jurisdictions = await loadPracticeJurisdictions(context);
  return jurisdictions.length > 0
    ? {}
    : { nextStep: buildOnboardingNextStep() };
};

// The list_matters cursor is the boundary matter id alone; the query
// resolves its (lastActivityAt, id) in-DB. A malformed id is rejected here
// so it never reaches the SQL comparison.
const decodeMatterPageCursor = (cursor: string): string | null => {
  const parts = decodePaginationCursor(cursor);
  if (!parts || parts.length !== 1) {
    return null;
  }
  const [rawId] = parts;
  return isUuidPaginationCursorPart(rawId) ? rawId : null;
};

const handleListMattersTool: TypedMcpToolHandler<
  v.InferInput<typeof LIST_MATTERS_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(listMattersArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const {
    cursor,
    limit: requestedLimit,
    status: requestedStatus,
  } = parsed.output;
  const selection = resolveListSelection(parsed.output);
  if (!selection.ok) {
    return selection.refusal;
  }
  // Matters named by id are read whatever their status; an id this caller
  // cannot reach is simply not on the page.
  const selectedIds = selection.ids?.flatMap((id) => {
    const workspaceId = ensureWorkspaceAccess({ context, workspaceId: id });
    return workspaceId ? [workspaceId] : [];
  });

  // A full read names its matter, so the status that narrows a listing does
  // not apply to it.
  const status =
    selection.full === undefined
      ? (requestedStatus ?? (selectedIds === undefined ? "active" : "all"))
      : "all";
  const limit = normalizePage(requestedLimit ?? DEFAULT_LIST_LIMIT);

  let boundaryId: string | undefined;
  if (cursor !== undefined) {
    const decoded = decodeMatterPageCursor(cursor);
    if (decoded === null) {
      return invalidCursorResult({ cursor, tool: "list_matters" });
    }
    boundaryId = decoded;
  }

  const listedWorkspaceIds = selectedIds ?? context.accessibleWorkspaceIds;
  const rows =
    listedWorkspaceIds.length === 0 ||
    (boundaryId !== undefined &&
      !ensureWorkspaceAccess({ context, workspaceId: boundaryId }))
      ? []
      : await context.scopedDb((tx) =>
          tx
            .select({
              id: workspaces.id,
              name: workspaces.name,
              reference: workspaces.reference,
              status: workspaces.status,
              lastActivityAt: workspaces.lastActivityAt,
              createdAt: workspaces.createdAt,
            })
            .from(workspaces)
            .where(
              and(
                eq(workspaces.organizationId, context.organizationId),
                inArray(workspaces.id, listedWorkspaceIds),
                status === "all" ? undefined : eq(workspaces.status, status),
                // Compare the full-precision (lastActivityAt, id) tuple in-DB
                // against the boundary row (looked up by id) so the cursor never
                // round-trips lastActivityAt through a millisecond JS Date;
                // matters sharing a now()-generated microsecond timestamp cannot
                // be skipped or duplicated across pages. The boundary lookup is
                // scoped to the same org and status filter as the page (defense in
                // depth beyond RLS) so a cursor carrying a foreign or out-of-filter
                // workspace id cannot shift this page's boundary. The status clause
                // is conditional: comparing against the synthetic "all" value would
                // fail to cast to the status enum.
                boundaryId === undefined
                  ? undefined
                  : sql`(${workspaces.lastActivityAt}, ${workspaces.id}) < (select b.last_activity_at, b.id from workspaces b where b.id = ${boundaryId} and b.organization_id = ${context.organizationId}${status === "all" ? sql`` : sql` and b.status = ${status}`})`,
              ),
            )
            .orderBy(desc(workspaces.lastActivityAt), desc(workspaces.id))
            .limit(limit + 1),
        );

  const page = createCursorPage({
    rows,
    limit,
    cursorForItem: (item) => encodePaginationCursor([item.id]),
  });

  let matters: ListedMatter[] = page.items.map((matter) => ({
    id: matter.id,
    name: matter.name,
    reference: matter.reference,
    status: matter.status,
    lastActivityAt: matter.lastActivityAt.toISOString(),
    createdAt: matter.createdAt.toISOString(),
  }));

  if (selection.full !== undefined) {
    // A full read answers the one matter it names, or says it is not there.
    const found = fullReadPage(matters, selection.full);
    const workspaceId = selectedIds?.at(0);
    if (found === undefined || workspaceId === undefined) {
      return notFoundResult("Matter not found or not accessible");
    }
    const detail = await readMatterDetail({ context, workspaceId });
    if (!detail.ok) {
      return detail.refusal;
    }
    found[0].detail = detail.value;
    matters = found;
  }

  // An empty page has no text to anonymize, only the onboarding next step, if
  // any. On any other page each matter's name anonymizes under its own
  // workspace scope. The matter id is its workspace id.
  if (matters.length === 0) {
    return structuredEgressPlan({
      payload: projectionPayload(LIST_MATTERS_PROJECTION, {
        matters,
        nextCursor: page.nextCursor,
        ...(await onboardingNextStep(context)),
      }),
      textFields: [],
    });
  }

  const payload = projectionPayload(LIST_MATTERS_PROJECTION, {
    matters,
    nextCursor: page.nextCursor,
  });
  // Everything in a matter's `detail` belongs to that matter, so it all
  // anonymizes under its workspace scope. The selectors read the objects
  // placed in the payload (the avatar-URL strip in `readMatterDetail` copies
  // each entity), which keeps the write-back on what the response serializes.
  const textFields = [
    ...runTextFieldSpecs(LIST_MATTERS_LIST_TEXT_FIELD_SPECS, payload),
    ...runTextFieldSpecs(LIST_MATTERS_DETAIL_TEXT_FIELD_SPECS, payload),
  ];

  return structuredEgressPlan({ payload, textFields });
};

type ListedMatter = v.InferInput<
  typeof LIST_MATTERS_PROJECTION
>["matters"][number];

// What a full read adds to its one matter: the overview (counts, recent
// entities), linked contacts and members.
const readMatterDetail = async ({
  context,
  workspaceId,
}: {
  context: AuthorizedMcpRequestContext;
  workspaceId: SafeId<"workspace">;
}): Promise<
  | { ok: true; value: NonNullable<ListedMatter["detail"]> }
  | {
      ok: false;
      refusal: ReturnType<typeof notFoundResult | typeof internalFailureResult>;
    }
> => {
  const [workspace, overview, contacts, members] = await Promise.all([
    (
      context.testDependencies?.readWorkspaceHandler ??
      defaultReadWorkspaceHandler
    )({
      organizationId: context.organizationId,
      scopedDb: context.scopedDb,
      workspaceId,
    }),
    (
      context.testDependencies?.readOverviewHandler ??
      defaultReadOverviewHandler
    )({
      safeDb: context.safeDb,
      workspaceId,
    }),
    (
      context.testDependencies?.readWorkspaceContactsHandler ??
      defaultReadWorkspaceContactsHandler
    )({
      scopedDb: context.scopedDb,
      workspaceId,
    }),
    (
      context.testDependencies?.readWorkspaceMembersHandler ??
      defaultReadWorkspaceMembersHandler
    )({
      scopedDb: context.scopedDb,
      workspaceId,
    }),
  ]);

  if (typeof workspace !== "object" || !("name" in workspace)) {
    return {
      ok: false,
      refusal: notFoundResult("Matter not found or not accessible"),
    };
  }

  if (overview.isErr()) {
    return {
      ok: false,
      refusal: internalFailureResult(
        overview.error,
        "mcp.readMatterOverview.overview_error",
      ),
    };
  }
  if (contacts.isErr()) {
    return {
      ok: false,
      refusal: internalFailureResult(
        contacts.error,
        "mcp.readMatterOverview.contacts_error",
      ),
    };
  }

  const contactCards = contacts.value.contacts.flatMap((workspaceContact) => {
    if (!workspaceContact.contact) {
      return [];
    }
    return [
      {
        // The matter-contact link id, so link_matter_contact can unlink a
        // precise role even when the contact holds several.
        matterContactId: workspaceContact.id,
        contactId: workspaceContact.contact.id,
        displayName: workspaceContact.contact.displayName,
        role: workspaceContact.role,
        type: workspaceContact.contact.type,
      },
    ];
  });
  // The matter's team, the likeliest assignees for save_task, which also takes
  // anyone else who can open the matter by ID or email. Bounded by readWorkspaceMembersHandler's
  // LIMITS.workspaceMembersCount cap.
  const memberCards = members.flatMap((member) =>
    member.user === null
      ? []
      : [{ userId: member.user.id, name: member.user.name }],
  );

  // The web overview's agenda is not part of the matter detail; agents read
  // open tasks through the task tools.
  const { upcomingAgenda: _upcomingAgenda, ...overviewWithoutAgenda } =
    overview.value;
  const overviewWithoutAvatarUrls = {
    ...overviewWithoutAgenda,
    recentEntities: overview.value.recentEntities.map(
      ({
        assignedToImage: _assignedToImage,
        createdByImage: _createdByImage,
        entityId,
        ...entity
      }) => ({ documentId: entityId, ...entity }),
    ),
  };
  return {
    ok: true,
    value: {
      clientName: workspace.client?.displayName ?? null,
      overview: overviewWithoutAvatarUrls,
      contacts: contactCards,
      contactsOverflow: contacts.value.overflow,
      members: memberCards,
    },
  };
};

const handleSearchAcrossMattersTool: TypedMcpToolHandler<
  v.InferInput<typeof SEARCH_ACROSS_MATTERS_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(searchAcrossMattersArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { cursor, query } = parsed.output;
  const limit = normalizePage(parsed.output.limit ?? DEFAULT_SEARCH_LIMIT);

  // Reject an undecodable provider cursor instead of forwarding it: the
  // provider treats a malformed cursor as no cursor and silently returns the
  // first page, which would duplicate hits or loop a paginating client.
  if (cursor !== undefined && decodeCursor(cursor) === null) {
    return invalidCursorResult({ cursor, tool: "search_across_matters" });
  }

  const result = await (
    context.testDependencies?.getSearchReader ?? getSearchReader
  )(context.scopedDb).search({
    query,
    organizationId: context.organizationId,
    workspaceIds: context.accessibleWorkspaceIds,
    limit,
    resultMode: "hits_and_total",
    ...(cursor === undefined ? {} : { cursor }),
  });

  const unreadPages = await context.scopedDb(
    async (tx) =>
      await loadUnreadPages(tx, {
        entityIds: result.hits.map((hit) =>
          brandPersistedEntityId(hit.entityId),
        ),
        organizationId: context.organizationId,
        workspaceIds: context.accessibleWorkspaceIds,
      }),
  );
  const missingTextOf = (entityId: string) => {
    const unread = unreadPages.get(entityId);
    return unread === undefined
      ? null
      : describeMissingText({ unread, withoutResult: [] });
  };
  const hits = result.hits.map((hit) => ({
    documentId: brandPersistedEntityId(hit.entityId),
    matterId: brandPersistedWorkspaceId(hit.workspaceId),
    missingText: missingTextOf(hit.entityId),
    workspaceName: hit.workspaceName,
    name: hit.title,
    kind: hit.kind,
    // The provider builds the headline for the web UI (HTML-escaped, matches
    // wrapped in <mark>); MCP callers get it as plain text.
    headline: toPlainTextSnippet(hit.headline),
  }));

  // Hits span multiple matters; each anonymizes under its own workspace scope.
  // `workspaceName` embeds the matter name (party names), so it is redacted
  // alongside the hit name and headline to stay consistent with list_matters.
  const payload = projectionPayload(SEARCH_ACROSS_MATTERS_PROJECTION, {
    totalCount: result.totalCount,
    nextCursor: result.nextCursor,
    hits,
  });
  const textFields = runTextFieldSpecs(
    SEARCH_ACROSS_MATTERS_TEXT_FIELD_SPECS,
    payload,
  );

  return structuredEgressPlan({ payload, textFields });
};

const toIsoDateString = (value: unknown): string | null => {
  if (typeof value === "string") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return null;
};

type DocxFieldContent = Extract<FieldContent, { type: "file" }>;

type CurrentDocument = {
  currentVersion: {
    createdAt: Date;
    fields: {
      id: SafeId<"field">;
      propertyId: SafeId<"property">;
      content: FieldContent | null;
    }[];
    id: SafeId<"entityVersion">;
  };
  extractedContent: ExtractedContentSourceProvenance | null;
  kind: string;
  name: string;
  workspaceId: AuthorizedMcpRequestContext["accessibleWorkspaceIds"][number];
};

// SAFETY: `content` is a NOT NULL jsonb column, but that only forbids a SQL
// NULL -- a stored JSON `null` literal still reads back as JS `null` here,
// so the predicate must not dereference `.type` before checking for it.
const isDocxFileContent = (
  content: FieldContent | null | undefined,
): content is DocxFieldContent =>
  content?.type === "file" &&
  !content.encrypted &&
  content.mimeType === DOCX_MIME_TYPE;

type LoadCurrentVersionDocxMarkdownProps = {
  context: AuthorizedMcpRequestContext;
  document: CurrentDocument;
  fileField: CurrentDocument["currentVersion"]["fields"][number] | null;
};

/**
 * `not-docx`: the current version's extraction file (see below) is
 * confirmed NOT a DOCX (or the version has no file at all) -- stable across
 * every read of this entity, so the caller can always use plaintext with no
 * cursor-consistency risk.
 *
 * `unavailable`: the file IS a DOCX but Markdown could not be produced for
 * THIS call (S3 read failed, conversion errored, or the attempt timed out).
 * Unlike `not-docx`, this is not a stable fact about the document -- a retry
 * could succeed -- so the caller must not treat it as equivalent to
 * `not-docx` once a cursor is already in flight (see the handler below).
 */
type DocxMarkdownOutcome =
  | { kind: "not-docx" }
  | { kind: "markdown"; text: string }
  | { kind: "unavailable"; retryable: boolean };

/**
 * Convert the entity's CURRENT version file to folio's structure-preserving
 * Markdown, but only when it is a DOCX. The caller loads the entity and its
 * current version atomically before invoking this helper, so the conversion
 * never depends on a stale extracted-content projection existing first.
 *
 * File selection follows the persisted extraction source. Scanning fields for
 * the first DOCX instead would let an auxiliary DOCX field outrank the entity's
 * indexed file, returning markdown for a different document than the plaintext
 * fallback and search results describe.
 *
 * The S3 read and conversion are bounded by `docxMarkdownConversionTimeoutMs`
 * (`withTimeout`) so a stalled fetch or hung conversion cannot hang the
 * request; a timeout is reported as `unavailable`, same as any other
 * conversion failure.
 */
const loadCurrentVersionDocxMarkdown = async ({
  context,
  document,
  fileField,
}: LoadCurrentVersionDocxMarkdownProps): Promise<DocxMarkdownOutcome> => {
  const file = fileField?.content?.type === "file" ? fileField.content : null;
  if (!isDocxFileContent(file)) {
    return { kind: "not-docx" };
  }

  // Access and the current version were resolved above on every request.
  return await readDocxVersionMarkdown({
    fileId: file.id,
    organizationId: context.organizationId,
    versionId: document.currentVersion.id,
    withTimeout: context.testDependencies?.withTimeout,
    workspaceId: document.workspaceId,
  });
};

type ReadCachedExtractedWindowOptions = {
  context: AuthorizedMcpRequestContext;
  document: CurrentDocument;
  entityId: SafeId<"entity">;
  key: string;
};

const readCachedExtractedWindow = async ({
  context,
  document,
  entityId,
  key,
}: ReadCachedExtractedWindowOptions) => {
  const cached = extractedWindowTextCache.get(key);
  if (cached === undefined) {
    return undefined;
  }
  const sourceVersion = document.extractedContent?.sourceEntityVersionId;
  if (sourceVersion !== null && sourceVersion !== undefined) {
    return cached;
  }
  // A newer tombstone invalidates a legacy extraction's cached provenance.
  const latest = await context.scopedDb((tx) =>
    tx.query.entityVersions.findFirst({
      where: {
        entityId: { eq: entityId },
        workspaceId: { eq: document.workspaceId },
      },
      columns: { id: true },
      orderBy: { versionNumber: "desc", id: "desc" },
    }),
  );
  return latest?.id === document.currentVersion.id ? cached : undefined;
};

type ReadContentProjection = v.InferInput<
  typeof READ_CONTENT_ACROSS_MATTERS_PROJECTION
>;

const documentContentWindow = ({
  attachments,
  cursor,
  entityId,
  kind,
  missingText,
  name,
  text,
  workspaceId,
}: Pick<ReadContentProjection, "kind" | "missingText" | "name" | "text"> & {
  /** Attachments as the legal file reader names them. */
  attachments?: readonly {
    entityId: NonNullable<
      ReadContentProjection["attachments"]
    >[number]["documentId"];
    position: number;
  }[];
  cursor: string | undefined;
  entityId: ReadContentProjection["documentId"];
  workspaceId: ReadContentProjection["matterId"];
}) => {
  // Carry the FULL text and window it in the egress pipeline, so an
  // anonymized read redacts the whole document before slicing (slicing raw text
  // first could split an entity name across the window boundary and leak its
  // prefix). Default mode leaves name/text as-is and windows the same way.
  const initialNextCursor = (): string | null => null;
  const payload = {
    ...(attachments === undefined
      ? {}
      : {
          attachments: attachments.map((attachment) => ({
            position: attachment.position,
            documentId: attachment.entityId,
          })),
        }),
    charCount: text.length,
    documentId: entityId,
    kind,
    missingText,
    name,
    text,
    truncated: false,
    nextCursor: initialNextCursor(),
    matterId: workspaceId,
  };
  // The egress window's `apply` below mutates this object in place, so the tie
  // cannot ride on the literal: a `satisfies` clause would contextually pin
  // `truncated` to `false`, which the mutation must be able to overwrite. Tie
  // the literal's own inferred type instead.
  return structuredEgressPlan<ReadContentProjection, typeof payload>({
    payload: projectionPayload(READ_CONTENT_ACROSS_MATTERS_PROJECTION, payload),
    textFields: runTextFieldSpecs(
      READ_CONTENT_ACROSS_MATTERS_TEXT_FIELD_SPECS,
      payload,
    ),
    window: {
      surface: "mcp-content",
      cursor,
      maxChars: MCP_CONTENT_MAX_CHARS,
      read: () => payload.text,
      apply: (textWindow) => {
        payload.text = textWindow.text;
        payload.charCount = textWindow.charCount;
        payload.truncated = textWindow.truncated;
        payload.nextCursor = textWindow.nextCursor;
      },
    },
  });
};

type LegalContentWindowOptions = {
  context: AuthorizedMcpRequestContext;
  currentDocument: Omit<CurrentDocument, "kind"> &
    Pick<ReadContentProjection, "kind">;
  cursor: string | undefined;
  entityId: SafeId<"entity">;
  fileField: CurrentDocument["currentVersion"]["fields"][number] | null;
};

/** A registered legal format is read from its live file; null for any other file. */
const readLegalContentWindow = async ({
  context,
  currentDocument,
  cursor,
  entityId,
  fileField,
}: LegalContentWindowOptions) => {
  const format =
    fileField?.content?.type === "file"
      ? legalFileFormat(fileField.content.mimeType, fileField.content.fileName)
      : undefined;
  if (fileField === null || format === undefined) {
    return null;
  }
  const workspaceId = brandPersistedWorkspaceId(currentDocument.workspaceId);
  const readers =
    context.testDependencies?.legalFileReaders ?? LEGAL_FILE_READERS;
  const preview = await readers[format.kind]({
    purpose: "agent",
    scopedDb: context.scopedDb,
    organizationId: context.organizationId,
    workspaceId,
    fieldId: fileField.id,
    recordAuditEvent: bindWorkspaceRecorder(context, workspaceId),
  });
  if (preview.isErr()) {
    return legalFileReadError(
      preview.error,
      "mcp.readContentAcrossMatters.legal_file",
    );
  }
  return documentContentWindow({
    cursor,
    entityId,
    kind: currentDocument.kind,
    missingText: null,
    name: currentDocument.name,
    workspaceId,
    ...preview.value,
  });
};

type ReadShownContentOptions = {
  context: AuthorizedMcpRequestContext;
  cursor: string | undefined;
  document: Pick<CurrentDocument, "name" | "workspaceId"> &
    Pick<ReadContentProjection, "kind">;
  entityId: SafeId<"entity">;
  shown: ShownVersion;
};

/**
 * The content of the version on screen. It never answers from another version:
 * one that cannot be read is said to be unreadable.
 */
const readShownContent = async ({
  context,
  cursor,
  document,
  entityId,
  shown,
}: ReadShownContentOptions) => {
  const read =
    shown.type === "unavailable"
      ? ({ type: "gone" } as const)
      : await readEarlierVersionText({
          organizationId: context.organizationId,
          scopedDb: context.scopedDb,
          version: shown,
          withTimeout: context.testDependencies?.withTimeout,
        });
  switch (read.type) {
    case "text":
      return documentContentWindow({
        cursor,
        entityId,
        kind: document.kind,
        missingText: read.missingText,
        name: document.name,
        text: read.text,
        workspaceId: brandPersistedWorkspaceId(document.workspaceId),
      });
    case "gone":
      return shownVersionGoneResult();
    case "unreadable":
      return structuredErrorResult({
        code: "conflict",
        message:
          "The version of this document on screen is not the current one, and its text could not be read.",
        hint: read.retryable
          ? "Retry once. If it fails again, tell the user that this version cannot be read. Do not answer from another version."
          : "Tell the user that this version cannot be read. Do not answer from another version.",
        retryable: read.retryable,
      });
    default:
      read satisfies never;
      return panic(`Unhandled version read: ${String(read)}`);
  }
};

const docxMarkdownCursorUnavailableResult = (retryable: boolean) =>
  structuredErrorResult(
    retryable
      ? {
          code: "internal_error",
          message:
            "Could not continue reading this document's Markdown conversion.",
          hint: "Retry the request with the same cursor.",
          retryable: true,
        }
      : {
          code: "conflict",
          message:
            "This document exceeds processing limits and its Markdown conversion cannot be read.",
          hint: "Tell the user that this document is too large to read in full.",
          retryable: false,
        },
  );

const handleReadContentAcrossMattersTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_CONTENT_ACROSS_MATTERS_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(readContentAcrossMattersArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { cursor, document_id: rawEntityId } = parsed.output;

  const entityId = brandPersistedEntityId(rawEntityId);

  if (context.accessibleWorkspaceIds.length === 0) {
    return notFoundResult("Document not found or not accessible");
  }

  // Resolve the live entity/version before consulting any asynchronous
  // projection. This lets a fresh DOCX take the direct Markdown path and
  // provides the source identity used to reject stale cached plaintext.
  const document = await context.scopedDb((tx) =>
    tx.query.entities.findFirst({
      where: {
        id: { eq: entityId },
        workspaceId: { in: context.accessibleWorkspaceIds },
      },
      columns: { kind: true, name: true, workspaceId: true },
      with: {
        extractedContent: {
          columns: {
            unreadPages: true,
            unreadPagesExtractedAt: true,
            unreadPagesReaderVersion: true,
            extractedAt: true,
            ocrRunId: true,
            sourceEntityVersionId: true,
            sourceFieldId: true,
            sourceFileId: true,
            sourceSha256Hex: true,
          },
        },
        currentVersion: {
          columns: { createdAt: true, id: true, versionNumber: true },
          with: {
            fields: {
              columns: { content: true, id: true, propertyId: true },
              orderBy: { id: "asc" },
              limit: LIMITS.propertiesCount,
            },
          },
        },
      },
    }),
  );
  if (!document?.currentVersion) {
    return notFoundResult("Document not found or not accessible");
  }
  const asked = versionForRead({
    entityId,
    shownVersion: context.shownVersion,
  });
  if (asked.type === "shown") {
    return await readShownContent({
      context,
      cursor,
      document,
      entityId,
      shown: asked.version,
    });
  }
  // Every path below answers from this version or refuses.
  context.onCurrentVersionRead?.({
    entityId,
    versionId: document.currentVersion.id,
    versionNumber: document.currentVersion.versionNumber,
  });
  const currentDocument = {
    currentVersion: document.currentVersion,
    extractedContent: document.extractedContent,
    kind: document.kind,
    name: document.name,
    workspaceId: document.workspaceId,
  };

  const fileField = resolveCurrentFileSourceField({
    currentVersionId: currentDocument.currentVersion.id,
    extracted: currentDocument.extractedContent,
    fields: currentDocument.currentVersion.fields,
  });
  const legal = await readLegalContentWindow({
    context,
    currentDocument,
    cursor,
    entityId,
    fileField,
  });
  if (legal !== null) {
    return legal;
  }
  const docxOutcome = await loadCurrentVersionDocxMarkdown({
    context,
    document: currentDocument,
    fileField,
  });

  if (docxOutcome.kind === "unavailable" && cursor !== undefined) {
    return docxMarkdownCursorUnavailableResult(docxOutcome.retryable);
  }

  const extractedCacheKey = JSON.stringify([
    context.organizationId,
    currentDocument.workspaceId,
    entityId,
    currentDocument.currentVersion.id,
    currentDocument.extractedContent,
    "plaintext",
  ]);
  const cachedPlaintext =
    docxOutcome.kind === "not-docx"
      ? await readCachedExtractedWindow({
          context,
          document: currentDocument,
          entityId,
          key: extractedCacheKey,
        })
      : undefined;
  if (cachedPlaintext !== undefined) {
    recordReadWork("cacheHits");
  }

  const currentExtracted =
    docxOutcome.kind === "markdown" || cachedPlaintext !== undefined
      ? null
      : (
          await context.scopedDb(async (tx) => {
            const workspaceIds = (
              await authorizedWorkspaceIds(tx, {
                organizationId: context.organizationId,
                workspaceIds: [currentDocument.workspaceId],
              })
            ).unwrap("The scoped workspace authorization read must succeed");
            return await loadCurrentExtractedContents(tx, {
              entityIds: [entityId],
              organizationId: context.organizationId,
              workspaceIds,
            });
          })
        ).at(0);
  // The text must belong to the version this read started from: a version
  // promoted between the two reads would pair new text with old metadata.
  const versionChanged =
    currentExtracted !== undefined &&
    currentExtracted !== null &&
    currentExtracted.currentVersionId !== currentDocument.currentVersion.id;
  if (
    docxOutcome.kind !== "markdown" &&
    cachedPlaintext === undefined &&
    (!currentExtracted || versionChanged)
  ) {
    return structuredErrorResult({
      code: "conflict",
      message: "Current document content is not ready",
      hint: "Call read_document to inspect contentState and searchIndexState, then follow the returned action or retry when processing completes.",
      retryable: true,
    });
  }

  const plaintext = cachedPlaintext ?? currentExtracted?.text ?? "";
  if (docxOutcome.kind === "not-docx" && cachedPlaintext === undefined) {
    extractedWindowTextCache.set(extractedCacheKey, plaintext);
  }

  // Prefer the live DOCX-to-Markdown conversion (headings, tables, lists
  // preserved) whenever the current version holds a DOCX file; every other
  // format (PDF, images, non-document entities) uses the plain text already
  // extracted at ingestion.
  //
  // `cursor` (the char offset windowed below) is only ever valid against the
  // ONE text representation it was issued against. On a first read
  // (`cursor === undefined`) nothing has been issued yet, so a conversion
  // failure can safely fall back to plaintext. On a paginated read, the
  // caller's cursor already encodes an offset into whatever the first read
  // served; if the live conversion becomes `unavailable` mid-stream, silently
  // switching to plaintext (or vice versa) would slice a different text than
  // the cursor was computed against, producing skipped or duplicated
  // content. Surface a retryable error instead of guessing.
  const text = docxOutcome.kind === "markdown" ? docxOutcome.text : plaintext;

  const extractedRow = currentExtracted ?? currentDocument.extractedContent;
  const missingText =
    docxOutcome.kind === "not-docx" && extractedRow
      ? describeMissingText(
          await context.scopedDb(
            async (tx) =>
              await loadMissingTextPages({
                entityVersionId: currentDocument.currentVersion.id,
                extracted: extractedRow,
                tx,
                workspaceId: currentDocument.workspaceId,
              }),
          ),
        )
      : null;

  return documentContentWindow({
    cursor,
    entityId,
    kind: currentDocument.kind,
    missingText,
    name: currentDocument.name,
    text,
    workspaceId: brandPersistedWorkspaceId(currentDocument.workspaceId),
  });
};

/** The onboarding step belongs to the caller's organization, so it is added per call. */
const withOnboardingNextStep = async (
  response: InternalToolResult<SearchCaseLawData>,
  context: AuthorizedMcpRequestContext,
): Promise<InternalToolResult<SearchCaseLawData>> => {
  // A page empty only because a phrasing timed out, or because its scan has
  // not come to a hit yet, is not an empty search, and its optional read must
  // not replace the cursor with an error.
  if (
    response.status !== "success" ||
    !("results" in response.data) ||
    response.data.results.length > 0 ||
    response.data.nextCursor !== null ||
    stoppedOnTimeBudget(response.data.paginationOutcome)
  ) {
    return response;
  }
  return {
    ...response,
    data: { ...response.data, ...(await onboardingNextStep(context)) },
  };
};

const handleSearchCaseLawTool: TypedMcpToolHandler<SearchCaseLawData> = async ({
  args,
  context,
}) => {
  const parsed = v.safeParse(searchCaseLawArgs, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const searchArgs = parsed.output;
  const observer = actionRequestObserver(
    context.organizationId,
    ACTION_COST_CALL_KIND.corpusRequest,
  );
  const response = await runPublicSearch({
    toolName: SEARCH_CASE_LAW_TOOL,
    context,
    execute: async () =>
      await recordCaseLawSearchCall({
        surface: SEARCH_CALL_SURFACE.mcp,
        profile: searchCaseLawCallProfile(searchArgs),
        country: searchCallCountry(searchArgs.country),
        outcomeOf: searchCaseLawCallOutcome,
        run: async () =>
          await searchCaseLawWork({ args: searchArgs, context, observer }),
      }),
  });
  return await withOnboardingNextStep(response, context);
};

type CaseLawPhrasingRequestsOptions = {
  context: AuthorizedMcpRequestContext;
  country: NonNullable<ReturnType<typeof publicCaseLawCountry>>;
  courtFilter: string | undefined;
  courtListFilter: string[] | undefined;
  perQueryLimit: number;
  provisionBody: Extract<SearchProvisionArgRead, { type: "read" }>["body"];
  queries: readonly string[];
  searchArgs: SearchCaseLawArgs;
  parts: readonly MergedSearchPart[];
};

/** Each phrasing's search body, its cursor, and how its query was read. */
const caseLawPhrasingRequests = ({
  context,
  country,
  courtFilter,
  courtListFilter,
  perQueryLimit,
  provisionBody,
  queries,
  searchArgs,
  parts,
}: CaseLawPhrasingRequestsOptions) => {
  // Exhausted phrasings echo their required words from the request without
  // running the search again.
  const grammar = decisionDocketGrammarForCountry(country);
  const reporters = decisionReporterGrammarForJurisdiction(country);
  return queries.map((query, index) => {
    const part = parts.at(index) ?? panic("A phrasing has no cursor position");
    const body = {
      query,
      ...phrasingResultSet(index, searchArgs.facets),
      sentenceAlignedExcerpt: true,
      headnotePresentation: "expanded" as const,
      limit: perQueryLimit,
      ...(part.type === "continues" ? { cursor: part.cursor } : {}),
      ...(courtFilter === undefined ? {} : { court: courtFilter }),
      ...(courtListFilter === undefined ? {} : { courts: courtListFilter }),
      ...caseLawSearchRequestFilters(searchArgs),
      ...provisionBody,
      country,
    };
    return {
      body,
      query,
      part,
      interpretation: interpretDecisionQuery({
        body,
        configuredVariant: mcpCorpusQueryVariant(context),
        intent: parseDecisionQuery(query, { grammar, reporters }),
      }),
    };
  });
};

type SearchCaseLawWorkOptions = {
  args: SearchCaseLawArgs;
  context: AuthorizedMcpRequestContext;
  observer: ReturnType<typeof actionRequestObserver>;
};

const caseLawSearchHandlerFor = (context: AuthorizedMcpRequestContext) => {
  const search =
    context.testDependencies?.searchDecisionsHandler ??
    defaultSearchDecisionsHandler;
  const { caseLawVisibilityRevision } = context;
  return caseLawVisibilityRevision === undefined
    ? search
    : async <
        Projection extends LegalSearchProjection = LegalSearchDefaultProjection,
      >(
        options: Parameters<typeof search<Projection>>[0],
      ) => await search<Projection>({ ...options, caseLawVisibilityRevision });
};

const searchCaseLawWork = async ({
  args: searchArgs,
  context,
  observer,
}: SearchCaseLawWorkOptions): Promise<
  InternalToolResult<SearchCaseLawData>
> => {
  const {
    country,
    court,
    courts,
    cursor,
    decision_type: decisionType,
    language,
    queries,
  } = searchArgs;
  const limit = normalizePage(searchArgs.limit ?? DEFAULT_SEARCH_LIMIT);
  const unavailable = publicCountryUnavailable(country, SEARCH_ADMISSION);
  if (unavailable !== null) {
    return toolDataResult(unavailable);
  }
  const publicCountry = publicCaseLawCountry(country);
  if (publicCountry === null) {
    return notFoundResult(
      "Case-law country not found",
      `Pass one of the admitted country codes: ${ADMITTED_CASE_LAW_COUNTRIES}.`,
    );
  }
  const callScope = createCaseLawSearchCallScope();
  const provisionRead = await readSearchProvision({
    args: searchArgs,
    callScope,
    context,
    country: publicCountry,
  });
  if (provisionRead.type === "refused") {
    return provisionRead.result;
  }
  if (queries === undefined) {
    return await listSearchCaseLawProvision({
      args: searchArgs,
      context,
      country: publicCountry,
      provision: provisionRead.body.provision,
    });
  }
  const pageError = validateSearchQueryPage(limit, queries.length);
  if (pageError !== undefined) {
    return pageError;
  }
  const resolved = resolveCaseLawSearchCursors({
    cursor,
    queryCount: queries.length,
  });
  if (resolved.type === "invalid") {
    return invalidCursorResult({
      cursor: cursor ?? "",
      tool: SEARCH_CASE_LAW_TOOL,
    });
  }
  if (resolved.type === "count_mismatch") {
    return mismatchedSearchCursorResult(resolved.encoded, queries.length);
  }
  // A court filter is read onto a stored court before any query runs, so
  // every phrasing and every continuation of this call narrows the same way.
  const {
    court: courtFilter,
    courts: courtListFilter,
    warnings: filterWarnings,
  } = await resolveCourtFilter({
    context,
    country: publicCountry,
    court,
    courts,
  });

  // `limit` bounds the MERGED page, so each query is asked for its share of
  // it and every hit a query returns is emitted. Slicing the merge instead
  // would drop decisions no continuation could reach: a sub-cursor sits at
  // its query's page end, so anything cut from that page is gone. One hit per
  // query is the floor, which is the one case a merged page can exceed
  // `limit`.
  const perQueryLimit = Math.max(1, Math.floor(limit / queries.length));

  const search = caseLawSearchHandlerFor(context);
  const requests = caseLawPhrasingRequests({
    context,
    country: publicCountry,
    courtFilter,
    courtListFilter,
    perQueryLimit,
    provisionBody: provisionRead.body,
    queries,
    searchArgs,
    parts: resolved.parts,
  });
  const outcomes = await mapWithConcurrency({
    items: requests.map((request, lane) => ({ ...request, lane })),
    limit: LIMITS.caseLawSearchQueriesMax,
    operation: async ({ body, part, lane }) => {
      const outcome = await runCaseLawPhrasing(
        part,
        lane,
        async () =>
          await search({
            body,
            caseLawDb: caseLawReaderFor(context),
            observer,
            // The call's own signal: a caller that leaves stops waiting on a
            // search it shares with others, which goes on for them.
            signal: getPublicReadSignal(),
            callScope,
          }),
      );
      return outcome;
    },
  });

  const read = readCaseLawQueryPages(outcomes, cursor);
  if (read.type === "rejected") {
    // Re-await only the rejected search to propagate its original failure
    // through the tool boundary, just as an unmerged search would.
    await read.run;
    return panic("A rejected case-law search answered when read again");
  }
  if (read.type === "failed") {
    return read.result;
  }
  // The one place a search that finished nothing inside its budget answers an
  // error: the narrowing timeout, or busy when it spent its time queued.
  if (read.type === "none_finished") {
    return read.result;
  }
  const { pages } = read;

  const mergedOrder = mergedCaseLawHitOrder(
    pages.flatMap((outcome) => (outcome.type === "page" ? [outcome.page] : [])),
  );
  const merged = mergeCaseLawSearchHits(
    pages.map((outcome) => (outcome.type === "page" ? outcome.page.hits : [])),
    mergedOrder,
  );

  // Facets describe the first phrasing, without double-counting overlapping
  // results. Only a single phrasing can provide a total for the result set.
  const first = pages.at(0) ?? panic("Case-law search ran no query");
  const single =
    queries.length === 1 && first.type === "page" ? first.page : undefined;
  // One entry per query, in input order. Required words and warnings belong
  // to each phrasing independently of the first phrasing's facets.
  const searches = requests.map(({ interpretation, query }, index) => {
    const warnings = index === 0 ? filterWarnings : [];
    const outcome = pages.at(index) ?? panic("A phrasing has no outcome");
    if (outcome.type === "timed_out") {
      return timedOutPhrasingNote({
        query,
        queryUsed: interpretation.queryUsed,
        warnings: [...warnings, ...provisionRead.warnings],
      });
    }
    if (outcome.type === "settled") {
      return settledPhrasingNote({
        query,
        queryUsed: interpretation.queryUsed,
        part: outcome.part,
        warnings: [...warnings, ...provisionRead.warnings],
      });
    }
    const values = facetValuesForFilters({
      facets: outcome.page.facets,
      filters: {
        court:
          courtListFilter ??
          (courtFilter === undefined ? undefined : [courtFilter]),
        decisionType,
        language,
      },
    });
    return {
      query,
      queryUsed: outcome.page.queryUsed,
      paginationOutcome: toolSearchOutcome(outcome.page.paginationOutcome),
      ...(outcome.page.termDecisionCounts === null
        ? {}
        : { termDecisionCounts: outcome.page.termDecisionCounts }),
      warnings: [
        ...warnings,
        ...provisionRead.warnings,
        // Recount partial matches after deduplication: another phrasing
        // may have promoted a partial hit to a full match.
        ...outcome.page.warnings
          .filter(({ code }) => !PARTIAL_MATCH_WARNING_CODES.has(code))
          .map((warning) => withFacetValues(warning, values)),
        ...answeredPhrasingWarnings({
          query,
          part: outcome.part,
          page: outcome.page,
          slots: perQueryLimit,
          merged,
          order: mergedOrder,
          queryIndex: index,
          countsStrictSet: single !== undefined,
        }),
      ],
    };
  });

  const payload = boundCaseLawSearchHeadnotes({
    headnotes: "included",
    facets: first.type === "page" ? first.page.facets : null,
    searches: searchNotesForCall(searches, requests),
    ...mergedCaseLawPageEnd({ pages, single, hitCount: merged.length }),
    results: await caseLawSearchResults(merged, searchArgs, context),
    total: caseLawAgentSearchTotal(single?.total ?? SEARCH_TOTAL_NOT_COUNTED),
  });
  return toolDataResult(projectionPayload(SEARCH_CASE_LAW_PROJECTION, payload));
};

type GatedDecisionRead = Awaited<
  ReturnType<typeof readGatedDecisionWithDocument>
>;

type CitationDigestRead = Awaited<
  ReturnType<typeof readGatedDecisionCitationDigest>
>;

type DecisionItemResult = v.InferInput<
  typeof READ_CASE_LAW_DECISION_PROJECTION
>["items"][number];

type DecisionReadInclude = (typeof DECISION_READ_INCLUDE)[number];

/**
 * Whether the ingestion queue can still land this decision's document, as
 * opposed to a document no fetch will ever land; see `decisionDocumentState`.
 */
const isDecisionDocumentPending = (
  read: GatedDecisionRead,
  readsSharedCorpus: boolean,
): boolean =>
  read !== null &&
  isReadCaseLawDecisionSuccess(read) &&
  decisionDocumentState(read, readsSharedCorpus) ===
    DECISION_DOCUMENT_STATE.pending;

const decisionNotFoundItem = (decisionId: string): DecisionItemResult => ({
  decisionId,
  message:
    "No decision the public may read has this id. Find one with search_case_law and pass its decisionId.",
  status: DECISION_READ_STATUS.notFound,
});

const DECISION_BATCH_ENTRY_FAILURE = failureSink({
  event: "case_law.decision.batch_entry_failed",
  expected: [],
});

const decisionReadFailedItem = (decisionId: string): DecisionItemResult => ({
  decisionId,
  message:
    "This decision could not be read on the server; the other entries are unaffected. Read it again on its own later; if it fails again, report it with prepare_feedback and use search_case_law for another decision on the point.",
  status: DECISION_READ_STATUS.readFailed,
});

/** Show typed references for a non-docket primary or a consolidated docket. */
const decisionReferences = ({
  caseNumberType,
  identifiers,
  identifiersOmitted = 0,
  identifiersOmittedByType,
}: Pick<
  ReadCaseLawDecisionSuccess,
  | "caseNumberType"
  | "identifiers"
  | "identifiersOmitted"
  | "identifiersOmittedByType"
>) =>
  caseNumberType === DECISION_IDENTIFIER_TYPES.CASE_NUMBER &&
  identifiersOmitted === 0 &&
  !identifiers
    .slice(1)
    .some(({ type }) => type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER)
    ? {}
    : {
        caseNumberType,
        identifiers: [...identifiers],
        ...(identifiersOmitted === 0 ? {} : { identifiersOmitted }),
        ...(identifiersOmittedByType === undefined
          ? {}
          : { identifiersOmittedByType }),
      };

/** Where the text window of each entry starts. */
type DecisionTextPosition =
  | { type: "page"; page: number }
  /** A `query` call: matching paragraphs replace the window. */
  | {
      type: "query";
      query: string;
      section: DecisionQuerySection | undefined;
      /** Past this 1-based position; 0 unless a cursor continues the query. */
      after: number;
    };

type DecisionItemOptions = {
  decisionId: string;
  /** See `decisionDocumentState`: the deployment's half of the answer. */
  readsSharedCorpus: boolean;
  /** This entry's page size, which is also its text budget. */
  windowChars: number;
  outline: "include" | "omit";
  read: GatedDecisionRead;
  body: ReturnType<typeof decisionBodyText>;
  digest: CitationDigestRead | undefined;
  position: DecisionTextPosition;
  includedFields: ReadonlySet<DecisionReadInclude>;
  /** The text version the caller last saw, when it passed one. */
  seenTextVersion: string | undefined;
};

const PENDING_DOCUMENT_MESSAGE =
  "The text of this decision is not stored yet. Its metadata is here, and decision.source_url opens it at the publisher; read this decision id again later for the text.";

/**
 * The optional fields an entry carries: what `include` names, or by default
 * everything on page 1 and nothing on a later page or a `query` call, whose
 * caller came for a passage and already holds the rest.
 */
const decisionIncludedFields = ({
  include,
  position,
}: {
  include: readonly DecisionReadInclude[] | undefined;
  position: DecisionTextPosition;
}): ReadonlySet<DecisionReadInclude> => {
  if (include !== undefined) {
    return new Set(include);
  }
  return new Set(
    position.type === "page" &&
      position.page === LIMITS.caseLawDecisionFirstPage
      ? DECISION_READ_INCLUDE
      : [],
  );
};

const caseLawDecisionAppUrlOf = (decision: {
  caseNumber: string;
  country: string;
  court: string;
  id: string;
  language: string;
  languageAlternates: Parameters<
    typeof buildCaseLawDecisionAppUrl
  >[0]["languageAlternates"];
  slug: string | null;
}) =>
  buildCaseLawDecisionAppUrl({
    caseNumber: decision.caseNumber,
    country: decision.country,
    court: decision.court,
    decisionId: decision.id,
    language: decision.language,
    languageAlternates: decision.languageAlternates,
    slug: decision.slug,
  });

const handlePreviewCaseLawResults: TypedMcpToolHandler<
  v.InferInput<typeof CASE_LAW_PANEL_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(previewCaseLawResultsArgs, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const topics = new Map<string, Set<string>>();
  for (const [
    index,
    { label: rawLabel, decision_ids },
  ] of parsed.output.groups.entries()) {
    const label = rawLabel.trim();
    if (label.length === 0) {
      return structuredErrorResult({
        code: "validation_error",
        message: "A case-law group needs a topic.",
        issues: [
          {
            path: `groups[${index}].label`,
            message: "Use a short legal topic.",
            reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
          },
        ],
        hint: "Retry preview_case_law_results with a topic for each group.",
      });
    }
    const ids = topics.get(label) ?? new Set<string>();
    for (const id of decision_ids) {
      ids.add(id.toLowerCase());
    }
    topics.set(label, ids);
  }
  const ordered = [...new Set([...topics.values()].flatMap((ids) => [...ids]))];
  const read =
    context.testDependencies?.readPublicDecisionSummaries ??
    readPublicDecisionSummaries;
  const rows = await read({
    caseLawDb:
      context.testDependencies?.caseLawPublicReadDb ?? caseLawPublicReadDb,
    decisionIds: ordered.map((id) => brandPersistedCaseLawDecisionId(id)),
  });
  const available = new Map<string, (typeof rows)[number]>(
    rows.map((row) => [row.id, row]),
  );
  const unavailable = new Set<string>();
  const results = ordered.flatMap((id) => {
    const row = available.get(id);
    if (!row) {
      unavailable.add(id);
      return [];
    }
    const links = legalCitationLinkFields({
      url: caseLawDecisionAppUrlOf(row),
      sourceUrl: row.sourceUrl,
    });
    return [
      {
        decisionId: row.id,
        court: row.court,
        courtAbbreviation: null,
        caseNumber: row.caseNumber,
        ecli: row.ecli,
        decisionDate: toIsoDateString(row.decisionDate),
        url: links.url,
        source_url: links.source_url ?? null,
        headnote:
          row.textWithheldReason === null &&
          row.headnote.type === TEXT_FIELD_TYPE.PRESENT
            ? row.headnote
            : null,
      },
    ];
  });
  return toolDataResult(
    projectionPayload(CASE_LAW_PANEL_PROJECTION, {
      groups: [...topics].map(([label, ids]) => ({
        label,
        decisionIds: [...ids.difference(unavailable)],
      })),
      results,
      unavailableCount: unavailable.size,
    }),
  );
};

type FoundDecision = Extract<
  DecisionItemResult,
  { status: typeof DECISION_READ_STATUS.found }
>["decision"];

type DecisionTextPartOptions = {
  editions: ReturnType<typeof decisionEditions>;
  decisionId: string;
  url: string | null;
  language: string;
  located: readonly LocatedDecisionBlock[] | null;
  /** Notes for the entry's message; a page past the end adds one. */
  messages: string[];
  position: DecisionTextPosition;
  seenTextVersion: string | undefined;
  starts: readonly number[];
  text: string;
  windowChars: number;
};

/** The text an entry answers with: its page, or the paragraphs a query matched. */
const decisionTextPart = ({
  editions,
  decisionId,
  url,
  language,
  located,
  messages,
  position,
  seenTextVersion,
  starts,
  text,
  windowChars,
}: DecisionTextPartOptions): Partial<FoundDecision> => {
  const version = decisionTextVersion(text);
  const textChanged =
    seenTextVersion !== undefined && seenTextVersion !== version;
  const versioning = {
    textVersion: version,
    ...(textChanged ? { versionChanged: true as const } : {}),
  };
  if (position.type === "query") {
    // A cursor's position counts paragraphs of the text it was issued on; a
    // changed text starts again from its first match.
    const found = paragraphsMatching({
      after: textChanged ? 0 : position.after,
      budget: windowChars,
      language,
      paragraphs: decisionParagraphs({ located, text }),
      query: position.query,
      section: position.section,
    });
    return {
      charCount: text.length,
      ...versioning,
      matches: {
        hitCount: found.hitCount,
        numbering:
          located === null ? "none" : decisionParagraphNumbering(located),
        paragraphs: found.paragraphs.map((paragraph) => {
          const { otherEdition } = paragraph;
          return {
            position: paragraph.position,
            label: paragraph.label,
            headingPath: paragraph.headingPath,
            text: paragraph.text,
            ...(paragraph.hit ? { hit: true as const } : {}),
            ...(otherEdition !== undefined && { otherEdition }),
            ...decisionBlockDeepLink({
              url,
              ...paragraph,
              ...(otherEdition !== undefined && { number: undefined }),
            }),
          };
        }),
        ...(found.truncated ? { truncated: true as const } : {}),
        ...(found.nextAfter === null
          ? {}
          : {
              nextMatchesCursor: encodeDecisionQueryCursor({
                after: found.nextAfter,
                decisionId,
                query: position.query,
                section: position.section,
                textVersion: version,
              }),
            }),
        ...(found.section === null ? {} : { section: found.section }),
        ...(found.warning === null
          ? {}
          : {
              warnings: [
                {
                  ...found.warning,
                  audience: MCP_NOTE_AUDIENCE[found.warning.code],
                },
              ],
            }),
      },
    };
  }
  const { page } = position;
  const span = textPageSpan({ page, starts, text });
  if (span && editions && span.start > editions.primaryText.length) {
    messages.push(
      "This page starts in further text of this decision from the source.",
    );
  }
  if (span === null) {
    messages.push(
      `Page ${String(page)} is past the end: this decision's text has ${String(starts.length)} ${starts.length === 1 ? "page" : "pages"} of ${String(windowChars)} characters.`,
    );
  }
  return {
    ...(span === null ? {} : { text: text.slice(span.start, span.end) }),
    page,
    pageCount: starts.length,
    charCount: text.length,
    ...versioning,
  };
};

/** Publisher-authored summaries the publisher published, by field. */
const publishedTextFields = (read: ReadCaseLawDecisionSuccess) =>
  Object.fromEntries(
    DECISION_TEXT_FIELD_KEYS.flatMap((key) => {
      const field = read.textFields[key];
      return field.type === TEXT_FIELD_TYPE.PRESENT
        ? [[key, field.text] as const]
        : [];
    }),
  );

/**
 * The courts' own legal sentences about the decision, named with their
 * source. Each record's source says whether a model may read it.
 */
const courtSentencesForModel = ({
  courtLegalSentences = [],
}: ReadCaseLawDecisionSuccess) =>
  courtLegalSentences.flatMap(
    ({ allowsDerivedAi, source, sentences, keywords }) =>
      allowsDerivedAi
        ? [
            {
              source: source.name,
              ...(source.url === null ? {} : { source_url: source.url }),
              sentences,
              keywords,
            },
          ]
        : [],
  );

const includeDecisionCitations = (
  read: ReadCaseLawDecisionSuccess,
  includedFields: ReadonlySet<DecisionReadInclude>,
) =>
  includedFields.has("citations") &&
  decisionTextHold(read) !== DECISION_TEXT_HOLD.leftCorpus;

/** The optional fields `include` asked for, each only where it says something. */
const decisionStaticFields = ({
  url,
  digest,
  includedFields,
  read,
}: {
  url: string | null;
  digest: CitationDigestRead | undefined;
  includedFields: ReadonlySet<DecisionReadInclude>;
  read: ReadCaseLawDecisionSuccess;
}): Partial<FoundDecision> => {
  const decisionDate = toIsoDateString(read.decisionDate);
  const metadata = compactDecisionMetadata({
    metadata: read.metadata,
    restated: [
      read.caseNumber,
      read.court,
      read.courtAbbreviation,
      read.country,
      read.ecli,
      read.decisionType,
      decisionDate,
      read.language,
      read.source.name,
      read.sourceUrl,
      read.documentUrl,
      read.sourceAttributionUrl,
    ],
  });
  const textFields = publishedTextFields(read);
  // The shared link contract over one publisher page: the decision's own,
  // else the source's public home, which is what the attribution resolves
  // to.
  const links = legalCitationLinkFields({
    url,
    sourceUrl: read.sourceAttributionUrl ?? read.documentUrl,
  });
  // The publisher's name says something only where it is not the court's.
  const sourceName =
    read.source.name.trim().toLowerCase() === read.court.trim().toLowerCase()
      ? null
      : read.source.name;
  const citationFields: Pick<FoundDecision, "citations" | "citationBasis"> = {};
  if (includeDecisionCitations(read, includedFields)) {
    if (publicCountryUnavailable(read.country, SEARCH_ADMISSION) !== null) {
      citationFields.citations = {
        status: "unavailable",
        reason: "country_not_search_admitted",
        country: read.country,
      };
    } else if (digest !== undefined && digest !== null) {
      citationFields.citationBasis = citationBasisOutput(digest);
      citationFields.citations = citationSummaryOutput(digest, (cited) =>
        caseLawDecisionAppUrlOf(cited),
      );
    }
  }
  const courtLegalSentences = includedFields.has("textFields")
    ? courtSentencesForModel(read)
    : [];
  return {
    ...(courtLegalSentences.length === 0 ? {} : { courtLegalSentences }),
    ...(includedFields.has("details")
      ? { appealReviews: read.appealReviews }
      : {}),
    ...(includedFields.has("details")
      ? {
          url: links.url,
          ...(links.source_url === undefined
            ? {}
            : { source_url: links.source_url }),
          court: read.court,
          ...(read.courtAbbreviation === null
            ? {}
            : { courtAbbreviation: read.courtAbbreviation }),
          country: read.country,
          language: read.language,
          ...(decisionDate === null ? {} : { decisionDate }),
          ...(read.decisionType === null
            ? {}
            : { decisionType: read.decisionType }),
          ...(read.ecli === null ? {} : { ecli: read.ecli }),
        }
      : {}),
    ...(read.aiUse.publisherFields &&
    includedFields.has("metadata") &&
    Object.keys(metadata).length > 0
      ? { metadata }
      : {}),
    ...(read.aiUse.publisherFields &&
    includedFields.has("metadata") &&
    read.provisionQuotations !== undefined
      ? { provisionQuotations: read.provisionQuotations }
      : {}),
    ...(read.aiUse.publisherFields &&
    includedFields.has("metadata") &&
    read.publisherMetadataConflicts !== undefined
      ? { publisherMetadataConflicts: read.publisherMetadataConflicts }
      : {}),
    ...(read.aiUse.publisherFields &&
    includedFields.has("textFields") &&
    Object.keys(textFields).length > 0
      ? { textFields }
      : {}),
    ...(includedFields.has("source") && sourceName !== null
      ? { source: sourceName }
      : {}),
    ...citationFields,
  };
};

const DECISION_BODY_ABSENCE_TEXT = {
  absent:
    "This decision has no judgment body in this corpus; its publisher metadata and citations remain available.",
  emptyPayload:
    "The stored payload has no rendered judgment body; publisher top matter, metadata and citations remain available.",
  readFailed:
    "The stored judgment body could not be read right now. Retry this decision later; metadata and citations remain available.",
  pending:
    "The judgment body is pending and this deployment cannot fetch it; metadata and citations remain available.",
  unavailable:
    "The publisher's judgment body is not available from this corpus; metadata and citations remain available.",
  withheld:
    "The source's terms keep the judgment body back; metadata and citations remain available.",
  leftCorpus:
    "This decision is not available from this corpus any more, so its text is not returned.",
} satisfies Record<DecisionBodyUnavailableReason, string>;

/** A text the completion check did not hand out, and what to do next. */
const DECISION_TEXT_HOLD_TEXT = {
  "left-corpus":
    "This decision is not available from this corpus any more, so its text is not returned.",
  changed:
    "The decision's text changed while it was read. Read it again; metadata and citations remain available.",
  "check-failed":
    "The decision's text could not be checked right now. Retry this decision later; metadata and citations remain available.",
} satisfies Record<
  Extract<DecisionTextHold, "left-corpus" | "changed" | "check-failed">,
  string
>;

/** Keep AST text behavior while including the reader's plaintext fallback. */
const decisionBodyText = (read: ReadCaseLawDecisionSuccess) => {
  const resolved = resolvedDecisionBodyOf(read);
  const ast = resolved?.ast ?? parseCachedDecisionAst(read.documentAst);
  if (ast === null || ast.blocks.length === 0) {
    return { blocks: null, text: read.fulltext, editions: null };
  }
  const editions = decisionEditions(ast);
  if (editions) {
    return { blocks: ast.blocks, text: editions.text, editions };
  }
  const projection =
    resolved?.projection ??
    decisionBodyContent({
      ast,
      fulltext: read.fulltext,
      textFields: read.textFields,
    });
  // An AST with no printed text already used the plaintext source, page
  // boundaries and outline behavior. Keep that existing response shape.
  if (projection.content.type === "fulltext") {
    const previousText = toPlainCorpusText({
      blocks: ast.blocks,
      fulltext: null,
    });
    if (previousText === null || previousText.length === 0) {
      return { blocks: null, text: read.fulltext, editions: null };
    }
  }
  const parsedBlocks = ast.blocks;
  const selectedBlocks =
    projection.content.type === "fulltext"
      ? [...ast.blocks, ...projection.fulltextBlocks]
      : parsedBlocks;
  const astText = toPlainCorpusText({ blocks: selectedBlocks, fulltext: null });
  const blocks = astText !== null && astText.length > 0 ? selectedBlocks : null;
  return {
    blocks,
    text: blocks === null ? read.fulltext : astText,
    editions: null,
  };
};

/** What to tell a caller whose id reached the decision it moved to. */
const movedDecisionMessage = ({
  id,
  resolution,
}: ReadCaseLawDecisionSuccess): string | null => {
  switch (resolution.type) {
    case DECISION_READ_RESOLUTION.DIRECT:
      return null;
    case DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT:
      return `This id named written reasons that are now part of decision ${id}, returned here. Cite ${id} from now on.`;
    case DECISION_READ_RESOLUTION.RETIRED_COPY:
      return `This id named another copy of decision ${id}, returned here. Cite ${id} from now on; an anchor read under the old id can name another passage here.`;
    default:
      resolution satisfies never;
      return panic(`Unhandled decision resolution: ${String(resolution)}`);
  }
};

/** Why an entry has no text, when it has none; see the projection. */
const decisionTextAbsence = (
  read: ReadCaseLawDecisionSuccess,
  readsSharedCorpus: boolean,
) => {
  // The licence and the missing document are different answers, and a
  // caller that conflated them would retry one that will never change. A text
  // that is not there is never answered as one its licence keeps back.
  const hold = decisionTextHold(read);
  switch (hold) {
    case DECISION_TEXT_HOLD.leftCorpus:
    case DECISION_TEXT_HOLD.changed:
    case DECISION_TEXT_HOLD.checkFailed:
      return { textUnavailableReason: DECISION_TEXT_HOLD_TEXT[hold] };
    case DECISION_TEXT_HOLD.keptBack:
    case DECISION_TEXT_HOLD.none:
      break;
    default:
      hold satisfies never;
      return panic("Unhandled decision text hold");
  }
  if (
    hold === DECISION_TEXT_HOLD.keptBack ||
    decisionDocumentState(read, readsSharedCorpus) !==
      DECISION_DOCUMENT_STATE.unavailable
  ) {
    return read.aiUse.text
      ? {}
      : {
          textWithheldReason:
            "The source licence does not permit AI use of the full text.",
        };
  }
  const reason = read.bodyUnavailableReason;
  return {
    ...(reason === undefined || reason === null
      ? {}
      : { bodyUnavailableReason: reason }),
    textUnavailableReason:
      reason === undefined || reason === null
        ? "The publisher's document for this decision is not available from this corpus, so the metadata and citations here are all it carries."
        : DECISION_BODY_ABSENCE_TEXT[reason],
  };
};

/**
 * The publisher link is where a pending text can be read, so a pending entry
 * carries it whatever `include` asked for.
 */
const decisionEntryFields = (
  includedFields: ReadonlySet<DecisionReadInclude>,
  pending: boolean,
): ReadonlySet<DecisionReadInclude> =>
  pending ? new Set([...includedFields, "details"]) : includedFields;

const decisionItemResult = ({
  decisionId,
  windowChars,
  outline,
  read,
  body,
  digest,
  readsSharedCorpus,
  position,
  includedFields,
  seenTextVersion,
}: DecisionItemOptions): DecisionItemResult => {
  if (read === null || !isReadCaseLawDecisionSuccess(read)) {
    return decisionNotFoundItem(decisionId);
  }
  // allowsRedistribution gates whether the decision is publicly
  // readable; allowsDerivedAi additionally gates feeding full text to a
  // model, which is exactly this tool's context.
  const aiTextAllowed = read.aiUse.text;
  // A text the licence withholds never arrives here, so such a decision is
  // not one to read again later.
  const pending =
    aiTextAllowed && isDecisionDocumentPending(read, readsSharedCorpus);
  const selected = aiTextAllowed
    ? body
    : { blocks: null, text: null, editions: null };
  const { blocks, editions } = selected;
  const plainText = selected.text;
  const text = plainText === null || plainText.length === 0 ? null : plainText;
  const url = caseLawDecisionAppUrlOf(read);

  const moved = movedDecisionMessage(read);
  const messages: string[] = moved === null ? [] : [moved];

  // Pages exist only for a text the caller may read. The starts are computed
  // once and serve the page and the outline alike.
  const starts = text === null ? null : textPageStarts(text, windowChars);
  const textPart =
    text === null || starts === null
      ? {}
      : decisionTextPart({
          editions,
          decisionId,
          url,
          language: read.language,
          located:
            blocks === null
              ? null
              : (editions?.parts.flatMap(
                  ({ blocks: editionBlocks, sourceRowId, text: editionText }) =>
                    locateDecisionBlocks(editionBlocks, editionText).map(
                      (block) =>
                        sourceRowId === null
                          ? block
                          : { ...block, otherEdition: sourceRowId },
                    ),
                ) ?? locateDecisionBlocks(blocks, text)),
          messages,
          position,
          seenTextVersion,
          starts,
          text,
          windowChars,
        });

  const navigation =
    outline === "include" &&
    text !== null &&
    starts !== null &&
    includedFields.has("outline")
      ? decisionOutline({
          blocks: editions?.primary ?? blocks,
          text: editions?.primaryText ?? text,
        })
      : null;

  const decision: FoundDecision = {
    extractionWarnings: read.extractionWarnings,
    ...(read.bodySource.textSource === "collection"
      ? { bodySource: withPublisherLinkKeys(read.bodySource) }
      : {}),
    decisionId: read.id,
    caseNumber: read.caseNumber,
    ...decisionReferences(read),
    ...decisionStaticFields({
      url,
      digest,
      includedFields: decisionEntryFields(includedFields, pending),
      read,
    }),
    ...textPart,
    ...(text === null
      ? {}
      : {
          textSource:
            blocks === null
              ? DECISION_TEXT_SOURCE.FULLTEXT
              : DECISION_TEXT_SOURCE.AST,
        }),
    ...(navigation !== null && starts !== null
      ? {
          outline: navigation.entries.map((entry) => ({
            title: entry.title,
            page: pageOfOffset(starts, entry.start),
            ...decisionBlockDeepLink({ url, ...entry }),
          })),
          ...(navigation.numberedEntriesTruncated
            ? { outlineNumberedEntriesTruncated: true as const }
            : {}),
        }
      : {}),
    ...decisionTextAbsence(read, readsSharedCorpus),
  };
  if (pending) {
    return {
      decisionId,
      message: [PENDING_DOCUMENT_MESSAGE, ...messages].join(" "),
      status: DECISION_READ_STATUS.pending,
      decision,
    };
  }
  return {
    decisionId,
    ...(messages.length === 0 ? {} : { message: messages.join(" ") }),
    status: DECISION_READ_STATUS.found,
    decision,
  };
};

/**
 * The fixed text budget for a call. An explicit max_chars contributes that
 * much per entry until the batch ceiling; without one the entries share the
 * default content budget. The allocator gives each entry an even first pass,
 * then gives unused shares to entries they complete, without growing this cap.
 */
const decisionTextCap = ({
  count,
  full,
  maxChars,
}: {
  count: number;
  full: boolean;
  maxChars: number | undefined;
}): number => {
  if (full) {
    return READ_DECISION_FULL_MAX_TEXT_CHARS;
  }
  return Math.min(
    maxChars === undefined ? MCP_CONTENT_MAX_CHARS : maxChars * count,
    READ_DECISION_BATCH_MAX_TEXT_CHARS,
  );
};

const readableDecisionBody = (
  read: GatedDecisionRead,
  readsSharedCorpus: boolean,
): ReturnType<typeof decisionBodyText> => {
  if (
    read === null ||
    !isReadCaseLawDecisionSuccess(read) ||
    isDecisionDocumentPending(read, readsSharedCorpus) ||
    !read.aiUse.text
  ) {
    return { blocks: null, text: null, editions: null };
  }
  return decisionBodyText(read);
};

const decisionBodyLookup = <T extends string>(
  ids: readonly T[],
  readOf: (id: T) => GatedDecisionRead,
  readsSharedCorpus: boolean,
) => {
  const bodies = new Map(
    ids.map((id) => [id, readableDecisionBody(readOf(id), readsSharedCorpus)]),
  );
  return (id: T) =>
    bodies.get(id) ?? panic("Missing a projected decision body");
};

type DecisionReadArgumentErrorOptions = {
  path: string;
  message: string;
  hint: string;
  reason: AgentInputRefusalReason;
};

/** A typed refusal of one input combination, naming the field to change. */
const decisionReadArgumentError = ({
  path,
  message,
  hint,
  reason,
}: DecisionReadArgumentErrorOptions) =>
  structuredErrorResult({
    code: "validation_error",
    message,
    issues: [{ path, message, reason }],
    hint,
  });

type DecisionReadArgs = v.InferOutput<typeof readCaseLawDecisionArgsSchema>;

/**
 * A `matches_cursor` read back, or null when the call carries none. The
 * cursor was bound to the id the decision was read as, which is another
 * language's version when `preferred_language` chose one, so it is read
 * against every id this call names the decision by.
 */
const readMatchesCursor = ({
  args: { query, matches_cursor: cursor, section },
  decisionIds,
}: {
  args: DecisionReadArgs;
  decisionIds: readonly string[];
}): DecisionQueryCursorRead | null =>
  query === undefined || cursor === undefined
    ? null
    : decodeDecisionQueryCursor({ cursor, decisionIds, query, section });

/** The input combinations the schema admits and the read refuses, if any. */
const decisionReadArgumentRefusal = ({
  decision_ids: decisionIds,
  full,
  max_chars: maxChars,
  page,
  query,
  matches_cursor: resumeAfter,
  section,
  text_version: seenTextVersion,
}: DecisionReadArgs) => {
  if (full === true && maxChars !== undefined) {
    return decisionReadArgumentError({
      path: "max_chars",
      message: "full reads the whole text, so it takes no max_chars.",
      hint: "Drop max_chars to read the whole decision, or drop full to read a window.",
      reason: AGENT_INPUT_REFUSAL_REASON.conflict,
    });
  }
  // A version names one decision's text, and a batch holds several.
  if (seenTextVersion !== undefined && decisionIds.length > 1) {
    return decisionReadArgumentError({
      path: "text_version",
      message: `A text version names one decision's text; the call carries ${String(decisionIds.length)} decision ids.`,
      hint: "Pass text_version with the one decision id it came from.",
      reason: AGENT_INPUT_REFUSAL_REASON.conflict,
    });
  }
  if (query === undefined) {
    if (resumeAfter !== undefined || section !== undefined) {
      return decisionReadArgumentError({
        path: resumeAfter === undefined ? "section" : "matches_cursor",
        message: "matches_cursor and section apply to a query.",
        hint: "Pass the query they came with, or drop matches_cursor and section to read pages.",
        reason: AGENT_INPUT_REFUSAL_REASON.conflict,
      });
    }
    return null;
  }
  if (resumeAfter !== undefined && decisionIds.length > 1) {
    return decisionReadArgumentError({
      path: "matches_cursor",
      message: `matches_cursor continues one decision; the call carries ${String(decisionIds.length)} decision ids.`,
      hint: "Pass matches_cursor with the one decision id it came from.",
      reason: AGENT_INPUT_REFUSAL_REASON.conflict,
    });
  }
  if (page !== undefined || full === true) {
    return decisionReadArgumentError({
      path: "query",
      message:
        "query returns matching paragraphs instead of a text window, so it takes no page or full.",
      hint: "Drop query to read pages, or drop page and full to find paragraphs.",
      reason: AGENT_INPUT_REFUSAL_REASON.conflict,
    });
  }
  if (corpusTokens(query).length === 0) {
    return decisionReadArgumentError({
      path: "query",
      message: "query holds no word to match.",
      hint: "Pass the words a matching paragraph must contain.",
      reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
    });
  }
  return null;
};

const sectionPhrase = (section: DecisionQuerySection | undefined): string =>
  section === undefined ? "without section" : `with section ${section}`;

/** The answer to a cursor that does not continue this call, with its fix. */
const matchesCursorRefusal = (read: DecisionQueryCursorRead | null) => {
  if (read === null) {
    return null;
  }
  switch (read.type) {
    case "continues":
      return null;
    case "malformed":
      return decisionReadArgumentError({
        path: "matches_cursor",
        message:
          "This matches_cursor does not decode: it was cut short, or this tool did not issue it.",
        hint: "Pass matches.nextMatchesCursor exactly as the previous answer returned it, or drop matches_cursor to read this query's matches from the first.",
        reason: AGENT_INPUT_REFUSAL_REASON.malformedCursor,
      });
    case "foreign":
      return decisionReadArgumentError({
        path: "matches_cursor",
        message:
          "This matches_cursor continues another decision or another query.",
        hint: "Pass it with the decision id and query it came with, or drop matches_cursor to read this query's matches from the first.",
        reason: AGENT_INPUT_REFUSAL_REASON.foreignCursor,
      });
    case "section_conflict":
      return decisionReadArgumentError({
        path: "section",
        message: `This matches_cursor continues the query ${sectionPhrase(read.issuedFor)}.`,
        hint: `Call again ${sectionPhrase(read.issuedFor)}, or drop matches_cursor to start this query over.`,
        reason: AGENT_INPUT_REFUSAL_REASON.conflict,
      });
    default:
      read satisfies never;
      return panic("Unhandled matches_cursor read");
  }
};

/** Where each entry's text starts: a query replaces the page. */
const decisionTextPositionOf = (
  { page, query, section }: DecisionReadArgs,
  cursor: DecisionQueryCursorRead | null,
): DecisionTextPosition => {
  if (query === undefined) {
    return { type: "page", page: page ?? LIMITS.caseLawDecisionFirstPage };
  }
  return cursor?.type === "continues"
    ? { type: "query", query, section: cursor.section, after: cursor.after }
    : { type: "query", query, section, after: 0 };
};

/** Each requested decision's version in the preferred language, where one exists. */
const preferredDecisionVersions = async (
  {
    decision_ids: decisionIds,
    preferred_language: rawPreferredLanguage,
  }: DecisionReadArgs,
  context: AuthorizedMcpRequestContext,
): Promise<ReadonlyMap<string, string>> => {
  const language = normalizePublicDecisionLanguage(rawPreferredLanguage);
  return language === null
    ? new Map()
    : await (
        context.testDependencies?.readPreferredLanguageVersionIds ??
        readPreferredLanguageVersionIds
      )({ caseLawDb: caseLawPublicReadDb, decisionIds, language });
};

/** An entry read as another language's version says which id was asked for. */
const withRequestedDecisionId = (
  requestedDecisionId: string | undefined,
  item: DecisionItemResult,
): DecisionItemResult => {
  if (
    requestedDecisionId === undefined ||
    requestedDecisionId === item.decisionId
  ) {
    return item;
  }
  switch (item.status) {
    case DECISION_READ_STATUS.found:
    case DECISION_READ_STATUS.pending:
      return { ...item, decision: { ...item.decision, requestedDecisionId } };
    case DECISION_READ_STATUS.notFound:
    case DECISION_READ_STATUS.readFailed:
      return item;
    default:
      item satisfies never;
      return panic("Unknown decision read status");
  }
};

const handleReadCaseLawDecisionTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_CASE_LAW_DECISION_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(readCaseLawDecisionArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const {
    decision_ids: requestedIds,
    full = false,
    include,
    max_chars: maxChars,
    text_version: seenTextVersion,
  } = parsed.output;

  const refusal = decisionReadArgumentRefusal(parsed.output);
  if (refusal !== null) {
    return refusal;
  }
  const preferredVersions = await preferredDecisionVersions(
    parsed.output,
    context,
  );
  const decisionIds = requestedIds.map((id) => preferredVersions.get(id) ?? id);
  // A cursor continues the version it was issued against: admitted only
  // against the ids this call resolved, so another language's cursor never
  // skips paragraphs of a text it did not page through.
  const cursor = readMatchesCursor({ args: parsed.output, decisionIds });
  const cursorRefusal = matchesCursorRefusal(cursor);
  if (cursorRefusal !== null) {
    return cursorRefusal;
  }
  const position = decisionTextPositionOf(parsed.output, cursor);
  const includedFields = decisionIncludedFields({ include, position });
  // A cursor carries the version it was issued against, so a text that
  // changed between its pages is marked without the caller passing it.
  const seenVersion =
    cursor?.type === "continues" ? cursor.textVersion : seenTextVersion;

  // The same gate the public route applies, in the same shape: a
  // restricted decision does not exist for any caller, and the read that
  // answers shares the transaction that approved it. The raw citation pages
  // are skipped (a null cursor reads both as finished): the answer summarizes
  // citations from their own read.
  const read =
    context.testDependencies?.readGatedDecisionWithDocument ??
    defaultReadGatedDecisionWithDocument;
  const readDecision = async (decisionId: string): Promise<GatedDecisionRead> =>
    await read({
      caseLawDb: caseLawReaderFor(context),
      locator: { kind: "id", id: brandPersistedCaseLawDecisionId(decisionId) },
      ...(includedFields.has("metadata")
        ? { provisionDemand: "mcp-metadata" as const }
        : {}),
      citationsCursor: null,
      // An agent holding a token is a reader we can attribute, so its
      // interest counts as demand.
      caller: "attributed",
      surface: "identity",
    });

  // The deployment's half of every document-state answer, resolved once for
  // the call rather than per entry.
  const readsSharedCorpus = (
    context.testDependencies?.readsSharedPublicLawCorpus ??
    readsSharedPublicLawCorpus
  )();

  // A read that fails on the server fails its own entry, never the call: each
  // id is answered on its own, so the entry answers `read_failed` and the
  // others still read. The failure is reported for the row's repair.
  const failedIds = new Set<string>();
  const isolated = async <T>(
    decisionId: string,
    step: string,
    attempt: () => Promise<T>,
  ): Promise<{ type: "read"; value: T } | { type: "failed" }> => {
    const outcome = await Result.tryPromise(attempt);
    if (Result.isOk(outcome)) {
      return { type: "read", value: outcome.value };
    }
    if (storedCorpusValidationFailure(outcome.error) === null) {
      observeFailure(outcome.error, {
        sink: DECISION_BATCH_ENTRY_FAILURE,
        ctx: { decisionId, step },
      });
    }
    failedIds.add(decisionId);
    return { type: "failed" };
  };

  // One read per distinct id: a batch naming the same decision twice reads it
  // once and answers both of its positions.
  const uniqueIds = [...new Set(decisionIds)];
  const reads = new Map(
    await mapWithConcurrency({
      items: uniqueIds,
      limit: LIMITS.caseLawCitationPassageConcurrency,
      operation: async (decisionId) => {
        const stored = await isolated(
          decisionId,
          "readCaseLawDecision.storedRead",
          async () => await readDecision(decisionId),
        );
        return [
          decisionId,
          stored.type === "read" ? stored.value : null,
        ] as const;
      },
    }),
  );

  // An error the read itself reports is about the call, not about one entry,
  // so it answers for the call.
  const failure = uniqueIds
    .flatMap((decisionId) => {
      const value = reads.get(decisionId);
      const message =
        value === null || value === undefined
          ? null
          : handlerResultMessage(value);
      return message === null ? [] : [message];
    })
    .at(0);
  if (failure !== undefined) {
    return errorResult(failure);
  }

  const readOf = (decisionId: string): GatedDecisionRead => {
    if (!reads.has(decisionId)) {
      return panic(`No gated read ran for decision ${decisionId}`);
    }
    return reads.get(decisionId) ?? null;
  };

  // Citation data requires search admission even when the decision itself
  // is readable by identity. Closed countries receive a typed disposition.
  const readDigest =
    context.testDependencies?.readGatedDecisionCitationDigest ??
    defaultReadGatedDecisionCitationDigest;
  const digestIds = includedFields.has("citations")
    ? uniqueIds.filter((decisionId) => {
        const value = readOf(decisionId);
        return (
          value !== null &&
          isReadCaseLawDecisionSuccess(value) &&
          includeDecisionCitations(value, includedFields) &&
          publicCountryUnavailable(value.country, SEARCH_ADMISSION) === null
        );
      })
    : [];
  const digests = new Map(
    await mapWithConcurrency({
      items: digestIds,
      limit: LIMITS.caseLawCitationPassageConcurrency,
      operation: async (decisionId) => {
        const digest = await isolated(
          decisionId,
          "readCaseLawDecision.citationDigest",
          async () =>
            await readDigest({
              caseLawDb: caseLawReaderFor(context),
              decisionId: brandPersistedCaseLawDecisionId(decisionId),
              surface: "search",
            }),
        );
        return [
          decisionId,
          digest.type === "read" ? digest.value : undefined,
        ] as const;
      },
    }),
  );

  const textCap = decisionTextCap({
    count: decisionIds.length,
    full,
    maxChars,
  });
  // One text/projection per returned read, reused for budgets and rendering.
  const bodyOf = decisionBodyLookup(uniqueIds, readOf, readsSharedCorpus);
  const windowChars = decisionTextAllowances(
    decisionIds.map((decisionId) => bodyOf(decisionId).text?.length ?? 0),
    textCap,
  );

  return toolDataResult(
    projectionPayload(READ_CASE_LAW_DECISION_PROJECTION, {
      items: decisionIds.map((decisionId, index) =>
        withRequestedDecisionId(
          requestedIds[index],
          failedIds.has(decisionId)
            ? decisionReadFailedItem(decisionId)
            : decisionItemResult({
                decisionId,
                windowChars: Math.max(1, windowChars[index] ?? 0),
                outline: decisionIds.length === 1 ? "include" : "omit",
                read: readOf(decisionId),
                body: bodyOf(decisionId),
                digest: digests.get(decisionId),
                readsSharedCorpus,
                position,
                includedFields,
                seenTextVersion: seenVersion,
              }),
        ),
      ),
    }),
  );
};

const handleReadCaseLawCitationsTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_CASE_LAW_CITATIONS_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(readCaseLawCitationsArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const {
    cursor,
    decision_id: decisionId,
    detail,
    direction,
    doctrine,
    passage_query: passageQuery,
    polarity,
  } = parsed.output;
  const limit = normalizePage(parsed.output.limit);
  const passageFilter =
    passageQuery === undefined
      ? undefined
      : paragraphWordsMatcher(passageQuery);
  if (passageFilter === null) {
    return structuredErrorResult({
      code: "validation_error",
      message: "passage_query holds no word to look for",
      issues: [
        {
          path: "passage_query",
          message: "Pass at least one word, or omit passage_query.",
          reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
        },
      ],
      hint: "Call read_case_law_citations again with words in passage_query, or without it.",
    });
  }

  // The same publication gate the decision read applies, and for the same
  // reason: a decision's citation texts are as much its content as its
  // full text.
  const read = await (
    context.testDependencies?.readGatedDecisionCitations ??
    defaultReadGatedDecisionCitations
  )({
    caseLawDb: caseLawPublicReadDb,
    cursor,
    decisionId: brandPersistedCaseLawDecisionId(decisionId),
    direction,
    ...(doctrine === undefined ? {} : { doctrine }),
    ...(polarity === undefined ? {} : { polarity }),
    ...(detail === CITATION_READ_DETAIL.COMPACT
      ? { passageChars: LIMITS.caseLawCitationCompactPassageChars }
      : {}),
    ...(passageFilter === undefined ? {} : { passageFilter }),
    limit,
    surface: "search",
  });
  if (read === null) {
    return notFoundResult(
      "Decision not found",
      "Find a decision with search_case_law and pass its decisionId as decision_id.",
    );
  }
  if (read.type === "invalid_cursor") {
    return invalidCursorResult({
      cursor: cursor ?? "",
      tool: "read_case_law_citations",
    });
  }
  if (read.type === "doctrine_unavailable") {
    return structuredErrorResult({
      code: "validation_error",
      message: "Doctrine filtering is unavailable",
      issues: [
        {
          path: "doctrine",
          message: "Doctrine is unavailable on this case-law surface.",
          reason: AGENT_INPUT_REFUSAL_REASON.notAdmitted,
        },
      ],
      hint: "Call read_case_law_citations again without doctrine; the response's doctrineAvailability will report whether doctrine can be read.",
    });
  }

  return toolDataResult(
    projectionPayload(READ_CASE_LAW_CITATIONS_PROJECTION, {
      appealReviews: requireDecisionReviews(
        await (
          context.testDependencies?.readDecisionReviews ?? readDecisionReviews
        )({
          decisionIds: [read.decisionId],
          caseLawDb: caseLawPublicReadDb,
        }),
        read.decisionId,
      ),
      tracking: read.page.tracking,
      linkedOnlyByEcli: [...read.page.linkedOnlyByEcli],
      doctrineAvailability: read.page.doctrineAvailability,
      ...(doctrine === undefined ? {} : { doctrine }),
      ...(polarity === undefined ? {} : { polarity }),
      ...(passageQuery === undefined
        ? {}
        : {
            passageQuery,
            scannedCitations: read.page.scannedCitations,
          }),
      decisionId: read.decisionId,
      direction,
      nextCursor: read.page.nextCursor,
      citations: read.page.items.map((item) => ({
        citationId: item.id,
        citationText: item.citationText,
        textWithheldReason: item.textWithheldReason,
        textIncompleteReason: item.textIncompleteReason,
        evidenceIncompleteReason: item.evidenceIncompleteReason,
        polarityEvidence: item.polarityEvidence,
        citedPart: item.citedPart,
        polarity: item.treatment,
        doctrine: item.doctrine,
        decision:
          item.decision === null
            ? null
            : {
                ...legalCitationLinkFields({
                  url: buildCaseLawDecisionAppUrl({
                    caseNumber: item.decision.caseNumber,
                    country: item.decision.country,
                    court: item.decision.court,
                    decisionId: item.decision.id,
                    language: item.decision.language,
                    languageAlternates: item.decision.languageAlternates,
                    slug: item.decision.slug,
                  }),
                  sourceUrl: null,
                }),
                caseNumber: item.decision.caseNumber,
                ...(item.decision.caseNumberType ===
                DECISION_IDENTIFIER_TYPES.CASE_NUMBER
                  ? {}
                  : { caseNumberType: item.decision.caseNumberType }),
                citationAuthority: item.decision.citationAuthority,
                court: item.decision.court,
                decisionDate: item.decision.decisionDate,
                decisionId: item.decision.id,
                decisionType: item.decision.decisionType,
                resourceName: serializeAuthorizedCorpusMcpResourceName(
                  resourceRef({
                    type: RESOURCE_TYPE.CASE_LAW_DECISION,
                    id: brandPersistedCaseLawDecisionId(item.decision.id),
                  }),
                ),
              },
        extractionWarnings: item.extractionWarnings,
        passage: item.passage,
      })),
    }),
  );
};

const handleReadContactTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_CONTACT_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(readContactArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const contactId = brandPersistedContactId(parsed.output.contact_id);

  const contact = await context.scopedDb((tx) =>
    tx.query.contacts.findFirst({
      where: {
        id: { eq: contactId },
        organizationId: { eq: context.organizationId },
      },
      columns: READ_CONTACT_COLUMNS,
    }),
  );

  if (!contact) {
    return notFoundResult("Contact not found");
  }

  // Contacts are organization-scoped (no owning workspace), so the org id is
  // the anonymization scope. The placeholder card is intentional and consistent
  // with how chat anonymizes contact fields.
  const payload = projectionPayload(READ_CONTACT_PROJECTION, {
    contactId: contact.id,
    updatedAt: contact.updatedAt.toISOString(),
    type: contact.type,
    displayName: contact.displayName,
    firstName: contact.firstName,
    lastName: contact.lastName,
    organizationName: contact.organizationName,
    // The rows are request-scoped and owned by this handler, so the address /
    // number fields are anonymized in place below.
    emails: arrayOrEmpty(contact.emails),
    phones: arrayOrEmpty(contact.phones),
    dateOfBirth: dateOfBirthFromColumns(contact),
    nationalityCodes: contact.nationalityCodes,
    external: externalRefFromColumns(contact),
  });

  const textFields = runTextFieldSpecs(
    buildContactTextFieldSpecs(context.organizationId),
    payload,
  );

  return structuredEgressPlan({
    payload,
    textFields,
    redactInAnonymized: () => {
      payload.dateOfBirth = null;
      payload.nationalityCodes = [];
      // A source-system id can embed names or file numbers.
      payload.external = null;
    },
  });
};

const handleSetPracticeJurisdictionsTool: TypedMcpToolHandler<
  v.InferInput<typeof SET_PRACTICE_JURISDICTIONS_PROJECTION>
> = async ({ args, context }) => {
  const hasPermission = hasEffectiveAuthority(context, {
    organizationSettings: ["update"],
  });
  if (!hasPermission) {
    return errorResult("Forbidden");
  }

  const parsed = v.safeParse(setPracticeJurisdictionsArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }

  const saved = await context.scopedDb(
    async (tx) =>
      await savePracticeJurisdictions({
        organizationId: context.organizationId,
        requested: parsed.output.jurisdictions.map(toPracticeJurisdiction),
        recordAuditEvent: context.recordAuditEvent,
        tx,
      }),
  );
  if (Result.isError(saved)) {
    return errorResult("Only one jurisdiction can be primary");
  }

  return toolDataResult(
    projectionPayload(SET_PRACTICE_JURISDICTIONS_PROJECTION, {
      practiceJurisdictions: saved.value,
    }),
  );
};

type CaseLawCoverageToolCountry = Exclude<
  Awaited<ReturnType<typeof defaultReadCaseLawCoverageHandler>>,
  { message: string }
>["countries"][number];
type CaseLawCoverageToolSource = CaseLawCoverageToolCountry["sources"][number];

// Keep the pair opaque here so a searchable count cannot replace its numerator.
type CoverageHeadline<Stored> = Pick<
  CaseLawCoverageToolCountry,
  | "country"
  | "health"
  | "latestSourceSyncAt"
  | "sourcesBehind"
  | "censusVerdict"
> & { stored: Stored };

const caseLawCoverageHeadline = <Stored>(
  entry: CoverageHeadline<Stored>,
): CoverageHeadline<Stored> => ({
  country: entry.country,
  health: entry.health,
  latestSourceSyncAt: entry.latestSourceSyncAt,
  sourcesBehind: entry.sourcesBehind,
  censusVerdict: entry.censusVerdict,
  stored: entry.stored,
});

/** A source's verdict with its reasons as a plain list, as the tool states them. */
const caseLawCoverageToolCompleteness = (
  completeness: CaseLawCoverageToolSource["completeness"],
) => {
  switch (completeness.state) {
    case "unverified":
      return { ...completeness, reasons: [...completeness.reasons] };
    case "not-measured-yet":
    case "not-counted-yet":
      return { state: completeness.state, reasons: [...completeness.reasons] };
    case "complete":
    case "incomplete":
      return completeness;
    default:
      completeness satisfies never;
      return panic("Unhandled case-law source completeness state");
  }
};

/**
 * One source as the agent tool states it: every typed state with its English
 * sentence beside it, the verdict first and then one sentence per reason.
 */
const caseLawCoverageToolSource = (source: CaseLawCoverageToolSource) => {
  const statementSentence =
    "publisherStatement" in source.completeness
      ? caseLawPublisherStatementSentence(
          source.completeness.publisherStatement,
        )
      : null;
  return {
    adapterKey: source.adapterKey,
    name: source.name,
    edition: source.edition,
    lastSyncAt: source.lastSyncAt,
    health: source.health,
    storedAsOf: source.storedAsOf ?? null,
    healthSentence: caseLawSourceHealthSentence(source),
    completeness: caseLawCoverageToolCompleteness(source.completeness),
    completenessSentences: [
      caseLawSourceCompletenessSentence(source.completeness),
      ...("reasons" in source.completeness
        ? source.completeness.reasons.map(caseLawCompletenessReasonSentence)
        : []),
      ...(statementSentence === null ? [] : [statementSentence]),
    ],
    decisionYearFrom: source.decisionYearFrom,
    decisionYearTo: source.decisionYearTo,
    pendingTextCount: source.pendingTextCount,
    publisherCensus: source.publisherCensus,
    knownGaps:
      source.knownGaps.type === "reconciled"
        ? { ...source.knownGaps, years: [...source.knownGaps.years] }
        : source.knownGaps,
  };
};

const handleCaseLawCoverageTool: TypedMcpToolHandler<
  v.InferInput<typeof CASE_LAW_COVERAGE_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(caseLawCoverageArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { country } = parsed.output;
  const readCoverage =
    context.testDependencies?.readCaseLawCoverageHandler ??
    defaultReadCaseLawCoverageHandler;
  const coverage = await readCoverage(caseLawPublicReadDb);
  if ("message" in coverage) {
    return structuredErrorResult({
      code: "upstream_unavailable",
      message: coverage.message,
      hint: "Retry case_law_coverage later.",
      retryable: true,
    });
  }
  const countries =
    country === undefined
      ? coverage.countries
      : coverage.countries.filter((entry) => entry.country === country);
  if (country !== undefined && countries.length === 0) {
    const coverageHint = `Pass one of the coverage country codes: ${coverage.countries.map((entry) => entry.country).join(", ")}, or omit country for all jurisdictions.`;
    // The input advertises every public country, including those not yet
    // open. One the corpus holds nothing for answers with its admission state,
    // as search_case_law does, rather than as a miss the model cannot explain.
    const unavailable = publicCountryUnavailable(country, SEARCH_ADMISSION);
    if (unavailable !== null) {
      return toolDataResult({ ...unavailable, hint: coverageHint });
    }
    return notFoundResult("Case-law country not found", coverageHint);
  }
  return toolDataResult({
    asOf: coverage.generatedAt,
    totals: { stored: coverage.totals.stored },
    freshness: coverage.freshness,
    ingestionRun: coverage.ingestionRun,
    ingestionRunSentence: caseLawIngestionRunSentence(coverage.ingestionRun),
    countries: countries.map((entry) => {
      const headline = caseLawCoverageHeadline(entry);
      switch (entry.availability) {
        case "in-preparation":
          return {
            ...headline,
            availability: entry.availability,
            decisions: entry.stored.decisions,
            decisionYearFrom: null,
            decisionYearTo: null,
            sources: entry.sources.map(caseLawCoverageToolSource),
            courts: null,
          };
        case "searchable":
          return {
            ...headline,
            availability: entry.availability,
            decisions: entry.searchable,
            decisionYearFrom: entry.decisionYearFrom,
            decisionYearTo: entry.decisionYearTo,
            sources: entry.sources.map(caseLawCoverageToolSource),
            courts:
              entry.courts === null
                ? null
                : entry.courts.map((row) => {
                    switch (row.type) {
                      case "court":
                        return {
                          type: row.type,
                          court: row.court,
                          decisions: row.decisions,
                        };
                      case "tier":
                        return {
                          type: row.type,
                          tier: row.tier,
                          courts: row.courts,
                          decisions: row.decisions,
                        };
                      case "other-courts":
                        return {
                          type: row.type,
                          courts: row.courts,
                          decisions: row.decisions,
                        };
                      default: {
                        row satisfies never;
                        return panic("Unknown case-law coverage court row");
                      }
                    }
                  }),
          };
        default: {
          entry satisfies never;
          return panic("Unknown case-law coverage availability");
        }
      }
    }),
  } satisfies v.InferInput<typeof CASE_LAW_COVERAGE_PROJECTION>);
};

export const STELLA_TOOL_HANDLERS = {
  case_law_coverage: handleCaseLawCoverageTool,
  list_matters: handleListMattersTool,
  read_case_law_citations: handleReadCaseLawCitationsTool,
  read_case_law_decision: handleReadCaseLawDecisionTool,
  read_contact: handleReadContactTool,
  read_content_across_matters: handleReadContentAcrossMattersTool,
  search_case_law: handleSearchCaseLawTool,
  preview_case_law_results: handlePreviewCaseLawResults,
  search_across_matters: handleSearchAcrossMattersTool,
  set_practice_jurisdictions: handleSetPracticeJurisdictionsTool,
} satisfies Record<
  (typeof STELLA_TOOL_DEFINITIONS)[number]["name"],
  McpToolHandler
>;

export const STELLA_TOOL_SET = defineMcpToolSet(
  STELLA_TOOL_DEFINITIONS,
  STELLA_TOOL_HANDLERS,
  {
    case_law_coverage: defineChatProjectionMcpToolOutput(
      CASE_LAW_COVERAGE_PROJECTION,
    ),
    list_matters: defineChatProjectionMcpToolOutput(LIST_MATTERS_PROJECTION),
    read_case_law_citations: defineChatProjectionMcpToolOutput(
      READ_CASE_LAW_CITATIONS_PROJECTION,
    ),
    read_case_law_decision: defineChatProjectionMcpToolOutput(
      READ_CASE_LAW_DECISION_PROJECTION,
    ),
    read_contact: defineChatProjectionMcpToolOutput(READ_CONTACT_PROJECTION),
    read_content_across_matters: defineChatProjectionMcpToolOutput(
      READ_CONTENT_ACROSS_MATTERS_PROJECTION,
    ),
    search_across_matters: defineChatProjectionMcpToolOutput(
      SEARCH_ACROSS_MATTERS_PROJECTION,
    ),
    preview_case_law_results: defineChatProjectionMcpToolOutput(
      CASE_LAW_PANEL_PROJECTION,
    ),
    search_case_law: defineChatProjectionMcpToolOutput(
      SEARCH_CASE_LAW_PROJECTION,
    ),
    set_practice_jurisdictions: defineChatProjectionMcpToolOutput(
      SET_PRACTICE_JURISDICTIONS_PROJECTION,
    ),
  },
);
