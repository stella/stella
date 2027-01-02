import { panic } from "better-result";
import * as v from "valibot";

import type { AgentInputRefusalReason } from "@stll/agent-input";
import {
  AGENT_INPUT_ABSENCE,
  AGENT_INPUT_NORMALIZATION_KIND,
  AGENT_INPUT_REFUSAL_REASON,
  wordSchemaRefusal,
} from "@stll/agent-input";
import { RESOURCE_TYPE, resourceRef } from "@stll/api-contract";
import {
  boundedApiDateSchema,
  legislationDocumentTypeSchema,
  legislationLanguageCodeSchema,
  legislationStatusFilterSchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
} from "@stll/api-contract/domain-schemas";
import {
  EXCLUSIVE_END_NOTE,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
  legislationWindowEnd,
  statedUntilFields,
} from "@stll/api-contract/legislation-expression";
import type { LegislationInconsistentVersion } from "@stll/api-contract/legislation-expression";
import {
  PUBLIC_LEGISLATION_COUNTRIES,
  publicLegislationCountry,
} from "@stll/api-contract/legislation-publication";
import {
  mcpAliasConflictMessage,
  mcpItemAliasConflict,
} from "@stll/api-contract/mcp-deprecated-aliases";
import { publicCountryUnavailable } from "@stll/api-contract/public-country-capability";
import { legalToday } from "@stll/api-contract/public-country-legal-day";
import { statuteActNumber } from "@stll/api-contract/statute-act-number";
import { statuteAnchorSchemeFor } from "@stll/api-contract/statute-anchor-schemes";
import {
  lastCoveredDay,
  wordingDayOf,
} from "@stll/api-contract/statute-version";
import { statuteIdentifierCountry } from "@stll/api-contract/statute-work-identifier";
import { mapWithConcurrency } from "@stll/concurrency";
import type { AppliedAnchor, Block } from "@stll/legal-ast/document-ast";
import {
  hasReadableAst,
  resolveDocumentHeadingAnchor,
} from "@stll/legal-ast/document-ast";
import {
  provisionAbsence,
  provisionHeadingChain,
} from "@stll/legal-ast/provision-preview";
import type { ProvisionAbsence } from "@stll/legal-ast/provision-preview";
import {
  annexDesignator,
  requestedAnnexDesignator,
} from "@stll/legal-ast/statute-anchor-scheme";
import type {
  StatuteAnchorScheme,
  StatuteBlocks,
} from "@stll/legal-ast/statute-anchor-scheme";
import { placeGaps } from "@stll/legal-ast/text-gap";
import type { GapElsewhere } from "@stll/legal-ast/text-gap";
import { anchorProvisionCitation } from "@stll/legal-atlas/provision-citation-resolve";
import { corpusTokens } from "@stll/legal-morphology/corpus-tokens";
import { STATUTE_TIMELINE_RESOURCE_URI } from "@stll/mcp-apps/resource-uri";

import {
  type StatuteExpressionResolution,
  statuteRefusal,
} from "@/api/handlers/legislation/by-eli";
import type { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import {
  otherGapList,
  readProvision,
  readProvisionBlocks,
} from "@/api/handlers/legislation/provision-text";
import type {
  ProvisionRead,
  ProvisionReading,
} from "@/api/handlers/legislation/provision-text";
import type { LegislationProvisionVersion } from "@/api/handlers/legislation/provision-versions";
import type { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import {
  READ_PROVISION_HISTORY_PROJECTION,
  READ_STATUTE_PROVISIONS_PROJECTION,
} from "@/api/lib/chat/legislation-result-projections";
import {
  READ_STATUTE_PROJECTION,
  SEARCH_LEGISLATION_PROJECTION,
} from "@/api/lib/chat/projections";
import { CORPUS_SEARCH_CURSOR_WITH_PHASE_MAX_LENGTH } from "@/api/lib/legal-search/corpus-search-cursor";
import { derivedTextAnswer } from "@/api/lib/legal-search/derived-text-answer";
import {
  PROVISION_NOT_SETTLED,
  provisionAbsenceAnswer,
  requestBasis,
  structureMiss,
  undeterminedWordingMessage,
  undeterminedWordingMiss,
  wordingCheck,
} from "@/api/lib/legal-search/legal-answer-basis";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import { PROVISION_STATUS } from "@/api/lib/legal-search/legislation-provision-vocabulary";
import {
  readVersionBlocks,
  type VersionStructure,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { answeredPageOutcome } from "@/api/lib/legal-search/merged-search-part";
import { statuteTermFields } from "@/api/lib/legal-search/statute-defined-terms";
import {
  powerInSnippet,
  powerInWindow,
  powerOnLine,
  powerSpans,
} from "@/api/lib/legal-search/statute-figure-note";
import {
  servedBlockText,
  servedText,
  servedWindowSize,
  statuteTextGapFields,
  windowWithGaps,
} from "@/api/lib/legal-search/statute-text-gaps";
import { legislationPublicReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { projectionPayload } from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedLegislationDocumentId } from "@/api/lib/safe-id-boundaries";
import { toolSearchOutcome } from "@/api/lib/search/pagination-outcome-projection";
import { isRecord } from "@/api/lib/type-guards";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import {
  isBoundTextCursor,
  windowBoundText,
} from "@/api/mcp/bound-text-window";
import type { McpRequestContext } from "@/api/mcp/context";
import {
  countryInputSchema,
  countryNormalization,
  cursorInput,
  ELI_NORMALIZATION,
  FILTER_NORMALIZATION,
  nullAsAbsent,
  uuidInputSchema,
} from "@/api/mcp/input-schemas";
import {
  anchorInputSchema,
  eliInputSchema,
  languageInputSchema,
  READ_PROVISION_HISTORY_INPUT_NORMALIZATION,
  readProvisionHistoryArgsSchema,
} from "@/api/mcp/legislation-input";
import type { StatuteDocument } from "@/api/mcp/public-law-handlers";
import {
  defaultListStatuteVersionsHandler,
  defaultReadLegislationProvisionVersions,
  defaultReadProvisionHistoryHandler,
  defaultReadPublicLegislationHandler,
  defaultResolveStatuteExpression,
  defaultResolveStatuteWorkVersion,
  defaultSearchLegislationHandler,
  isLegislationSearchSuccess,
  isStatuteDocument,
} from "@/api/mcp/public-law-handlers";
import { runPublicSearch } from "@/api/mcp/public-read-request";
import { serializeAuthorizedCorpusMcpResourceName } from "@/api/mcp/resource-serialization";
import { buildStatuteOutline } from "@/api/mcp/statute-outline";
import {
  decodeStatuteQueryCursor,
  encodeStatuteQueryCursor,
  searchStatuteProvisions,
} from "@/api/mcp/statute-provision-search";
import type {
  InternalToolErrorResult,
  InternalToolResult,
  McpToolDefinition,
  McpToolHandler,
  TypedMcpToolHandler,
} from "@/api/mcp/tool-types";
import { defineMcpToolSet } from "@/api/mcp/tool-types";
import {
  buildLegislationDocumentAppUrl,
  DEFAULT_SEARCH_LIMIT,
  errorResult,
  extractValibotIssues,
  handlerStatusOf,
  invalidCursorResult,
  isToolErrorResult,
  legalCitationLinkFields,
  legalNotFound,
  MCP_CONTENT_MAX_CHARS,
  searchRefusalResult,
  structuredErrorResult,
  toolDataResult,
  toPlainCorpusText,
  toPlainTextSnippet,
  validationErrorResult,
  windowTextByCursor,
} from "@/api/mcp/tool-utils";
import {
  defineChatProjectionMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { openMcpRead } from "@/api/mcp/write-tool-authority";

/**
 * The stella legislation corpus as agent-facing tools: find a statute, read
 * the consolidation that applied on a date, read named provisions in bulk,
 * and follow one provision across amendments.
 *
 * Jurisdiction is data here, never a tool boundary. Every tool answers for
 * whichever jurisdictions `PUBLIC_LEGISLATION_COUNTRIES` admits, so admitting
 * one more is a corpus change and not a new tool. The BOE connector
 * (`search_boe_legislation`, `research-admin-tools.ts`) is a different thing:
 * it queries a publisher's live service rather than this corpus.
 *
 * Every read goes through the same handlers the public HTTP routes use, and
 * an ELI plus a date is resolved by the one resolver those routes share
 * (`resolveStatuteExpression`), so a tool cannot address a statute
 * differently from the reader.
 */

type LegislationToolName =
  | "search_legislation"
  | "read_statute"
  | "read_statute_provisions"
  | "read_provision_history";

/** Names the reading tool in a payload-unavailable capture. */
const PROVISION_READ_STEP = "readStatuteProvisions.corpusAst";

const ADMITTED_COUNTRIES = PUBLIC_LEGISLATION_COUNTRIES.join(", ");

/** Named because the country ask names the call to change; a census test binds
 *  this to the tool's own `name` so a rename cannot leave a stale hint. */
const SEARCH_LEGISLATION_TOOL = "search_legislation";

const FIND_THE_ELI_HINT =
  "Find the ELI with search_legislation and pass it as eli.";

const PICK_AN_ANCHOR_HINT =
  "Call read_statute for this eli and pick an anchorId from its outline.";

/** One sentence for the one reason wording is withheld, in both tools. */
const WITHHELD_WORDING_MESSAGE =
  "The source licence does not permit AI use of this wording. Read it at the statute's url instead.";

const READ_THE_TEXT_HINT = "Read the statute's text with read_statute.";

/** A version the history lists although its structure gave nothing to read. */
const UNCHECKED_VERSION_MESSAGE =
  "This version has no readable structure, so it was not checked for the provision. Read its text with read_statute.";

const asOfInputSchema = v.pipe(
  boundedApiDateSchema,
  v.description(
    "Select stored wording for YYYY-MM-DD (default today). Check wordingCheck for original or undated text.",
  ),
);

const searchLegislationArgsSchema = nullAsAbsent(
  v.strictObject({
    query: v.pipe(
      nonEmptyStringSchema,
      v.maxLength(LIMITS.searchQueryMaxLength),
      v.description("Search query"),
    ),
    country: countryInputSchema(
      `Required corpus country. Admitted: ${ADMITTED_COUNTRIES}.`,
    ),
    document_type: v.optional(
      v.pipe(
        legislationDocumentTypeSchema,
        v.description("Filter by document type"),
      ),
    ),
    status: v.optional(
      v.pipe(
        legislationStatusFilterSchema,
        v.description("Filter by publication status"),
      ),
    ),
    language: v.optional(
      v.pipe(
        legislationLanguageCodeSchema,
        v.description("Filter by language code"),
      ),
    ),
    date_from: v.optional(
      v.pipe(
        boundedApiDateSchema,
        v.description(
          "Filter statutes effective from this ISO date (YYYY-MM-DD)",
        ),
      ),
    ),
    date_to: v.optional(
      v.pipe(
        boundedApiDateSchema,
        v.description(
          "Filter statutes effective up to this ISO date (YYYY-MM-DD)",
        ),
      ),
    ),
    as_of: v.optional(
      v.pipe(
        asOfInputSchema,
        v.description(
          "Select stored wording for YYYY-MM-DD. Undated hits carry date_unchecked.",
        ),
      ),
    ),
    limit: v.optional(
      v.pipe(
        positiveIntegerSchema(LIMITS.caseLawSearchPageSizeMax),
        v.description("Max results to return."),
      ),
      DEFAULT_SEARCH_LIMIT,
    ),
    cursor: cursorInput({
      description: "Opaque cursor from a previous search_legislation call",
      maxLength: CORPUS_SEARCH_CURSOR_WITH_PHASE_MAX_LENGTH,
    }),
  }),
);

const readStatuteArgsSchema = nullAsAbsent(
  v.strictObject({
    eli: eliInputSchema,
    language: v.optional(languageInputSchema),
    as_of: v.optional(asOfInputSchema),
    cursor: cursorInput({
      description: "nextCursor from the previous window",
    }),
    query: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(LIMITS.searchQueryMaxLength),
        v.description("Phrase to find in any inflection (finanční asistenci)"),
      ),
    ),
  }),
);

const provisionRequestSchema = v.strictObject({
  eli: eliInputSchema,
  anchor: anchorInputSchema,
  as_of: v.optional(asOfInputSchema),
  consolidation_id: v.optional(
    uuidInputSchema(
      "Exact consolidation handle returned as documentId by read_provision_history",
    ),
  ),
  language: v.optional(languageInputSchema),
  text_cursor: cursorInput({
    description: "Opaque nextTextCursor from this provision and consolidation",
    issuedBy: isBoundTextCursor,
  }),
});

const PROVISION_BATCH_MIN_ITEMS = 1;

const PROVISION_BATCH_DESCRIPTION =
  `The provisions to read, at most ${LIMITS.legislationProvisionBatchMax} per call. ` +
  "Each entry is validated and answered on its own, so a malformed or " +
  "unresolvable entry does not sink the rest: it comes back with its own " +
  "status.";

/**
 * The advertised contract: the bounded array of fully declared entries.
 *
 * The handler parses the same call in two stages (the envelope, then each
 * entry through `provisionRequestSchema` — this very schema's element), so a
 * model sees the exact entry shape here while one bad entry is answered per
 * entry rather than rejecting the batch. There is no second entry reader: the
 * element schema is shared by both stages.
 */
const readStatuteProvisionsArgsSchema = nullAsAbsent(
  v.strictObject({
    items: v.pipe(
      v.array(provisionRequestSchema),
      v.minLength(PROVISION_BATCH_MIN_ITEMS),
      v.maxLength(LIMITS.legislationProvisionBatchMax),
      v.description(PROVISION_BATCH_DESCRIPTION),
    ),
  }),
);

/** Stage one: the envelope and the array bound, entries still unread. */
const provisionsBatchEnvelopeSchema = nullAsAbsent(
  v.strictObject({
    items: v.pipe(
      v.array(v.unknown()),
      v.minLength(PROVISION_BATCH_MIN_ITEMS),
      v.maxLength(LIMITS.legislationProvisionBatchMax),
      v.description(PROVISION_BATCH_DESCRIPTION),
    ),
  }),
);

/** Stage two: one entry, through the element the advertised array declares. */
const provisionEntrySchema = nullAsAbsent(provisionRequestSchema);

const LEGISLATION_TOOL_DEFINITIONS = [
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Search legislation",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Search legislation in one country: " +
      "ELI, title, language, document type, " +
      "publication status, effective date and a matched snippet. Filters: " +
      "document type, status, language, and an effective-date range (ISO " +
      "YYYY-MM-DD). `as_of` selects stored wording by date. Undated hits carry date_unchecked. " +
      "No facets are returned; `total` is not counted, so page with nextCursor. " +
      "Snippets are excerpts: before quoting or using one, read " +
      "the provision (`eli` to read_statute: text, anchors, versions). " +
      `${EXCLUSIVE_END_NOTE} ` +
      "Use `url` for the stella reader when served, otherwise the publisher; `source_url` is the publisher source.",
    inputSchema: searchLegislationArgsSchema,
    inputNormalization: {
      country: countryNormalization({
        spelling: "alpha-3",
        admitted: PUBLIC_LEGISLATION_COUNTRIES,
        tool: SEARCH_LEGISLATION_TOOL,
      }),
      document_type: FILTER_NORMALIZATION,
      status: FILTER_NORMALIZATION,
      language: FILTER_NORMALIZATION,
      as_of: { kind: AGENT_INPUT_NORMALIZATION_KIND.date, bound: "start" },
    },
    access: "read",
    permissions: openMcpRead("public legislation corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    // Backed by the public legislation corpus (legislationPublicReadDb), the
    // same surface the public routes gate behind the same feature flag.
    feature: "FEATURE_PUBLIC_LAW",
    name: SEARCH_LEGISLATION_TOOL,
    scope: "stella:search",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read statute",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Read one statute by ELI for `as_of` (default today). wordingCheck flags original wording or an unchecked date. " +
      "Dates, `pendingChanges`, `versions`, `outline` " +
      "(anchors for read_statute_provisions; divisions first, " +
      "`outlineOmitted` counts the rest) and text; nextCursor pages omit " +
      "both. `query` pages `matches`: each " +
      "provision holding the phrase, with anchor, headingPath, snippet; " +
      "nextCursor continues. " +
      "Barred AI use: `textWithheldReason` replaces text and snippets. " +
      `${EXCLUSIVE_END_NOTE} ` +
      "`url`: stella reader when served, else publisher; `source_url`: publisher.",
    inputSchema: readStatuteArgsSchema,
    inputNormalization: { eli: ELI_NORMALIZATION },
    inputAbsence: {
      as_of: AGENT_INPUT_ABSENCE.derived,
    },
    access: "read",
    permissions: openMcpRead("public legislation corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    feature: "FEATURE_PUBLIC_LAW",
    name: "read_statute",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read statute provisions",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Read statute provisions: items[] entries are { eli, anchor } with optional " +
      "as_of and language, or consolidation_id (from read_provision_history, " +
      "never with as_of) for an exact consolidation. " +
      "Anchors: read_statute's outline (par_1729, par_1729-odst_1). " +
      "In input order: found carries text and governingText " +
      "(enclosing units' lead-in and closing wording; governingTextTruncated " +
      "if cut); invalid, not_found, " +
      "uncovered_date (no applicable consolidation or inconsistent publisher dates), " +
      "provision_not_found, text_withheld (AI use barred) and unavailable " +
      "(provision not checked) carry messages. " +
      "Long text: pass nextTextCursor as that entry's text_cursor until null. " +
      `${EXCLUSIVE_END_NOTE} ` +
      "`url`: stella reader when served, else publisher; `source_url`: publisher.",
    inputSchema: readStatuteProvisionsArgsSchema,
    // Each entry is answered on its own, so an ELI no spelling rescues is that
    // entry's `not_found`, not a refusal of the whole batch.
    inputNormalization: {
      "items[].eli": {
        ...ELI_NORMALIZATION,
        invalidValueDisposition: "handler-owned",
      },
    },
    inputAbsence: {
      "items[].as_of": AGENT_INPUT_ABSENCE.derived,
    },
    access: "read",
    permissions: openMcpRead("public legislation corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    feature: "FEATURE_PUBLIC_LAW",
    name: "read_statute_provisions",
    scope: "stella:read",
  }),
  defineValibotMcpTool({
    consumesServices: false,
    annotations: {
      title: "Read provision history",
      destructiveHint: false,
      readOnlyHint: true,
      openWorldHint: false,
    },
    description:
      "Read one provision's wording in each consolidation " +
      "of the work, newest validity window first, to compare wordings " +
      "without downloading whole statutes. Takes the work's `eli` and " +
      "an `anchor` from read_statute's outline. A consolidation that does " +
      "not carry the anchor is left out of `items`; an unavailable one was " +
      "not checked. Pass the returned nextCursor back as cursor for older versions. Long wording returns " +
      "nextTextCursor on its item; pass it back as text_cursor with the same " +
      "eli, anchor, and version-page cursor until it is null. Items carry " +
      "governingText as read_statute_provisions does. " +
      `${EXCLUSIVE_END_NOTE} ` +
      "`url`: stella reader when served, else publisher; `source_url`: publisher.",
    inputSchema: readProvisionHistoryArgsSchema,
    inputNormalization: READ_PROVISION_HISTORY_INPUT_NORMALIZATION,
    access: "read",
    permissions: openMcpRead("public legislation corpus"),
    readClass: "public",
    anonymized: { exposure: "passthrough" },
    feature: "FEATURE_PUBLIC_LAW",
    _meta: { ui: { resourceUri: STATUTE_TIMELINE_RESOURCE_URI } },
    name: "read_provision_history",
    scope: "stella:read",
  }),
] as const satisfies readonly McpToolDefinition[];

const legislationResourceName = (documentId: string): string =>
  serializeAuthorizedCorpusMcpResourceName(
    resourceRef({
      type: RESOURCE_TYPE.LEGISLATION_DOCUMENT,
      id: brandPersistedLegislationDocumentId(documentId),
    }),
  );

/**
 * A resolution that names a text to read: the wording on record for the day,
 * or a Work's text as promulgated. Whether it is in force is its status.
 */
type StatuteTextResolution = Extract<
  StatuteExpressionResolution,
  { type: "expression" | "promulgated-only" }
>;

type StatuteResolutionRefusal = Exclude<
  StatuteExpressionResolution,
  StatuteTextResolution
>;

/**
 * Whether a resolution names a text these tools read. A text as promulgated
 * is read too; its `expressionKind` tells the caller it is not the text in
 * force.
 */
const namesStatuteText = (
  resolution: StatuteExpressionResolution,
): resolution is StatuteTextResolution =>
  resolution.type === "expression" || resolution.type === "promulgated-only";

const versionWindow = (
  version: Parameters<typeof statedUntilFields>[0] & {
    versionValidFrom: string | null;
  },
) => ({
  versionValidFrom: version.versionValidFrom,
  versionValidTo: version.versionValidTo,
  ...statedUntilFields(version),
});

const inconsistentVersionEnd = (version: LegislationInconsistentVersion) => {
  const end = legislationWindowEnd({
    ...version,
    windowDispositionBasis: version.basis,
  });
  switch (end.type) {
    case "ended":
      return `exclusive end ${end.on}`;
    case "stated-until": {
      const lastDay = lastCoveredDay({
        versionValidFrom: version.versionValidFrom,
        on: end.on,
      });
      return lastDay === null
        ? "force unknown from the stated start"
        : `stated until ${lastDay}`;
    }
    case "open":
    case "not-stated":
      return "exclusive end unknown";
    default:
      return panic("Unknown window end", end satisfies never);
  }
};

/**
 * The versions an inconsistency names, as an agent reads them: which
 * consolidation, the window the publisher stated, and why it cannot apply.
 */
const describeInconsistentVersions = (
  versions: readonly LegislationInconsistentVersion[],
): string =>
  `Versions with inconsistent publisher dates: ${versions
    .map(
      (version) =>
        `${legislationResourceName(version.id)} (${version.language}, stated start ${version.versionValidFrom ?? "unknown"}, ${inconsistentVersionEnd(version)}, ${version.basis ?? "no basis"})`,
    )
    .join("; ")}.`;

const missingText = ({
  scope,
  sourceDocument,
  asOf,
}: {
  scope: string;
  sourceDocument: string;
  asOf: string | null;
}) =>
  legalNotFound({
    message: "Legislation not found",
    hint: FIND_THE_ELI_HINT,
    legalAnswer: {
      reason: "document_unavailable",
      basis: {
        scope,
        sourceDocument,
        asOf,
        read: "document",
        completeness: "unchecked",
      },
    },
  });

/**
 * Why no work answers to an identifier whose country these tools do not serve.
 * The read is closed to it, so a miss does not say the work is unknown.
 */
const closedCountryOf = (eli: string) => {
  const country = statuteIdentifierCountry(eli);
  return country === null
    ? null
    : publicCountryUnavailable(country, {
        domain: "legislation",
        surface: "search",
      });
};

/**
 * The one place a resolver refusal becomes an agent-facing next step. The
 * refusals are different questions: a misspelled ELI is answered by a search,
 * a date the corpus does not cover by another date, and an identifier of a
 * country that is not served by neither.
 */
const statuteResolutionError = (
  refusal: StatuteResolutionRefusal,
  { uncoveredHint }: { uncoveredHint: string },
): InternalToolErrorResult => {
  const { reason, basis, message } = statuteRefusal(refusal);
  let hint = uncoveredHint;
  switch (refusal.type) {
    case "unknown-work": {
      const closed = closedCountryOf(basis.scope);
      if (closed !== null) {
        return legalNotFound({
          message: closed.message,
          hint: closed.hint,
          legalAnswer: {
            reason: closed.code,
            basis: requestBasis(basis.scope),
          },
        });
      }
      hint = FIND_THE_ELI_HINT;
      break;
    }
    case LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT:
      hint = `${describeInconsistentVersions(refusal.versions)} ${uncoveredHint}`;
      break;
    case "uncovered-date":
      break;
    default:
      refusal satisfies never;
      return panic("Unhandled statute refusal");
  }
  return legalNotFound({
    message,
    hint,
    legalAnswer: { reason, basis },
  });
};

const invalidCursorError = (toolName: LegislationToolName, cursor: string) =>
  invalidCursorResult({ cursor, tool: toolName });

// --- search_legislation ---------------------------------------------------

type SearchLegislationData = v.InferInput<typeof SEARCH_LEGISLATION_PROJECTION>;

const handleSearchLegislationTool: TypedMcpToolHandler<
  SearchLegislationData
> = async ({ args, context }) => {
  const parsed = v.safeParse(searchLegislationArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  return await runPublicSearch({
    toolName: SEARCH_LEGISLATION_TOOL,
    context,
    execute: async () => await searchLegislationWork(parsed.output, context),
  });
};

const searchLegislationWork = async (
  searchArgs: v.InferOutput<typeof searchLegislationArgsSchema>,
  context: AuthorizedMcpRequestContext,
): Promise<InternalToolResult<SearchLegislationData>> => {
  const {
    country,
    as_of: asOf,
    cursor,
    date_from: dateFrom,
    date_to: dateTo,
    document_type: documentType,
    language,
    query,
    status,
  } = searchArgs;
  const limit = normalizeTenantPageLimit(searchArgs.limit);

  const unavailable = publicCountryUnavailable(country, {
    domain: "legislation",
    surface: "search",
  });
  if (unavailable !== null) {
    return toolDataResult(unavailable);
  }
  const jurisdiction = publicLegislationCountry(country);
  if (jurisdiction === null) {
    return legalNotFound({
      message: "Legislation country not found",
      hint: `Pass one of the admitted country codes: ${ADMITTED_COUNTRIES}.`,
      legalAnswer: {
        reason: "unknown_country",
        basis: {
          read: "request",
          scope: country,
          asOf: null,
          completeness: "unchecked",
        },
      },
    });
  }

  const observer = actionRequestObserver(
    context.organizationId,
    ACTION_COST_CALL_KIND.corpusRequest,
  );
  const result = await (
    context.testDependencies?.searchLegislationHandler ??
    defaultSearchLegislationHandler
  )(
    {
      query,
      limit,
      jurisdiction,
      ...(cursor === undefined ? {} : { cursor }),
      ...(documentType === undefined ? {} : { documentType }),
      ...(status === undefined ? {} : { status }),
      ...(language === undefined ? {} : { language }),
      ...(dateFrom === undefined ? {} : { dateFrom }),
      ...(dateTo === undefined ? {} : { dateTo }),
      ...(asOf === undefined ? {} : { asOf }),
    },
    legislationPublicReadDb,
    observer,
  );
  const refusal = searchRefusalResult(result);
  if (refusal !== null) {
    return refusal;
  }
  if (!isLegislationSearchSuccess(result)) {
    const failure = handlerStatusOf(result);
    return failure?.message === "Invalid cursor"
      ? invalidCursorError("search_legislation", cursor ?? "")
      : errorResult(failure?.message ?? "Legislation search failed");
  }

  return toolDataResult(
    projectionPayload(SEARCH_LEGISLATION_PROJECTION, {
      nextCursor: result.nextCursor,
      paginationOutcome: toolSearchOutcome(answeredPageOutcome(result)),
      results: result.items.map((hit) => {
        const snippet =
          hit.headline === null ? null : toPlainTextSnippet(hit.headline);
        return {
          ...legalCitationLinkFields({
            url: buildLegislationDocumentAppUrl({
              country: hit.country,
              documentId: hit.documentId,
              eli: hit.eli,
              slug: hit.slug,
            }),
            sourceUrl: hit.sourceUrl,
          }),
          country: hit.country,
          // An excerpt is cut from the plain copy, which marks no figure of
          // any wording, so the wording's own script reading does not count.
          ...inlineScriptWarning({
            sourceUrl: hit.sourceUrl,
            powerOnLine:
              snippet !== null && powerInSnippet(hit.country, snippet),
          }),
          documentId: hit.documentId,
          documentType: hit.documentType,
          effectiveDate: hit.effectiveDate,
          wordingCheck: hit.wordingCheck,
          ...versionWindow(hit),
          eli: hit.eli,
          language: hit.language,
          match: hit.match,
          resourceName: legislationResourceName(hit.documentId),
          score: hit.score,
          snippet,
          status: hit.status,
          title: hit.title,
        };
      }),
      total: result.total,
    }),
  );
};

// --- read_statute ---------------------------------------------------------

type StatuteVersionsPage = Extract<
  Awaited<ReturnType<typeof listStatuteVersionsHandler>>,
  { items: unknown[] }
>;

const isStatuteVersionsPage = (
  value: Awaited<ReturnType<typeof listStatuteVersionsHandler>>,
): value is StatuteVersionsPage =>
  typeof value === "object" && "items" in value && Array.isArray(value.items);

// Reader hrefs are UI navigation metadata; the tool keeps its established
// publisher-ELI projection and does not carry browser-only canonical routes.
const projectToolAmendmentPage = (page: StatuteDocument["pendingChanges"]) => ({
  ...page,
  items: page.items.map(({ amendingHref: _uiHref, ...item }) => item),
});

type ReadStatutePageContextOptions = {
  asOf: string | null;
  cursor: string | undefined;
  document: StatuteDocument;
  context: McpRequestContext;
};

// Versions and navigation describe the whole consolidation; only its first
// text page reads and emits them.
const readStatutePageContext = async ({
  asOf,
  cursor,
  document,
  context,
}: ReadStatutePageContextOptions) => {
  if (cursor !== undefined) {
    return { fields: {}, outline: [] };
  }
  const versionsPage = await (
    context.testDependencies?.listStatuteVersionsHandler ??
    defaultListStatuteVersionsHandler
  )({
    documentId: document.id,
    query: {
      limit: normalizeTenantPageLimit(
        LIMITS.legislationVersionsPageSizeDefault,
      ),
    },
    legislationDb: legislationPublicReadDb,
    surface: "search",
  });
  if (!isStatuteVersionsPage(versionsPage)) {
    return missingText({
      scope: document.eli,
      sourceDocument: document.id,
      asOf,
    });
  }
  const outlineRead = hasReadableAst(document.documentAst)
    ? buildStatuteOutline(
        document.documentAst.blocks,
        statuteAnchorSchemeFor(document.country),
        LIMITS.legislationOutlineHeadingsMax,
      )
    : null;
  const navigation =
    outlineRead === null
      ? // No readable structure leaves the outline unread, not empty.
        { outline: [], outlineOmitted: null, outlineTruncated: true }
      : {
          ...outlineRead,
          outlineTruncated: outlineRead.outlineOmitted !== null,
        };
  const fields = {
    ...navigation,
    versions: versionsPage.items.map((version) => ({
      amendedBy: projectToolAmendmentPage(version.amendedBy),
      documentId: version.id,
      resourceName: legislationResourceName(version.id),
      status: version.status,
      ...versionWindow(version),
      expressionKind: version.expressionKind,
      windowDisposition: version.windowDisposition,
      windowDispositionBasis: version.windowDispositionBasis,
    })),
  };
  return { fields, outline: navigation.outline };
};

/** Whether the outline's titles hold a power: each is read on its own. */
const powerInOutline = (
  { country, documentAst }: Pick<StatuteDocument, "country" | "documentAst">,
  outline: readonly { anchorId: string }[],
): boolean => {
  const shown = new Set(outline.map(({ anchorId }) => anchorId));
  return powerOnLine({
    country,
    provisions: hasReadableAst(documentAst)
      ? [
          documentAst.blocks.filter(
            (block) => block.type === "heading" && shown.has(block.anchorId),
          ),
        ]
      : [],
  });
};

/** What every read_statute answer states about the consolidation it read. */
const statuteMetadataFields = (
  document: StatuteDocument,
  asOf: string | undefined,
  /** In what the answer shows, headings included. */
  showsPower: boolean,
) => ({
  ...legalCitationLinkFields({
    url: buildLegislationDocumentAppUrl({
      country: document.country,
      documentId: document.id,
      eli: document.eli,
      slug: document.slug,
      version: asOf === undefined ? null : document.versionValidFrom,
    }),
    sourceUrl: document.sourceUrl,
  }),
  country: document.country,
  ...(document.allowsDerivedAi || showsPower
    ? inlineScriptWarning({ ...document, powerOnLine: showsPower })
    : {}),
  documentId: document.id,
  documentType: document.documentType,
  effectiveDate: document.effectiveDate,
  eli: document.eli,
  language: document.language,
  resourceName: legislationResourceName(document.id),
  status: document.status,
  title: document.title,
  ...versionWindow(document),
  wordingCheck: document.wordingCheck,
  expressionKind: document.expressionKind,
  windowDisposition: document.windowDisposition,
  windowDispositionBasis: document.windowDispositionBasis,
  pendingChanges: projectToolAmendmentPage(document.pendingChanges),
  ...(document.allowsDerivedAi
    ? {}
    : {
        textWithheldReason:
          "The source licence does not permit AI use of the full text.",
      }),
});

type ReadStatuteArgumentErrorOptions = {
  path: string;
  message: string;
  hint: string;
  reason: AgentInputRefusalReason;
};

/** A typed refusal of one input, naming the field to change. */
const readStatuteArgumentError = ({
  path,
  message,
  hint,
  reason,
}: ReadStatuteArgumentErrorOptions) =>
  structuredErrorResult({
    code: "validation_error",
    message,
    issues: [{ path, message, reason }],
    hint,
  });

type StatuteQueryMatchesOptions = {
  asOf: string | undefined;
  cursor: string | undefined;
  document: StatuteDocument;
  query: string;
};

/**
 * read_statute's answer to a `query`: one page of the provisions holding
 * it, in place of the text, outline and versions, and the cursor to the
 * next. Where the source bars AI use of its wording, each provision still
 * names its anchor, heading and place in the act, as the outline does, but
 * carries no snippet.
 */
const readStatuteQuery = ({
  asOf,
  cursor,
  document,
  query,
}: StatuteQueryMatchesOptions): InternalToolResult<
  v.InferInput<typeof READ_STATUTE_PROJECTION>
> => {
  if (!hasReadableAst(document.documentAst)) {
    return errorResult(
      "This consolidation has no readable provision structure to search. Drop query and read its text instead.",
    );
  }
  const scope = { documentId: document.id, query };
  const after =
    cursor === undefined ? 0 : decodeStatuteQueryCursor({ ...scope, cursor });
  if (after === null) {
    return readStatuteArgumentError({
      path: "cursor",
      message:
        "With query, cursor continues that query's matches; this one belongs to another query, consolidation or text window.",
      hint: "Send the nextCursor of this query unchanged with the same eli, as_of and query, or drop cursor to start over.",
      reason: AGENT_INPUT_REFUSAL_REASON.foreignCursor,
    });
  }
  const found = searchStatuteProvisions({
    after,
    blocks: document.documentAst.blocks,
    language: document.language,
    limit: LIMITS.legislationQueryProvisionsMax,
    query,
    snippetChars: LIMITS.legislationQuerySnippetChars,
  });
  return toolDataResult(
    projectionPayload(READ_STATUTE_PROJECTION, {
      nextCursor:
        found.nextAfter === null
          ? null
          : encodeStatuteQueryCursor({ ...scope, after: found.nextAfter }),
      statute: {
        ...statuteMetadataFields(
          document,
          asOf,
          powerOnLine({
            country: document.country,
            // Without the licence only headings are shown.
            provisions: document.allowsDerivedAi
              ? found.shownBlocks
              : found.shownBlocks.map((blocks) =>
                  blocks.filter(({ type }) => type === "heading"),
                ),
          }),
        ),
        // Words the query may name can be among the missing ones, so a miss
        // states the places as a hit does.
        ...statuteTextGapFields(
          document.allowsDerivedAi
            ? found.gaps
            : {
                here: [],
                elsewhere: [...found.gaps.here, ...found.gaps.elsewhere],
              },
        ),
        charCount: null,
        matches: {
          hitCount: found.hitCount,
          provisions: found.provisions.map(({ snippet, ...provision }) => ({
            ...provision,
            ...(document.allowsDerivedAi ? { snippet } : {}),
          })),
        },
        text: null,
        truncated: false,
      },
    }),
  );
};

/** An answer whose text the source's licence withholds. */
const NO_TEXT_FIELDS = {
  charCount: null,
  text: null,
  truncated: false,
} as const;

type ServedStatuteWindowOptions = {
  /** The act's whole text, read from `document`. */
  text: string;
  document: Pick<StatuteDocument, "country" | "documentAst">;
  cursor: string | undefined;
};

const wholeStatuteText = (
  text: string,
  documentAst: StatuteDocument["documentAst"],
) => placeGaps(text, hasReadableAst(documentAst) ? documentAst.blocks : []);

/** One window of an act's text, its gaps marked and counted. */
const servedStatuteWindow = ({
  cursor,
  document: { country, documentAst },
  text,
}: ServedStatuteWindowOptions) => {
  const whole = wholeStatuteText(text, documentAst);
  const window = windowTextByCursor({
    cursor,
    maxChars: servedWindowSize(whole, MCP_CONTENT_MAX_CHARS),
    text: whole.text,
  });
  if (isToolErrorResult(window)) {
    return window;
  }
  const served = windowWithGaps(whole, window);
  return {
    nextCursor: window.nextCursor,
    showsPower: powerInWindow(
      powerSpans({
        country,
        text: whole.text,
        blocks: hasReadableAst(documentAst) ? documentAst.blocks : null,
      }),
      window,
    ),
    fields: {
      charCount: window.charCount,
      text: served.text,
      ...statuteTextGapFields(served),
      truncated: window.truncated,
    },
  };
};

const handleReadStatuteTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_STATUTE_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(readStatuteArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const { as_of: asOf, cursor, eli, language, query } = parsed.output;
  if (query !== undefined && corpusTokens(query).length === 0) {
    return readStatuteArgumentError({
      path: "query",
      message: "query holds no word to match.",
      hint: "Send the words a matching provision must contain.",
      reason: AGENT_INPUT_REFUSAL_REASON.unrecognized,
    });
  }

  const resolved = await (
    context.testDependencies?.resolveStatuteExpression ??
    defaultResolveStatuteExpression
  )(
    {
      eli,
      ...(language === undefined ? {} : { language }),
      ...(asOf === undefined ? {} : { asOf }),
    },
    legislationPublicReadDb,
    "search",
  );
  if (!namesStatuteText(resolved)) {
    return statuteResolutionError(resolved, {
      uncoveredHint:
        "Check stored dates with read_provision_history or consult the publisher.",
    });
  }

  const document = await (
    context.testDependencies?.readPublicLegislationHandler ??
    defaultReadPublicLegislationHandler
  )(resolved.id, legislationPublicReadDb, "search", { asOf: resolved.asOf });
  if (!isStatuteDocument(document)) {
    return missingText({
      scope: eli,
      sourceDocument: resolved.id,
      asOf: resolved.asOf,
    });
  }

  const storedText = toPlainCorpusText({
    projection: "law",
    blocks: hasReadableAst(document.documentAst)
      ? document.documentAst.blocks
      : null,
    fulltext: document.fulltext,
  });
  // Displaying the wording and feeding it to a model are separate
  // permissions: a source cleared only for display answers with everything
  // except the text.
  const answer = derivedTextAnswer(
    document.allowsDerivedAi,
    storedText === null || storedText === ""
      ? { type: "unavailable" }
      : { type: "read", text: storedText },
  );
  if (answer.type === "unavailable") {
    return legalNotFound({
      message: "The text of this wording is not available.",
      hint: "Read another wording with as_of, or consult the publisher.",
      legalAnswer: {
        reason: "document_unavailable",
        basis: {
          read: "document",
          scope: eli,
          sourceDocument: resolved.id,
          asOf: resolved.asOf,
          completeness: "unchecked",
        },
      },
    });
  }

  if (query !== undefined) {
    return readStatuteQuery({ asOf, cursor, document, query });
  }

  const pageContext = await readStatutePageContext({
    asOf: resolved.asOf,
    cursor,
    document,
    context,
  });
  if (isToolErrorResult(pageContext)) {
    return pageContext;
  }

  const window =
    answer.type === "withheld"
      ? {
          nextCursor: null,
          showsPower: false,
          fields: {
            ...NO_TEXT_FIELDS,
            ...statuteTextGapFields({
              here: [],
              elsewhere: wholeStatuteText(
                storedText ?? "",
                document.documentAst,
              ).gaps,
            }),
          },
        }
      : servedStatuteWindow({ cursor, document, text: answer.text });
  if (isToolErrorResult(window)) {
    return window;
  }

  return toolDataResult(
    projectionPayload(READ_STATUTE_PROJECTION, {
      nextCursor: window.nextCursor,
      statute: {
        ...statuteMetadataFields(
          document,
          asOf,
          window.showsPower || powerInOutline(document, pageContext.outline),
        ),
        ...pageContext.fields,
        ...window.fields,
      },
    }),
  );
};

// --- read_statute_provisions ----------------------------------------------

type ProvisionRequest = v.InferOutput<typeof provisionRequestSchema>;

type ProvisionItemResult = v.InferInput<
  typeof READ_STATUTE_PROVISIONS_PROJECTION
>["items"][number];

/** One exact or date-based address, spelled once so it resolves once. */
const provisionRequestKey = (item: ProvisionRequest): string =>
  JSON.stringify([
    item.eli,
    item.language ?? null,
    item.as_of ?? null,
    item.consolidation_id ?? null,
  ]);

/**
 * Whether a version read for a request is one it named. An identifier resolves
 * to its work's versions under any spelling the publisher gives the work; a
 * consolidation handle is the caller's own pairing and must match the work.
 */
const versionAnswers = (
  version: Pick<LegislationProvisionVersion, "eli">,
  request: ProvisionRequest,
): boolean =>
  request.consolidation_id === undefined || version.eli === request.eli;

type ProvisionItemBuildResult =
  { type: "item"; item: ProvisionItemResult } | { type: "invalid-cursor" };

/**
 * The provision's printed citation (`§ 1729 89/2012 Sb.`), beside its reader
 * link: a source list names the link by it rather than by the link's host.
 * Absent where the act has no number or its jurisdiction no citation profile.
 */
const provisionCitationField = ({
  anchor,
  country,
  eli,
}: {
  anchor: string;
  country: string;
  eli: string;
}): { citation?: string } => {
  const work = statuteActNumber(eli);
  const citation =
    work === null
      ? null
      : anchorProvisionCitation({
          anchor,
          jurisdiction: country,
          workIdentifier: work,
        });
  return citation === null ? {} : { citation };
};

/**
 * Where a provision sits in its act: the headings enclosing it, outermost
 * first, ending with its own heading (designation and caption), each as the
 * publisher prints it. A path past the bound keeps the outermost heading and
 * the nearest ones and says it was cut.
 */
const provisionHeadingPathFields = (
  statute: StatuteBlocks<Block>,
  provisionAnchor: AppliedAnchor,
): { headingPath?: string[]; headingPathTruncated?: true } => {
  const own = resolveDocumentHeadingAnchor(statute, provisionAnchor);
  const chain = provisionHeadingChain(statute, provisionAnchor);
  if (own === null || chain === null) {
    return {};
  }
  const titles = [...chain, own].flatMap((heading) => {
    const title = servedBlockText(heading).trim();
    return title === "" ? [] : [title];
  });
  if (titles.length === 0) {
    return {};
  }
  const max = LIMITS.legislationProvisionHeadingPathMax;
  if (titles.length <= max) {
    return { headingPath: titles };
  }
  return {
    headingPath: [...titles.slice(0, 1), ...titles.slice(1 - max)],
    headingPathTruncated: true,
  };
};

type ServedProvisionWindowOptions = {
  /** Whether the window opens the read: only that one carries the governing text. */
  firstWindow: boolean;
  reading: Pick<ProvisionReading, "body" | "governing"> & {
    otherGaps: readonly GapElsewhere[];
  };
  window: { start: number; text: string };
};

/**
 * The texts one window of a provision serves, its gaps marked, and where the
 * gaps are: in these texts, or in the rest of the provision.
 */
const servedProvisionWindow = ({
  firstWindow,
  reading: { body, governing, otherGaps },
  window,
}: ServedProvisionWindowOptions) => {
  const { elsewhere, here, text } = windowWithGaps(body, window);
  const governingGaps = governing.flatMap((unit) => unit.body.gaps);
  return {
    text,
    ...statuteTextGapFields(
      firstWindow
        ? {
            here: [...governingGaps, ...here],
            elsewhere: [...elsewhere, ...otherGaps],
          }
        : { here, elsewhere: [...elsewhere, ...governingGaps, ...otherGaps] },
    ),
    // Once per read: a continuation window carries on the same text.
    governingText: firstWindow
      ? governing.map(({ body: unit, ...place }) => ({
          ...place,
          text: servedText(unit),
        }))
      : [],
  };
};

/** How an anchor the act does not print is answered, and what is missing. */
const unprintedProvisionFields = (
  statute: StatuteBlocks<Block>,
  anchor: string,
  basis: { scope: string; sourceDocument: string; asOf: string | null },
) => {
  const absence = provisionAbsence(statute, anchor);
  const { completeness } = provisionAbsenceAnswer(absence);
  const hints = `${annexAnchorHint(statute, { absence, requested: anchor })}${PICK_AN_ANCHOR_HINT}`;
  const isAbsent = absence.type === "absent";
  return {
    message: `${isAbsent ? "This consolidation carries no such anchor." : PROVISION_NOT_SETTLED} ${hints}`,
    ...statuteTextGapFields({ here: [], elsewhere: absence.gaps }),
    basis: { ...basis, read: "provision" as const, completeness },
    status: isAbsent
      ? PROVISION_STATUS.provisionNotFound
      : PROVISION_STATUS.unavailable,
  };
};

/** The day a provision is read for: the one asked about, else today. */
const readingDayOf = (
  version: LegislationProvisionVersion,
  asOf: string | null,
): string => wordingDayOf(version, asOf ?? legalToday(version.country));

/**
 * What a provision is cited and opened by. The link opens the wording that
 * was read; where none was, the number as it was asked for.
 */
const citedProvisionFields = (
  version: LegislationProvisionVersion,
  anchor: string,
  wordingDay?: string,
) => ({
  ...legalCitationLinkFields({
    url: buildLegislationDocumentAppUrl({
      country: version.country,
      documentId: version.id,
      eli: version.eli,
      slug: version.slug,
      version: version.versionValidFrom,
      anchor,
      ...(wordingDay === undefined ? {} : { wordingDay }),
    }),
    sourceUrl: version.sourceUrl,
  }),
  ...provisionCitationField({
    anchor,
    country: version.country,
    eli: version.eli,
  }),
});

/** Why a day reads none of the wordings printed, and the dates they state. */
const undeterminedFields = (
  { printed, reason }: Extract<ProvisionRead, { type: "undetermined" }>,
  day: string,
) =>
  ({
    message: undeterminedWordingMessage({
      day,
      reason,
      printed: printed.map(({ wording }) => ({
        type: wording?.type ?? null,
        date: wording?.date ?? null,
      })),
    }),
    reason: undeterminedWordingMiss(reason),
    status: PROVISION_STATUS.uncoveredDate,
  }) as const;

/** The note on figures for a provision and the titles of its `headingPath`. */
const provisionFigureNote = (
  version: LegislationProvisionVersion,
  statute: Parameters<typeof readProvisionBlocks>[0],
  read: Extract<ProvisionRead, { type: "found" }>,
) => {
  const blocks = readProvisionBlocks(statute, read);
  const titles = provisionHeadingChain(statute, read.reading.provisionAnchor);
  return inlineScriptWarning({
    ...version,
    powerOnLine: powerOnLine({
      country: version.country,
      provisions: titles === null ? [blocks] : [blocks, titles],
    }),
  });
};

const provisionItemResult = ({
  item,
  resolution,
  structureByDocumentId,
  versionsByDocumentId,
}: {
  structureByDocumentId: ReadonlyMap<string, VersionStructure>;
  item: ProvisionRequest;
  resolution: StatuteExpressionResolution;
  versionsByDocumentId: ReadonlyMap<string, LegislationProvisionVersion>;
}): ProvisionItemBuildResult => {
  const subject = { anchor: item.anchor, eli: item.eli };
  switch (resolution.type) {
    case "unknown-work": {
      const closed = closedCountryOf(item.eli);
      return {
        type: "item",
        item: {
          ...subject,
          basis: closed === null ? resolution.basis : requestBasis(item.eli),
          ...(closed === null ? {} : { reason: closed.code }),
          message:
            closed === null
              ? `No stored work matched this ELI. ${FIND_THE_ELI_HINT}`
              : `${closed.message} ${closed.hint}`,
          status: PROVISION_STATUS.notFound,
        },
      };
    }
    case "uncovered-date":
    case LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT: {
      const { basis, message } = statuteRefusal(resolution);
      return {
        type: "item",
        item: {
          ...subject,
          basis,
          message:
            resolution.type === LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT
              ? `${message}. ${describeInconsistentVersions(resolution.versions)}`
              : message,
          reason:
            resolution.type === "uncovered-date"
              ? resolution.reason
              : LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
          status: PROVISION_STATUS.uncoveredDate,
        },
      };
    }
    case "expression":
    case "promulgated-only": {
      const version = versionsByDocumentId.get(String(resolution.id));
      const basis = {
        scope: item.eli,
        sourceDocument: resolution.id,
        asOf: resolution.asOf,
        completeness: "unchecked",
      } as const;
      if (version === undefined || !versionAnswers(version, item)) {
        return {
          type: "item",
          item: {
            ...subject,
            basis: { ...basis, read: "document" },
            message:
              version === undefined
                ? "This wording is unavailable. Retry with read_statute."
                : "This consolidation_id does not belong to the requested eli.",
            status: PROVISION_STATUS.notFound,
          },
        };
      }
      // A structure is read only where the licence permits it, so a
      // consolidation without one answers for its licence alone.
      const structureRead = structureByDocumentId.get(String(version.id));
      const answer = derivedTextAnswer(
        version.allowsDerivedAi,
        structureRead === undefined
          ? { type: "not-read" }
          : { type: "read", text: structureRead },
      );
      if (answer.type !== "text") {
        return {
          type: "item",
          item: {
            ...subject,
            ...citedProvisionFields(version, item.anchor),
            message: WITHHELD_WORDING_MESSAGE,
            basis: { ...basis, read: "licence" },
            status: PROVISION_STATUS.textWithheld,
          },
        };
      }
      const structure = answer.text;
      if (structure.type !== "blocks") {
        const miss = structureMiss(String(version.id), structure.type);
        return {
          type: "item",
          item: {
            ...subject,
            ...citedProvisionFields(version, item.anchor),
            message: `${miss.message} ${READ_THE_TEXT_HINT}`,
            basis: { ...miss.basis, scope: item.eli, asOf: resolution.asOf },
            status: PROVISION_STATUS.unavailable,
          },
        };
      }
      const { blocks } = structure;
      const statute = {
        blocks,
        scheme: statuteAnchorSchemeFor(version.country),
      };
      const day = readingDayOf(version, resolution.asOf);
      const read = readProvision(statute, { anchorId: item.anchor, day });
      if (read.type === "undetermined") {
        return {
          type: "item",
          item: {
            ...subject,
            ...citedProvisionFields(version, item.anchor, day),
            ...undeterminedFields(read, day),
            basis: { ...basis, read: "provision", completeness: "complete" },
          },
        };
      }
      if (read.type === "absent") {
        return {
          type: "item",
          item: {
            ...subject,
            ...unprintedProvisionFields(statute, item.anchor, basis),
          },
        };
      }

      const { reading } = read;
      const window = windowBoundText({
        ...(item.text_cursor === undefined ? {} : { cursor: item.text_cursor }),
        limit: servedWindowSize(
          reading.body,
          LIMITS.legislationProvisionTextChars,
        ),
        subject: JSON.stringify([item.eli, item.anchor, String(version.id)]),
        text: reading.body.text,
      });
      if (window.type === "invalid-cursor") {
        return { type: "invalid-cursor" };
      }
      const firstWindow = item.text_cursor === undefined;
      const served = servedProvisionWindow({
        firstWindow,
        reading: { ...reading, otherGaps: otherGapList(reading.otherGaps) },
        window,
      });
      return {
        type: "item",
        item: {
          ...subject,
          ...citedProvisionFields(
            version,
            reading.anchor,
            read.wording === null ? undefined : day,
          ),
          ...served,
          ...provisionFigureNote(version, statute, read),
          ...(firstWindow && reading.governingTruncated
            ? { governingTextTruncated: true as const }
            : {}),
          ...(firstWindow
            ? {
                ...provisionHeadingPathFields(statute, reading.provisionAnchor),
                ...statuteTermFields({
                  blocks,
                  language: version.language,
                  provisionAnchor: reading.provisionAnchor,
                  text: reading.body.text,
                }),
              }
            : {}),
          truncated: window.truncated,
          nextTextCursor: window.nextTextCursor,
          documentId: version.id,
          resourceName: legislationResourceName(version.id),
          status: PROVISION_STATUS.found,
          documentStatus: version.documentStatus,
          ...versionWindow(version),
          wordingCheck: wordingCheck(version, resolution.asOf),
          expressionKind: version.expressionKind,
          windowDisposition: version.windowDisposition,
          windowDispositionBasis: version.windowDispositionBasis,
        },
      };
    }
    default:
      resolution satisfies never;
      return panic("Unhandled statute expression resolution");
  }
};

/** Annex anchors a not-found hint names at most. */
const ANNEX_HINT_MAX = 20;

/**
 * For a request that names an annex this consolidation does not resolve,
 * the annex anchors it does carry, so the next call can name one.
 */
const annexAnchorHint = (
  { blocks, scheme }: { blocks: readonly Block[]; scheme: StatuteAnchorScheme },
  { absence, requested }: { absence: ProvisionAbsence; requested: string },
): string => {
  if (requestedAnnexDesignator(requested) === null) {
    return "";
  }
  const annexes = blocks.flatMap((block) =>
    block.type === "heading" && annexDesignator(scheme, block.anchorId) !== null
      ? [block.anchorId]
      : [],
  );
  if (annexes.length === 0) {
    return absence.type === "absent"
      ? "This consolidation carries no annex anchor. "
      : "";
  }
  return `Its annex anchors: ${annexes.slice(0, ANNEX_HINT_MAX).join(", ")}. `;
};

/** One requested entry: either it parsed, or it is answered on its own. */
type ParsedProvisionEntry =
  | { type: "entry"; request: ProvisionRequest }
  | { type: "invalid"; result: ProvisionItemResult };

/**
 * Read each entry through the element schema the tool advertises. A refused
 * entry becomes its own `invalid` answer instead of failing the call, which
 * is what makes the batch worth batching: a model resends one entry, not
 * nineteen good ones.
 */
const parseProvisionEntries = (
  items: readonly unknown[],
): readonly ParsedProvisionEntry[] =>
  items.map((item, index) => {
    const entry = v.safeParse(provisionEntrySchema, item);
    if (entry.success) {
      if (
        entry.output.as_of !== undefined &&
        entry.output.consolidation_id !== undefined
      ) {
        return {
          type: "invalid",
          result: {
            index,
            issues: [
              {
                message: "Pass consolidation_id or as_of, not both",
                path: "items[].consolidation_id",
                reason: AGENT_INPUT_REFUSAL_REASON.conflict,
              },
            ],
            message: "Pass consolidation_id or as_of, not both",
            status: PROVISION_STATUS.invalid,
            basis: requestBasis(`items[${String(index)}]`),
          },
        };
      }
      return { type: "entry", request: entry.output };
    }
    // An entry that states one input under its earlier name as well, with
    // another value, is told which name to keep.
    const conflict = mcpItemAliasConflict("read_statute_provisions", item);
    if (conflict !== undefined) {
      const message = mcpAliasConflictMessage(conflict);
      return {
        type: "invalid",
        result: {
          index,
          issues: [
            {
              message,
              path: `items[].${conflict.old}`,
              reason: AGENT_INPUT_REFUSAL_REASON.conflict,
            },
          ],
          message,
          status: PROVISION_STATUS.invalid,
          basis: requestBasis(`items[${String(index)}]`),
        },
      };
    }
    const itemSchema = (() => {
      const def = LEGISLATION_TOOL_DEFINITIONS.find(
        (tool) => tool.name === "read_statute_provisions",
      );
      const itemsProp = def?.inputSchema.properties?.["items"];
      return isRecord(itemsProp) && isRecord(itemsProp["items"])
        ? itemsProp["items"]
        : {};
    })();
    const worded = wordSchemaRefusal(
      itemSchema,
      extractValibotIssues(entry.issues),
    );
    return {
      type: "invalid",
      result: {
        index,
        issues: [...worded.issues],
        message: worded.message,
        status: PROVISION_STATUS.invalid,
        basis: requestBasis(`items[${String(index)}]`),
      },
    };
  });

const handleReadStatuteProvisionsTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_STATUTE_PROVISIONS_PROJECTION>
> = async ({ args, context }) => {
  // Two stages: the envelope and the array bound fail the whole call, because
  // a call with no items or twenty-one of them asked for nothing answerable.
  const parsed = v.safeParse(provisionsBatchEnvelopeSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const entries = parseProvisionEntries(parsed.output.items);

  // Two de-duplication passes, so a batch naming the same act twenty times
  // resolves it once and reads its AST once.
  const requestsByKey = new Map<string, ProvisionRequest>();
  for (const entry of entries) {
    if (entry.type !== "entry") {
      continue;
    }
    const key = provisionRequestKey(entry.request);
    if (!requestsByKey.has(key)) {
      requestsByKey.set(key, entry.request);
    }
  }

  const keys = [...requestsByKey.keys()];
  const resolve =
    context.testDependencies?.resolveStatuteExpression ??
    defaultResolveStatuteExpression;
  const resolutions = await mapWithConcurrency({
    items: keys,
    limit: LIMITS.legislationProvisionReadConcurrency,
    operation: async (key) => {
      const request =
        requestsByKey.get(key) ?? panic("Lost a provision request key");
      if (request.consolidation_id !== undefined) {
        return {
          type: "expression",
          id: brandPersistedLegislationDocumentId(request.consolidation_id),
          asOf: null,
        } as const;
      }
      return await resolve(
        {
          eli: request.eli,
          ...(request.language === undefined
            ? {}
            : { language: request.language }),
          ...(request.as_of === undefined ? {} : { asOf: request.as_of }),
        },
        legislationPublicReadDb,
        "search",
      );
    },
  });
  const resolutionsByKey = new Map(
    keys.map((key, index) => [
      key,
      resolutions[index] ?? panic("Lost a provision resolution"),
    ]),
  );

  const documentIds = [
    ...new Set(
      [...resolutionsByKey.values()].flatMap((resolution) =>
        namesStatuteText(resolution) ? [resolution.id] : [],
      ),
    ),
  ];
  const versions =
    documentIds.length === 0
      ? []
      : await (
          context.testDependencies?.readLegislationProvisionVersions ??
          defaultReadLegislationProvisionVersions
        )({
          documentIds,
          legislationDb: legislationPublicReadDb,
          surface: "search",
        });
  const versionsByDocumentId = new Map(
    versions.map((version) => [String(version.id), version]),
  );

  // Each AST is an object-storage hop, so the fan-out is bounded rather than
  // one read per requested item.
  const requestsByDocumentId = Map.groupBy(
    [...resolutionsByKey].flatMap(([key, resolution]) =>
      namesStatuteText(resolution)
        ? [
            {
              documentId: String(resolution.id),
              request:
                requestsByKey.get(key) ?? panic("Lost a provision request"),
            },
          ]
        : [],
    ),
    ({ documentId }) => documentId,
  );
  const readable = versions.filter(
    (version) =>
      version.allowsDerivedAi &&
      requestsByDocumentId
        .get(String(version.id))
        ?.some(({ request }) => versionAnswers(version, request)) === true,
  );
  const readBlocks =
    context.testDependencies?.readVersionBlocks ?? readVersionBlocks;
  const structureByDocumentId = new Map(
    await mapWithConcurrency({
      items: readable,
      limit: LIMITS.legislationProvisionReadConcurrency,
      operation: async (version) =>
        [
          String(version.id),
          await readBlocks({
            surface: "search",
            row: version,
            legislationDb: legislationPublicReadDb,
            step: PROVISION_READ_STEP,
            purpose: "derived-ai",
          }),
        ] as const,
    }),
  );

  const built = entries.map((entry) =>
    entry.type === "invalid"
      ? ({ type: "item", item: entry.result } as const)
      : provisionItemResult({
          item: entry.request,
          structureByDocumentId,
          resolution:
            resolutionsByKey.get(provisionRequestKey(entry.request)) ??
            panic("Lost a provision resolution"),
          versionsByDocumentId,
        }),
  );
  return toolDataResult(
    projectionPayload(READ_STATUTE_PROVISIONS_PROJECTION, {
      items: built.map((result, index) => {
        switch (result.type) {
          case "item":
            return result.item;
          case "invalid-cursor": {
            const message =
              "Invalid text_cursor. Retry this entry without text_cursor to read its current wording.";
            return {
              index,
              issues: [
                {
                  message,
                  path: "items[].text_cursor",
                  reason: AGENT_INPUT_REFUSAL_REASON.foreignCursor,
                },
              ],
              message,
              status: PROVISION_STATUS.invalid,
              basis: requestBasis(`items[${String(index)}]`),
            } satisfies ProvisionItemResult;
          }
          default:
            result satisfies never;
            return panic("Unhandled provision item result");
        }
      }),
    }),
  );
};

// --- read_provision_history -----------------------------------------------

type ProvisionHistoryPage = Extract<
  Awaited<ReturnType<typeof readProvisionHistoryHandler>>,
  { items: unknown[] }
>;

const isProvisionHistoryPage = (
  value: Awaited<ReturnType<typeof readProvisionHistoryHandler>>,
): value is ProvisionHistoryPage =>
  typeof value === "object" && "items" in value && Array.isArray(value.items);

const handleReadProvisionHistoryTool: TypedMcpToolHandler<
  v.InferInput<typeof READ_PROVISION_HISTORY_PROJECTION>
> = async ({ args, context }) => {
  const parsed = v.safeParse(readProvisionHistoryArgsSchema, args);
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  const {
    anchor,
    cursor,
    eli,
    language,
    text_cursor: textCursor,
  } = parsed.output;
  const limit = normalizeTenantPageLimit(parsed.output.limit);

  // The history walks the whole Work, so it resolves the Work rather than a
  // consolidation applicable today: a repealed, expired or not-yet-effective
  // act has no applicable expression and every one of its consolidations is
  // still readable history.
  const resolved = await (
    context.testDependencies?.resolveStatuteWorkVersion ??
    defaultResolveStatuteWorkVersion
  )(
    { eli, ...(language === undefined ? {} : { language }) },
    legislationPublicReadDb,
    "search",
  );
  if (resolved.type !== "expression") {
    return statuteResolutionError(resolved, {
      uncoveredHint:
        "Read a dated consolidation with read_statute (as_of) and work from the eli it returns.",
    });
  }

  const page = await (
    context.testDependencies?.readProvisionHistoryHandler ??
    defaultReadProvisionHistoryHandler
  )({
    documentId: resolved.id,
    anchor,
    query: { limit, ...(cursor === undefined ? {} : { cursor }) },
    legislationDb: legislationPublicReadDb,
    surface: "search",
  });
  if (!isProvisionHistoryPage(page)) {
    const failure = handlerStatusOf(page);
    if (failure?.message === "Invalid cursor") {
      return invalidCursorError("read_provision_history", cursor ?? "");
    }
    const miss = page.response;
    return "basis" in miss && miss.basis.read === "provision"
      ? legalNotFound({
          message: miss.message,
          hint: PICK_AN_ANCHOR_HINT,
          legalAnswer: {
            reason: miss.reason,
            basis: {
              scope: miss.basis.scope,
              sourceDocument: miss.basis.sourceDocument,
              asOf: miss.basis.asOf,
              read: miss.basis.read,
              completeness: miss.basis.completeness,
            },
          },
        })
      : missingText({
          scope: eli,
          sourceDocument: resolved.id,
          asOf: resolved.asOf,
        });
  }

  const items = page.items.map((item) => {
    const version = {
      ...legalCitationLinkFields({
        url: buildLegislationDocumentAppUrl({
          country: item.country,
          documentId: item.documentId,
          eli,
          slug: item.slug,
          version: item.versionValidFrom,
          anchor,
        }),
        sourceUrl: item.sourceUrl,
      }),
      ...provisionCitationField({ anchor, country: item.country, eli }),
      documentId: item.documentId,
      resourceName: legislationResourceName(item.documentId),
      ...versionWindow(item),
      documentStatus: item.documentStatus,
      expressionKind: item.expressionKind,
      windowDisposition: item.windowDisposition,
      windowDispositionBasis: item.windowDispositionBasis,
    };
    const answer = derivedTextAnswer(
      item.allowsDerivedAi,
      item.status === "unavailable"
        ? { type: "unavailable" }
        : { type: "read", text: item },
    );
    switch (answer.type) {
      case "unavailable": {
        const { otherGaps: missing = [] } = item;
        return {
          type: "item" as const,
          item: {
            ...version,
            ...statuteTextGapFields({ here: [], elsewhere: missing }),
            message:
              missing.length === 0
                ? UNCHECKED_VERSION_MESSAGE
                : PROVISION_NOT_SETTLED,
            status: PROVISION_STATUS.unavailable,
          },
        };
      }
      case "withheld":
        return {
          type: "item" as const,
          item: {
            ...version,
            message: WITHHELD_WORDING_MESSAGE,
            status: PROVISION_STATUS.textWithheld,
          },
        };
      case "text":
        break;
      default:
        answer satisfies never;
        return panic("Unhandled provision wording answer");
    }
    const wording = answer.text;
    // The contract leaves both out of a text without missing words.
    const { gaps: bodyGaps = [], otherGaps = [] } = wording;
    const body = { text: wording.text, gaps: bodyGaps };
    const window = windowBoundText({
      ...(textCursor === undefined ? {} : { cursor: textCursor }),
      limit: servedWindowSize(body, LIMITS.legislationProvisionTextChars),
      subject: JSON.stringify([eli, anchor, String(item.documentId)]),
      text: wording.text,
    });
    return window.type === "invalid-cursor"
      ? { type: "invalid-cursor" as const }
      : {
          type: "item" as const,
          item: {
            ...version,
            ...inlineScriptWarning(wording),
            ...servedProvisionWindow({
              firstWindow: textCursor === undefined,
              reading: {
                body,
                otherGaps,
                governing: wording.governingText.map(
                  ({ gaps = [], text, ...unit }) => ({
                    ...unit,
                    body: { gaps, text },
                  }),
                ),
              },
              window,
            }),
            ...(textCursor === undefined &&
            wording.governingTextTruncated === true
              ? { governingTextTruncated: true as const }
              : {}),
            truncated: window.truncated,
            nextTextCursor: window.nextTextCursor,
            status: PROVISION_STATUS.found,
          },
        };
  });
  const readableItems = items.filter(
    (item) => item.type === "item" && "text" in item.item,
  );
  if (textCursor !== undefined && readableItems.length === 0) {
    return invalidCursorError("read_provision_history", textCursor);
  }

  return toolDataResult(
    projectionPayload(READ_PROVISION_HISTORY_PROJECTION, {
      anchor,
      eli,
      items: (textCursor === undefined ? items : readableItems).map((item) =>
        item.type === "item"
          ? item.item
          : panic("Invalid text cursor was not returned"),
      ),
      nextCursor: page.nextCursor,
    }),
  );
};

export const LEGISLATION_TOOL_HANDLERS = {
  search_legislation: handleSearchLegislationTool,
  read_statute: handleReadStatuteTool,
  read_statute_provisions: handleReadStatuteProvisionsTool,
  read_provision_history: handleReadProvisionHistoryTool,
} satisfies Record<LegislationToolName, McpToolHandler>;

export const LEGISLATION_TOOL_SET = defineMcpToolSet(
  LEGISLATION_TOOL_DEFINITIONS,
  LEGISLATION_TOOL_HANDLERS,
  {
    search_legislation: defineChatProjectionMcpToolOutput(
      SEARCH_LEGISLATION_PROJECTION,
    ),
    read_statute: defineChatProjectionMcpToolOutput(READ_STATUTE_PROJECTION),
    read_statute_provisions: defineChatProjectionMcpToolOutput(
      READ_STATUTE_PROVISIONS_PROJECTION,
    ),
    read_provision_history: defineChatProjectionMcpToolOutput(
      READ_PROVISION_HISTORY_PROJECTION,
    ),
  },
);
