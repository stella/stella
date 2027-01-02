import { panic, Result } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { deepStrictEqual } from "node:assert/strict";
import * as v from "valibot";

import {
  AGENT_INPUT_NORMALIZATION_KEY,
  AGENT_INPUT_NORMALIZATION_KIND,
  agentInputNormalizationGuidance,
  agentInputNormalizationMetadata,
  COUNTRY_INPUT_MAX_CHARS,
} from "@stll/agent-input";
import {
  BUSINESS_REGISTRY_SEARCH_CAPABILITIES,
  CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
} from "@stll/api-contract";
import {
  DECISION_BODY_TEXT_SOURCE,
  type DecisionBodySource,
} from "@stll/api-contract/case-law-body-source";
import type { CaseLawCourtYear } from "@stll/api-contract/case-law-court-year";
import { DECISION_READ_RESOLUTION } from "@stll/api-contract/case-law-decision-resolution";
import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { PUBLIC_CASE_LAW_COUNTRIES } from "@stll/api-contract/case-law-launch-readiness";
import type { PublisherMetadataConflict } from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import type { DecisionTextIncompleteReason } from "@stll/api-contract/case-law-text-field";
import { DECISION_TEXT_INCOMPLETE_REASONS } from "@stll/api-contract/case-law-text-field";
import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import {
  LEGISLATION_DOCUMENT_STATUSES,
  type LegislationDocumentStatus,
} from "@stll/api-contract/legislation-status";
import {
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  PPTX_MIME_TYPE,
  XLSX_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import {
  PUBLIC_COUNTRY_CAPABILITIES,
  publicCountryUnavailable,
} from "@stll/api-contract/public-country-capability";
import {
  CASE_LAW_SEARCH_FACET_NAMES,
  countedSearchTotal,
  DEFAULT_SEARCH_SORT,
  FACET_COUNT_TYPE,
  LEGISLATION_SEARCH_MATCH_TYPES,
  SEARCH_PAGE_REACH,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
  SEARCH_SORTS,
  SEARCH_TOTAL_NOT_COUNTED,
  SEARCH_TOTAL_TYPE,
} from "@stll/api-contract/search";
import type {
  SearchPageReach,
  SearchPaginationOutcome,
  ToolSearchPaginationOutcome,
} from "@stll/api-contract/search";
import { WORKSPACE_STATUS } from "@stll/api-contract/workspace-status";
import {
  CZ_INSOLVENCY_SOURCE,
  CZ_VAT_RELIABILITY_SOURCE,
  EntityCheckInputError,
} from "@stll/business-registries/entity-checks";
import type {
  EntityCheckResult,
  runEntityCheck as runEntityCheckForTest,
} from "@stll/business-registries/entity-checks";
import { ZipArchive } from "@stll/docx-core/zip";
import { parseCaseLawDecisionAst } from "@stll/legal-ast/case-law-reader";
import {
  DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
  DECISION_IDENTIFIER_TYPES,
  shownDecisionIdentifiers,
} from "@stll/legal-ast/decision-identifier";
import type { Block } from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER, OBJECT_SIGN } from "@stll/legal-ast/inline";
import type { InlineTextGap } from "@stll/legal-ast/inline";
import { textGapInline } from "@stll/legal-ast/text-gap";
import { NO_EXPANSION_DICTIONARY_IDENTITY } from "@stll/legal-morphology/dictionary";
import { RUNTIME_MODE } from "@stll/runtime-mode";
import { createTestState } from "@stll/test-state";
import { slugify } from "@stll/text-normalize";

import type { SafeDb } from "@/api/db/safe-db";
import {
  entities,
  WORK_OBLIGATION_STATUS,
  workObligations,
} from "@/api/db/schema";
import { env } from "@/api/env";
import { envBase } from "@/api/env-base";
import * as auditLogQuery from "@/api/handlers/audit-logs/query";
import type { DecisionCitationDigest } from "@/api/handlers/case-law/decisions/citation-digest";
import type { RankedRelatedDecision } from "@/api/handlers/case-law/decisions/citation-graph";
import {
  searchCorpusIndexDecisions,
  type searchDecisionsHandler,
} from "@/api/handlers/case-law/decisions/search";
import * as searchInterpretation from "@/api/handlers/case-law/decisions/search-interpretation";
import { coverageResponseSchema } from "@/api/handlers/case-law/public-response-schemas";
import * as contactsListQuery from "@/api/handlers/contacts/list-query";
import type { StatuteAmendmentPage } from "@/api/handlers/legislation/reader-response";
import type { searchLegislationHandler } from "@/api/handlers/legislation/search";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import { courtProceedingInput } from "@/api/lib/business-registries/court-proceedings";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import type { executeRegistryLookup } from "@/api/lib/business-registries/dispatch";
import type {
  runSanctionsCheck as runSanctionsCheckForTest,
  SanctionsCheckResult,
} from "@/api/lib/business-registries/sanctions-check";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import {
  CITATION_READ_DIRECTIONS,
  CITATION_TREATMENTS,
} from "@/api/lib/case-law/citation-vocabulary";
import { DECISION_DATE_OBSERVATION_METADATA_KEY } from "@/api/lib/case-law/decision-date-observation-metadata";
import type { readDecisionReviews } from "@/api/lib/case-law/decision-reviews";
import { readDecisionTextMetadata } from "@/api/lib/case-law/decision-text";
import { functionWordsWarning } from "@/api/lib/case-law/search-warnings";
import { SEARCH_CASE_LAW_PROJECTION } from "@/api/lib/chat/case-law-result-projections";
import { READ_PROVISION_HISTORY_PROJECTION } from "@/api/lib/chat/legislation-result-projections";
import {
  deriveRefMediationEntry,
  projectForChat,
} from "@/api/lib/chat/projection-schema";
import {
  CASE_LAW_COVERAGE_PROJECTION,
  READ_STATUTE_PROJECTION,
  RELEASED_DECISION_PROJECTION,
} from "@/api/lib/chat/projections";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { encryptContent } from "@/api/lib/content-encryption";
import type { EncryptedContent } from "@/api/lib/content-encryption";
import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import { activeStatementCeiling } from "@/api/lib/db/statement-ceiling";
import { readPresent } from "@/api/lib/errors/read-outcome";
import { DatabaseError, TimeoutError } from "@/api/lib/errors/tagged-errors";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
  SEARCH_MEMORY_TOOL_NAME,
} from "@/api/lib/feature-access/registry";
import { describeFileDelivery } from "@/api/lib/file-delivery/delivery";
import { FILE_DELIVERY_TEXT_MAX_BYTES } from "@/api/lib/file-delivery/text";
import { createFileKey } from "@/api/lib/file-key";
import { CorpusServingGenerationAbsentError } from "@/api/lib/legal-search/corpus-index-generation-store";
import {
  corpusIndexGroupContractForJurisdiction,
  corpusIndexReadTarget,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import type {
  ServingCorpusIndexTarget,
  ServingCorpusIndexTargetError,
} from "@/api/lib/legal-search/corpus-index-group-enrollment-store";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import { readCorpusSearchFacets } from "@/api/lib/legal-search/corpus-index-search-facets";
import { corpusQueryVariantCursorTarget } from "@/api/lib/legal-search/corpus-query-variant-policy";
import { corpusRankingCursorTarget } from "@/api/lib/legal-search/corpus-ranking-policy";
import {
  CORPUS_SEARCH_CURSOR_MAX_LENGTH,
  CORPUS_SEARCH_CURSOR_WITH_GROUPS_MAX_LENGTH,
  CORPUS_SEARCH_CURSOR_WITH_PHASE_MAX_LENGTH,
  corpusSearchGroupToken,
  encodeCorpusSearchCursor,
} from "@/api/lib/legal-search/corpus-search-cursor";
import { provisionMiss } from "@/api/lib/legal-search/legal-answer-basis";
import type { LegalMiss } from "@/api/lib/legal-search/legal-answer-basis";
import { resolveLegislationAmendmentEffect } from "@/api/lib/legal-search/legislation-amendment-observations";
import { AMENDMENTS_NOT_TRACKED } from "@/api/lib/legal-search/legislation-amendments";
import type {
  LegislationAmendmentChannelObservation,
  LegislationAmendmentRelation,
} from "@/api/lib/legal-search/legislation-ingestion-types";
import { buildProvisionPreview } from "@/api/lib/legal-search/legislation-provision-preview";
import type {
  readVersionBlocks,
  VersionStructure,
} from "@/api/lib/legal-search/legislation-version-blocks";
import { PUBLIC_READ_TIMEOUT_CODE } from "@/api/lib/legal-search/public-read-timeout";
import type { LegalSearchDefaultProjection } from "@/api/lib/legal-search/search-projection";
import { statuteTermFields } from "@/api/lib/legal-search/statute-defined-terms";
import { LIMITS } from "@/api/lib/limits";
import {
  remainingRequestBudgetMs,
  requestBudgetExpiry,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";
import {
  type LogRecord,
  resetLogSinkForTesting,
  setLogSinkForTesting,
} from "@/api/lib/observability/logger";
import { currentReadWork } from "@/api/lib/observability/request-work";
import { encodePaginationCursor } from "@/api/lib/pagination";
import { toolSearchOutcome } from "@/api/lib/search/pagination-outcome-projection";
import type { SearchHit, SearchResult } from "@/api/lib/search/types";
import * as actionCostContext from "@/api/lib/usage/action-costs/context";
import type { withTimeout } from "@/api/lib/with-timeout";
import {
  INFO_SOUD_LOOKUP_ARGS,
  infoSoudReplayBody,
  replayInfoSoudClient,
} from "@/api/mcp/__fixtures__/external-source/infosoud-replay";
import { windowBoundText } from "@/api/mcp/bound-text-window";
import {
  CITATION_READ_DETAIL,
  CITATION_READ_DETAILS,
} from "@/api/mcp/case-law-citations-input";
import { decisionTextVersion } from "@/api/mcp/case-law-decision-read";
import { CASE_LAW_SEARCH_CURSOR_MAX_LENGTH } from "@/api/mcp/case-law-search-input";
import { COMPAT_SEARCH_CURSOR_MAX_LENGTH } from "@/api/mcp/compat-shared";
import { MCP_MODES } from "@/api/mcp/constants";
import { resolveMcpToolOutputContract } from "@/api/mcp/gateway/list-tools";
import { normalizeObjectInputAtBoundary } from "@/api/mcp/input-normalization";
import {
  READ_LIBRARY_SECTION_TOOL_NAME,
  SEARCH_LIBRARY_TOOL_NAME,
} from "@/api/mcp/library-tools";
import {
  deriveContactDisplayName,
  MATTER_TOOL_SET,
} from "@/api/mcp/matter-tools";
import type { ReadCaseLawDecisionSuccess } from "@/api/mcp/public-law-handlers";
import { getMcpResourceModeConfig } from "@/api/mcp/resource-policy-contract";
import { DEFAULT_MCP_CLI_ANNOTATIONS } from "@/api/mcp/static-cli-metadata";
import {
  DEFAULT_MCP_TOOL_DEFINITIONS,
  listStaticMcpToolDefinitions,
} from "@/api/mcp/static-tool-definitions";
import {
  READ_DECISION_BATCH_MAX_TEXT_CHARS,
  READ_DECISION_FULL_MAX_TEXT_CHARS,
} from "@/api/mcp/stella-tools";
import { mcpToolLatencyBudgetMs } from "@/api/mcp/tool-latency-budgets";
import { MCP_CONTENT_MAX_CHARS } from "@/api/mcp/tool-utils";
import {
  findUndeclaredArguments,
  getMcpToolDefinition,
  getMcpToolRequiredScopesHint,
  handleMcpToolCall as dispatchMcpToolCall,
  isDocumentsMcpCapabilityAllowed,
  listMcpTools,
  type McpCallToolName,
  type McpToolCall,
  type McpToolCallInput,
} from "@/api/mcp/tools";
import {
  docxWindowTextCache,
  extractedWindowTextCache,
} from "@/api/mcp/window-read-cache";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";
import {
  BUSINESS_CORPORATIONS_ACT_ELI,
  BUSINESS_CORPORATIONS_ACT_EXCERPT_BLOCKS,
} from "@/api/tests/fixtures/business-corporations-act-excerpt";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import {
  CASE_LAW_COVERAGE_EXPECTED,
  CASE_LAW_COVERAGE_FIXTURE,
} from "@/api/tests/helpers/case-law-coverage-fixture";
import { answeredCaseLawSearchPage } from "@/api/tests/helpers/case-law-search-page";
import { CORPUS_SCAN_ENDS } from "@/api/tests/helpers/corpus-scan-ends";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import { heldDecisionReadState } from "@/api/tests/helpers/held-decision-read";
import { MARKED_DOCX_TEXT } from "@/api/tests/helpers/marked-docx-text";
import {
  mcpToolHandler,
  uncheckedMcpToolName,
} from "@/api/tests/helpers/mcp-tool-args";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import type { RecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import type {
  SearchHandlerFixture,
  SearchHandlerPage,
} from "@/api/tests/helpers/search-handler-fixture";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  scopedDbDouble,
  transactionDouble,
} from "@/api/tests/helpers/test-transaction";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import {
  compileWireSchema,
  createWireSchemaValidator,
} from "@/api/tests/helpers/wire-json-schema";
import {
  createScopedDbMock,
  createSelectQueryMock,
  findNoDocumentProcessingRun,
  toSafeDbMock,
} from "@/api/tests/scoped-db-mock";

import {
  buildRenderPlan as buildCliRenderPlan,
  renderPlanExitCode as cliRenderPlanExitCode,
  renderResult as renderCliResult,
} from "../../../../packages/cli/src/output.ts";
import { parsePayload as parseCliPayload } from "../../../../packages/cli/src/run-leaf-command.ts";

const testState = createTestState({ file: import.meta.path, config: env });

beforeEach(() => {
  anonymizeTextFieldsMock.mockReset();
  listCaseLawProvisionDecisionsMock.mockReset();
  listStatuteVersionsHandlerMock.mockReset();
  loadAllowlistByWorkspaceMock.mockClear();
  loadGazetteerByWorkspaceMock.mockClear();
  readCaseLawProvisionScopeMock.mockReset();
  readCaseLawServingTargetMock.mockReset();
  readContactExecute.mockReset();
  readContentAcrossMattersExecute.mockReset();
  readDecisionHandlerMock.mockReset();
  readGatedDecisionCitationDigestMock.mockReset();
  readGatedDecisionCitationsMock.mockReset();
  readGatedDecisionMock.mockReset();
  readLegislationProvisionVersionsMock.mockReset();
  readOverviewHandlerMock.mockReset();
  readProvisionHistoryHandlerMock.mockReset();
  readProvisionWorkLinkedMock.mockReset();
  readPublicLegislationHandlerMock.mockReset();
  readVersionBlocksMock.mockReset();
  readWorkspaceContactsHandlerMock.mockReset();
  readWorkspaceHandlerMock.mockReset();
  readWorkspaceMembersHandlerMock.mockReset();
  resolveStatuteExpressionMock.mockReset();
  resolveStatuteWorkVersionMock.mockReset();
  searchAcrossMattersExecute.mockReset();
  searchDecisionsHandlerMock.mockReset();
  searchLegislationHandlerMock.mockReset();
  searchProviderSearchMock.mockClear();
  withRedistributableSubjectMock.mockReset();
  withTimeoutMock.mockReset();
  withTimeoutMock.mockImplementation(withTimeoutDefault);
});

const wireSchemaValidator = createWireSchemaValidator();

/** Tools a success of which this file read against its advertised schema. */
const outputCheckedTools = new Set<string>();

/**
 * Every call here runs the real dispatcher, which parses a result through the
 * tool's executable output source. The schema a client is shown is a
 * projection of that source, so each successful result of a tool with an
 * output contract must carry structured content, and that content is read
 * against the advertised output schema by an independent validator and must
 * exclude request receipts. A relayed third-party tool resolves no contract
 * and is exempt.
 */
const handleMcpToolCall = async <
  const TName extends McpCallToolName,
  const TArgs extends object,
>(
  call: McpToolCall<TName, TArgs>,
): ReturnType<typeof dispatchMcpToolCall> => {
  const result = await dispatchMcpToolCall<TName, TArgs>(call);
  const outputSchema = resolveMcpToolOutputContract(
    call.toolName,
    call.mode,
  )?.outputSchema;
  if (result.isError !== true && outputSchema !== undefined) {
    expect(
      JSON.stringify(result.structuredContent),
      `${call.toolName} success result includes a request receipt`,
    ).not.toContain('"requestId"');
    expect(
      result.structuredContent,
      `${call.toolName} succeeded without structured content`,
    ).toBeDefined();
    const validate = compileWireSchema(wireSchemaValidator, outputSchema);
    expect(
      validate(result.structuredContent),
      `${call.toolName} result against its advertised output schema: ${wireSchemaValidator.errorsText(validate.errors)}`,
    ).toBe(true);
    outputCheckedTools.add(call.toolName);
  }
  return result;
};

const handleMcpToolCallWithCapturedObserver = async <
  const TName extends McpCallToolName,
  const TArgs extends object,
>(
  call: McpToolCall<TName, TArgs>,
) => {
  const capture = spyOn(actionCostContext, "actionRequestObserver");
  try {
    const result = await handleMcpToolCall<TName, TArgs>(call);
    expect(capture.mock.calls.length).toBeGreaterThan(0);
    for (const args of capture.mock.calls) {
      expect(args).toEqual([
        call.context.organizationId,
        actionCostContext.ACTION_COST_CALL_KIND.corpusRequest,
      ]);
    }
    const captured = capture.mock.results.at(-1);
    if (captured?.type !== "return") {
      panic("Missing captured request observer");
    }
    return { result, observer: captured.value };
  } finally {
    capture.mockRestore();
  }
};

/**
 * Minimal DOCX with a Heading1 paragraph, a two-row table, and a body
 * paragraph, for exercising `docxToMarkdown`'s real (unmocked) conversion in
 * `read_content_across_matters`'s markdown branch.
 */
const makeDocxBytes = async (bodyText = "Signed below.") => {
  const zip = new ZipArchive();
  zip.set(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Agreement</w:t></w:r></w:p>
  <w:tbl>
    <w:tr>
      <w:tc><w:p><w:r><w:t>Party</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>Role</w:t></w:r></w:p></w:tc>
    </w:tr>
    <w:tr>
      <w:tc><w:p><w:r><w:t>Acme s.r.o.</w:t></w:r></w:p></w:tc>
      <w:tc><w:p><w:r><w:t>Seller</w:t></w:r></w:p></w:tc>
    </w:tr>
  </w:tbl>
  <w:p><w:r><w:t>${bodyText}</w:t></w:r></w:p>
</w:body></w:document>`,
  );
  zip.set(
    "[Content_Types].xml",
    `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="xml" ContentType="application/xml"/>
</Types>`,
  );
  const bytes = await zip.generate({ compression: "store" });
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  );
};

const COURT_YEAR_FIXTURE = {
  buckets: [
    {
      court: "Nejvyšší soud",
      courtName: "Nejvyšší soud",
      courtAbbreviation: "NS",
      tier: "supreme",
      year: 2024,
      count: 1,
      citationSum: null,
      treatment: null,
    },
  ],
  truncated: false,
} as const satisfies CaseLawCourtYear;

const ORGANIZATION_ID = toSafeId<"organization">("org_1");

/**
 * Id fixtures. Every id that reaches a Postgres `uuid` column is validated as
 * a UUID by the tool input schemas, so the fixtures are uuid-shaped and each
 * one is spelled once: the mocked context, the mocked rows, the tool arguments
 * and the expectations all read the same constant.
 */
const WORKSPACE_ID = "00000000-0000-4000-8000-0000000a0001";
const WORKSPACE_ID_2 = "00000000-0000-4000-8000-0000000a0002";
const WORKSPACE_ID_3 = "00000000-0000-4000-8000-0000000a0003";
const CONTACT_ID = "00000000-0000-4000-8000-0000000c0001";
const DECISION_ID = "00000000-0000-4000-8000-0000000d0001";
const CITING_DECISION_ID = "00000000-0000-4000-8000-0000000d0002";
/** A consolidated statute and an older consolidation of the same work. */
const STATUTE_ID = "00000000-0000-4000-8000-000000021001";
const STATUTE_PRIOR_ID = "00000000-0000-4000-8000-000000021002";
const STATUTE_UNREADABLE_ID = "00000000-0000-4000-8000-000000021009";
const STATUTE_ELI = "https://www.e-sbirka.cz/eli/cz/sb/2012/89";
const STATUTE_TITLE = "89/2012 Sb., obcansky zakonik";
const PROVISION_ANCHOR = "par_1729";
/** A document entity, used where a tool is handed one in place of a task. */
const DOCUMENT_ENTITY_ID = "00000000-0000-4000-8000-0000000e0d01";
const FOLDER_ENTITY_ID = "00000000-0000-4000-8000-0000000e0f01";
const ENTITY_LINK_ID = "00000000-0000-4000-8000-0000000b0001";
const FILE_PROPERTY_ID = "00000000-0000-4000-8000-0000000f0001";
const TEXT_PROPERTY_ID = "00000000-0000-4000-8000-0000000f0002";
const TIME_ENTRY_ID = "00000000-0000-4000-8000-000000010001";
const BASE_VERSION_ID = "00000000-0000-4000-8000-000000090001";

/**
 * The object store the tools really read through: `startFakeS3` points
 * `lib/s3` at an in-process S3, so the key derivation, the presigned read and
 * the DOCX conversion are all part of what these tests prove. A DOCX branch
 * seeds the one key it expects to be read; a test that must not reach the
 * store asserts on `fake.requests` instead.
 */
let fake: FakeS3;

/** Object reads that reached the store, in order. */
const objectReadKeys = (): string[] =>
  fake.requests.filter(({ method }) => method === "GET").map(({ key }) => key);

const docxKey = (fileId: string, workspaceId = WORKSPACE_ID): string =>
  createFileKey({
    organizationId: ORGANIZATION_ID,
    workspaceId: toSafeId<"workspace">(workspaceId),
    fileId,
    mimeType: DOCX_MIME_TYPE,
  });

/** Put the DOCX fixture where the tool will look for that file's bytes. */
const seedDocxFile = async (fileId: string, workspaceId = WORKSPACE_ID) => {
  fake.put(
    envBase.S3_BUCKET,
    docxKey(fileId, workspaceId),
    new Uint8Array(await makeDocxBytes()),
    DOCX_MIME_TYPE,
  );
};

// Default passthrough: just await the wrapped operation, so every existing
// test exercises the real S3-read-and-convert logic unchanged. Individual
// tests override this with `mockImplementationOnce` to simulate the
// operation timing out, without an actual wall-clock wait.
const withTimeoutDefault = async (operation: () => Promise<unknown>) =>
  await operation();
const withTimeoutMock = mock(withTimeoutDefault);
const withTimeoutDependency = asTestRaw<typeof withTimeout>(withTimeoutMock);

const anonymizeTextFieldsMock = mock();
/** Empty catalogs, one entry per requested id, like the real loaders. */
const emptyCatalogsByWorkspace = async ({
  workspaceIds,
}: {
  workspaceIds: readonly string[];
}) =>
  await Promise.resolve(
    new Map(workspaceIds.map((workspaceId) => [workspaceId, []])),
  );
const loadGazetteerByWorkspaceMock = mock(emptyCatalogsByWorkspace);
const loadAllowlistByWorkspaceMock = mock(emptyCatalogsByWorkspace);
const searchAcrossMattersExecute = mock();
const readContentAcrossMattersExecute = mock();
const readContactExecute = mock();
type MockSearchHit = {
  entityId: string;
  headline?: string | null;
  kind?: SearchHit["kind"];
  name: string;
  workspaceId: string;
  workspaceName?: string;
};
const searchProviderSearchMock = mock(
  async (input: { limit: number; query: string }): Promise<SearchResult> => {
    const result: unknown = await searchAcrossMattersExecute(
      {
        limit: input.limit,
        query: input.query,
      },
      {
        messages: [],
        toolCallId: "mcp",
      },
    );
    const hits: MockSearchHit[] =
      typeof result === "object" &&
      result !== null &&
      "hits" in result &&
      Array.isArray(result.hits)
        ? result.hits
        : [];

    return {
      facets: { kind: [], workspace: [] },
      totalCount:
        typeof result === "object" &&
        result !== null &&
        "totalCount" in result &&
        typeof result.totalCount === "number"
          ? result.totalCount
          : hits.length,
      hits: hits.map((hit) => ({
        entityId: toSafeId<"entity">(hit.entityId),
        workspaceId: toSafeId<"workspace">(hit.workspaceId),
        workspaceName: hit.workspaceName ?? "Matter Alpha",
        title: hit.name,
        kind: hit.kind ?? "document",
        headline: hit.headline ?? null,
        updatedAt: "2026-01-01T00:00:00.000Z",
      })),
      nextCursor: null,
    };
  },
);
const searchDecisionsHandlerMock =
  mock<
    SearchHandlerFixture<
      typeof searchDecisionsHandler<LegalSearchDefaultProjection>
    >
  >();
const listCaseLawProvisionDecisionsMock = mock();
const readCaseLawProvisionScopeMock = mock();
const readCaseLawServingTargetMock =
  mock<
    (
      country: string,
    ) => Promise<
      Result<ServingCorpusIndexTarget, ServingCorpusIndexTargetError>
    >
  >();
/** The generation serving Czech decisions where they carry provision keys. */
const czeServingTarget = (): ServingCorpusIndexTarget => {
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v11;
  const { indexGroup } = corpusIndexGroupContractForJurisdiction(
    manifest,
    "CZE",
  );
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: "CZE",
    attestedGroups: new Set([indexGroup]),
    enrolledGroups: new Set([indexGroup]),
  });
  if (resolution.type !== "ready") {
    return panic("Expected the Czech group to be ready");
  }
  return {
    ...resolution.target,
    manifest,
    serving: {
      family: "case_law",
      generation: manifest.generation,
      cluster: manifest.cluster,
    },
  };
};
const readProvisionWorkLinkedMock = mock();
const searchLegislationHandlerMock =
  mock<
    SearchHandlerFixture<
      typeof searchLegislationHandler<LegalSearchDefaultProjection>
    >
  >();
/** A case-law page as the search handler answers it. */
type DecisionPage = SearchHandlerPage<
  typeof searchDecisionsHandler<LegalSearchDefaultProjection>
>;
type DecisionHit = DecisionPage["hits"][number];
type DecisionYearBuckets = NonNullable<DecisionPage["facets"]>["year"];
const missingBasis = {
  read: "wordings",
  scope: "CZ/2012/89",
  asOf: "1990-01-01",
  completeness: "complete",
} as const;
const resolveStatuteExpressionMock = mock();
const resolveStatuteWorkVersionMock = mock();
const readPublicLegislationHandlerMock = mock();
const listStatuteVersionsHandlerMock = mock();
const readProvisionHistoryHandlerMock = mock();
const readLegislationProvisionVersionsMock = mock();
const readVersionBlocksMock = mock<typeof readVersionBlocks>();

/** A structure read that found these blocks. */
const structureOf = (blocks: unknown): VersionStructure => ({
  type: "blocks",
  blocks: asTestRaw<readonly Block[]>(blocks),
});
const readGatedDecisionCitationsMock = mock();
const readGatedDecisionCitationDigestMock = mock();
const readDecisionHandlerMock = mock();
/** The gate-and-read the tool calls; null is a denied or missing subject. */
const readGatedDecisionMock = mock();
/** The subject gate: passes whatever id it is given as redistributable. */
const withRedistributableSubjectMock = mock();
const APP_BASE_URL = env.FRONTEND_URL.replace(/\/$/u, "");

const readWorkspaceHandlerMock = mock();
const readOverviewHandlerMock = mock();
const readWorkspaceContactsHandlerMock = mock();
const readWorkspaceMembersHandlerMock = mock();

/** The parts of a search_case_law payload the merge tests read. */
const searchCaseLawPayloadSchema = v.object({
  results: v.array(
    v.object({
      decisionId: v.string(),
      match: v.string(),
      snippet: v.nullish(v.string()),
    }),
  ),
  searches: v.array(
    v.object({
      warnings: v.array(v.object({ code: v.string(), message: v.string() })),
    }),
  ),
});

const parseToolPayload = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
) => {
  const item = result.content.at(0);
  expect(item?.type).toBe("text");

  if (!item || item.type !== "text") {
    throw new Error("Expected a text MCP response");
  }

  return JSON.parse(item.text) as unknown;
};

// The structured error envelope is a JSON `{"error":{code,message,hint?,...}}`
// text content with isError set. Assert both the flag and the parsed shape.
const expectErrorEnvelope = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
  expected: {
    code: string;
    message: string;
    hint?: string;
    retryable?: boolean;
    legalAnswer?: LegalMiss;
  },
) => {
  expect(result.isError).toBe(true);
  expect(parseToolPayload(result)).toEqual({ error: expected });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The parsed `error` object of a structured `{ error: { code, message,
// issues? } }` envelope. Throws if the result is not a structured envelope.
const validationEnvelope = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
): Record<string, unknown> => {
  expect(result.isError).toBe(true);
  const payload = parseToolPayload(result);
  if (!isRecord(payload) || !isRecord(payload["error"])) {
    throw new Error("expected a structured error envelope");
  }
  return payload["error"];
};

// Assert a `validation_error` envelope carrying the given human message. The
// structured `issues` are asserted separately in the tests where their
// dot-paths are the point.
const expectValidationMessage = (
  result: Awaited<ReturnType<typeof handleMcpToolCall>>,
  message: string,
): void => {
  const error = validationEnvelope(result);
  expect(error["code"]).toBe("validation_error");
  expect(error["message"]).toBe(message);
};

const featureDisabledHint = (feature: string): string =>
  `This deployment has ${feature} turned off; a server operator enables it by setting ${feature}=true. It cannot be enabled from the client.`;

/** A decision at the far end of a citation, as the citation graph names it. */
const createRelatedDecision = (
  id: string,
  caseNumber: string,
  overrides: Partial<RankedRelatedDecision> = {},
): RankedRelatedDecision => ({
  id: toSafeId<"caseLawDecision">(id),
  caseNumber,
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  citationAuthority: 0,
  country: "CZE",
  court: "Nejvyšší soud",
  courtAbbreviation: "NS",
  sourceUrl: null,
  decisionDate: "2025-01-15",
  decisionType: "rozsudek",
  ecli: null,
  language: "cs",
  languageAlternates: [],
  slug: `ns-${slugify(caseNumber, { charset: "ascii", fallback: "", maxLength: Number.MAX_SAFE_INTEGER, separator: "-" })}`,
  ...overrides,
});

const createCitationRow = (
  citationText: string,
  decision: RankedRelatedDecision | null,
): DecisionCitationDigest["cites"][number] => ({
  id: toSafeId<"caseLawCitation">(`c_${citationText}`),
  citationText,
  textWithheldReason: null,
  sectionIndex: null,
  doctrine: "unread",
  treatment: "unclassified",
  decision,
});

const noCitations = () => ({
  negative: 0,
  neutral: 0,
  positive: 0,
  supportive: 0,
  mixed: 0,
  unclassified: 0,
});

/** The citation summary's read: one citing decision, one unresolved citation. */
const createCitationDigest = (
  overrides: Partial<DecisionCitationDigest> = {},
): DecisionCitationDigest => ({
  doctrineSummary: { status: "unavailable" },
  summary: {
    incoming: { ...noCitations(), positive: 1 },
    outgoing: { ...noCitations(), unclassified: 1 },
    precision: {
      status: "bounded",
      capped: { incoming: false, outgoing: false },
    },
    incomingTracking: "partly_tracked",
    outgoingTracking: "partly_tracked",
    incomingByYear: [],
  },
  topCiting: {
    precision: "exact",
    items: [createRelatedDecision(CITING_DECISION_ID, "31 Cdo 2/2025")],
  },
  cites: [createCitationRow("29 Odo 1/2001", null)],
  citesMore: false,
  ...overrides,
});

const createReadDecisionResult = () => ({
  textIncompleteReason: null,
  textWithheldReason: null,
  extractionWarnings: [],
  analysis: null,
  caseNumber: "29 Cdo 123/2024",
  caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  citationCount: 2,
  appealReviews: noDecisionReviewFound(),
  identifiers: [
    { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "29 Cdo 123/2024" },
  ],
  identifiersOmitted: 0,
  citationsFrom: [
    {
      citationText: "29 Odo 1/2001",
      citedDecisionId: null,
      id: "c_1",
      sectionIndex: null,
    },
  ],
  citationsTo: [
    {
      citationText: "31 Cdo 2/2025",
      citingDecisionId: DECISION_ID,
      id: "c_2",
      sectionIndex: null,
    },
  ],
  citationsNextCursor: null,
  caseFile: { items: [], nextCursor: null, limit: 50 },
  country: "CZE",
  court: "Nejvyšší soud",
  courtAbbreviation: "NS",
  decisionDate: new Date("2024-02-01T00:00:00.000Z"),
  decisionType: "judgment",
  documentAst: {
    blocks: [
      {
        anchorId: "a-1",
        id: "b-1",
        inlines: [],
        level: 1,
        plainText: "29 Cdo 123/2024",
        type: "heading",
      },
      {
        anchorId: "a-2",
        id: "b-2",
        inlines: [],
        plainText: "The court dismissed the appeal.",
        type: "paragraph",
      },
    ],
    metadata: {
      caseNumber: "29 Cdo 123/2024",
      court: "Nejvyšší soud",
      decisionDate: "2024-02-01",
      decisionType: "judgment",
      ecli: null,
      keywords: [],
      statutes: [],
    },
    source: {
      documentId: "doc-1",
      printUrl: "https://example.test/print",
      system: "test",
      webUrl: "https://example.test/web",
    },
    version: 1,
  },
  documentUrl: "https://example.test/document.pdf",
  ecli: null,
  fulltext: null,
  id: DECISION_ID,
  language: "cs",
  ...readDecisionTextMetadata({ panel: "29 Cdo" }),
  resolution: { type: DECISION_READ_RESOLUTION.DIRECT },
  slug: "stable-official-slug",
  source: {
    adapterKey: "cz-ns",
    id: "src_1",
    name: "Nejvyšší soud",
  },
  aiUse: { text: true, publisherFields: true },
  sourceUrl: "https://example.test/decision",
  sourceAttributionUrl: "https://example.test/decision",
  bodySource: { textSource: DECISION_BODY_TEXT_SOURCE.HOST },
});

/**
 * One provision's heading and body, plus a body long enough that the statute
 * read has to window it: the cursor contract is only exercised by text that
 * exceeds one window.
 */
const LONG_PROVISION_BODY = "a".repeat(8500);

const createStatuteBlocks = () => [
  {
    anchorId: PROVISION_ANCHOR,
    id: "b-1",
    inlines: [{ type: "text", text: "\u00a7 1729" }],
    level: 3,
    plainText: "\u00a7 1729",
    type: "heading",
  },
  {
    anchorId: `${PROVISION_ANCHOR}-odst_1`,
    id: "b-2",
    inlines: [{ type: "text", text: LONG_PROVISION_BODY }],
    plainText: LONG_PROVISION_BODY,
    type: "paragraph",
  },
];

/** The statute AST as the corpus stores it (the shared legal-AST schema). */
const createStatuteAst = () => ({
  blocks: createStatuteBlocks(),
  metadata: {
    caseNumber: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    ecli: null,
    keywords: [],
    statutes: [],
  },
  source: { documentId: "", printUrl: "", system: "test", webUrl: "" },
  version: 1,
});

const LEGACY_SCRIPT_WARNING =
  "powers and indices may be missing in this text; check the official text";

/** One consolidation as the public statute read projects it. */
const createStatuteReadResult = ({
  allowsDerivedAi = true,
}: { allowsDerivedAi?: boolean } = {}) => ({
  wordingCheck: "dated_wording",
  pendingChanges: AMENDMENTS_NOT_TRACKED,
  allowsDerivedAi,
  citedBy: {
    status: "counted" as const,
    count: 0,
    tracking: "partly_tracked" as const,
  },
  country: "CZE",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  documentAst: createStatuteAst(),
  documentType: "act",
  documentUrl: null,
  effectiveDate: "2014-01-01",
  eli: STATUTE_ELI,
  fulltext: null,
  id: STATUTE_ID,
  language: "cs",
  sections: null,
  slug: "89-2012-sb-obcansky-zakonik",
  sourceUrl: "https://example.test/89-2012",
  status: "in_force",
  title: STATUTE_TITLE,
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  versionValidFrom: "2014-01-01",
  versionValidTo: null,
  ...EFFECTIVE_LABEL,
});

/** What every stored version in these fixtures is: an effective consolidation. */
const EFFECTIVE_LABEL = {
  expressionKind: "consolidation",
  windowDisposition: "effective",
  windowDispositionBasis: null,
} as const;

/**
 * The same consolidation behind a provision read. Its publisher states no
 * status, which a `found` provision must still say.
 */
const PROVISION_LABEL = {
  ...EFFECTIVE_LABEL,
  documentStatus: "unknown",
} as const;

const createStatuteVersionsPage = () => ({
  items: [
    {
      id: STATUTE_ID,
      status: "unknown",
      versionValidFrom: "2014-01-01",
      versionValidTo: null,
      amendedBy: AMENDMENTS_NOT_TRACKED,
      ...EFFECTIVE_LABEL,
    },
    {
      id: STATUTE_PRIOR_ID,
      status: "historical",
      versionValidFrom: "2012-03-22",
      versionValidTo: "2013-12-31",
      amendedBy: AMENDMENTS_NOT_TRACKED,
      ...EFFECTIVE_LABEL,
    },
  ],
  nextCursor: null,
});

const createProvisionVersionRow = ({
  allowsDerivedAi = true,
  country = "CZE",
  eli = STATUTE_ELI,
  id = STATUTE_ID,
  versionValidFrom = "2014-01-01",
}: {
  allowsDerivedAi?: boolean;
  country?: string;
  eli?: string;
  id?: string;
  versionValidFrom?: string | null;
} = {}) => ({
  allowsDerivedAi,
  country,
  language: country === "SVK" ? "sk" : "cs",
  slug: "89-2012-sb-obcansky-zakonik",
  sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
  astS3Key: null,
  documentAst: createStatuteAst(),
  eli,
  id: toSafeId<"legislationDocument">(id),
  versionValidFrom,
  versionValidTo: null,
  claimCutoff: null,
  ...PROVISION_LABEL,
});

const createSelectBuilder = (rows: unknown[]) => {
  // `.where()` is terminal for most callers (awaited directly as the row array),
  // but the gateway connector query chains `.orderBy().limit()` after it. Return
  // an array that also answers those builder steps with the same rows so every
  // shape resolves identically; a bare array would make `.orderBy` undefined and
  // turn the connector load into a spurious McpGatewayLoadError.
  const terminal = Object.assign([...rows], {
    groupBy: () => terminal,
    orderBy: () => terminal,
    limit: () => terminal,
  });
  const builder = {
    from: () => builder,
    innerJoin: () => builder,
    leftJoin: () => builder,
    where: () => terminal,
  };

  return builder;
};

type ExtractedContentRow = {
  charCount: number;
  ciphertext: Buffer;
  entityId: string;
  extractedAt: Date;
  entity: {
    kind: string;
    name: string;
    workspaceId: string;
  };
  iv: Buffer;
  sourceEntityVersionId: string | null;
  sourceFieldId: string | null;
  sourceFileId: string | null;
  sourceSha256Hex: string | null;
  ocrRunId: string | null;
  unreadPages: number[] | null;
  unreadPagesExtractedAt: Date | null;
  unreadPagesReaderVersion: number | null;
  workspaceId: string;
};

type MockEqFilter = {
  eq?: unknown;
  in?: unknown[];
};

type MockEntityFindFirstInput = {
  where?: {
    id?: MockEqFilter;
    workspaceId?: MockEqFilter;
  };
};

type MockFieldContent = { type: string; [key: string]: unknown };

type MockProcessingRunQueryInput = {
  where?: {
    fieldId?: MockEqFilter;
    sourceFileId?: MockEqFilter;
    sourceSha256Hex?: MockEqFilter;
  };
  limit?: number;
};

type MockMcpTransaction = {
  selectDistinct: () => ReturnType<typeof createSelectBuilder>;
  query: {
    entities: {
      findMany: () => Promise<unknown[]>;
      findFirst: (input?: MockEntityFindFirstInput) => Promise<{
        createdAt: Date;
        kind: string;
        name: string;
        updatedAt: Date;
        workspaceId: string;
        extractedContent: {
          extractedAt: Date;
          sourceEntityVersionId: string | null;
          sourceFieldId: string | null;
          sourceFileId: string | null;
          sourceSha256Hex: string | null;
        } | null;
        versions: { id: string }[];
        currentVersion: {
          createdAt: Date;
          id: string;
          fields: {
            id: string;
            propertyId: string;
            content: MockFieldContent;
          }[];
        } | null;
      } | null>;
    };
    documentProcessingRuns: {
      findFirst: typeof findNoDocumentProcessingRun;
      findMany: (input?: MockProcessingRunQueryInput) => Promise<unknown[]>;
    };
    entityVersions: {
      findFirst: () => Promise<{ id: string } | null>;
    };
    extractedContent: {
      findFirst: () => Promise<ExtractedContentRow | null>;
      findMany: () => Promise<unknown[]>;
    };
    fields: {
      findMany: () => Promise<
        {
          content: MockFieldContent;
          id: string;
          propertyId: string;
        }[]
      >;
    };
    organizationSettings: {
      findFirst: () => Promise<{ documentProcessingMode: string }>;
    };
    searchDocuments: {
      findFirst: () => Promise<{ updatedAt: Date } | undefined>;
    };
  };
  select: () => ReturnType<typeof createSelectBuilder>;
};

/**
 * The projection ships real AES-GCM ciphertext, encrypted under the same
 * organization the request context carries, so the tools run the production
 * `decryptContent`. Tests that need different text pass their own
 * `encryptContent(ORGANIZATION_ID, ...)` envelope.
 */
const DEFAULT_EXTRACTED_TEXT = "Full document text";
const DEFAULT_EXTRACTED_CONTENT = await encryptContent(
  ORGANIZATION_ID,
  DEFAULT_EXTRACTED_TEXT,
);

const createExtractedContentRow = ({
  charCount = 321,
  encrypted = DEFAULT_EXTRACTED_CONTENT,
  entityId = "00000000-0000-4000-8000-0000000e0001",
  name = "Share Purchase Agreement",
  workspaceId = WORKSPACE_ID,
  sourceEntityVersionId = null,
  sourceFieldId = null,
  sourceFileId = null,
  sourceSha256Hex = null,
  unreadPages = null,
}: {
  charCount?: number;
  encrypted?: EncryptedContent;
  entityId?: string;
  name?: string;
  workspaceId?: string;
  sourceEntityVersionId?: string | null;
  sourceFieldId?: string | null;
  sourceFileId?: string | null;
  sourceSha256Hex?: string | null;
  unreadPages?: number[] | null;
} = {}): ExtractedContentRow => ({
  charCount,
  ciphertext: encrypted.ciphertext,
  entityId,
  extractedAt: new Date("2026-01-02T00:00:00.000Z"),
  entity: {
    kind: "document",
    name,
    workspaceId,
  },
  iv: encrypted.iv,
  sourceEntityVersionId,
  sourceFieldId,
  sourceFileId,
  sourceSha256Hex,
  ocrRunId: null,
  unreadPages,
  unreadPagesExtractedAt: new Date("2026-01-02T00:00:00.000Z"),
  unreadPagesReaderVersion: 1,
  workspaceId,
});

// Non-DOCX file stub so every pre-existing `createScopedDb` caller keeps
// exercising the plaintext fallback path unchanged.
const DEFAULT_CURRENT_VERSION_FILE_CONTENT: MockFieldContent = {
  type: "file",
  mimeType: "application/octet-stream",
};

const createScopedDb =
  (
    rows: unknown[] = [],
    extractedContentRow: ExtractedContentRow | null = null,
    // The current version's field contents, in field order. Pass a DOCX
    // `FieldContent` as the sole entry to exercise the live docx-to-markdown
    // branch, or provide provenance that selects one entry in a multi-file
    // version.
    currentVersionFields: MockFieldContent[] = [
      DEFAULT_CURRENT_VERSION_FILE_CONTENT,
    ],
    currentDocument: {
      entityId: string;
      kind: string;
      name: string;
      workspaceId: string;
    } | null = extractedContentRow
      ? {
          entityId: extractedContentRow.entityId,
          kind: extractedContentRow.entity.kind,
          name: extractedContentRow.entity.name,
          workspaceId: extractedContentRow.workspaceId,
        }
      : null,
    processingState: {
      documentProcessingMode?: "off" | "searchable-text";
      latestVersionId?: string;
      runs?: unknown[];
      searchUpdatedAt?: Date | null;
    } = {},
  ): AuthorizedMcpRequestContext["scopedDb"] =>
  async (callback) =>
    await callback(
      transactionDouble({
        query: {
          entities: {
            findMany: async () => [],
            findFirst: async ({ where }: MockEntityFindFirstInput = {}) => {
              if (!currentDocument) {
                return null;
              }

              const allowedWorkspaces = where?.workspaceId?.in;
              if (
                where?.id?.eq !== currentDocument.entityId ||
                (where.workspaceId?.eq !== undefined &&
                  where.workspaceId.eq !== currentDocument.workspaceId) ||
                (allowedWorkspaces !== undefined &&
                  !allowedWorkspaces.includes(currentDocument.workspaceId))
              ) {
                return null;
              }

              return {
                createdAt: new Date("2025-12-01T00:00:00.000Z"),
                kind: currentDocument.kind,
                name: currentDocument.name,
                updatedAt: new Date("2026-01-01T00:00:00.000Z"),
                workspaceId: currentDocument.workspaceId,
                extractedContent: extractedContentRow
                  ? {
                      extractedAt: extractedContentRow.extractedAt,
                      sourceEntityVersionId:
                        extractedContentRow.sourceEntityVersionId,
                      sourceFieldId: extractedContentRow.sourceFieldId,
                      sourceFileId: extractedContentRow.sourceFileId,
                      sourceSha256Hex: extractedContentRow.sourceSha256Hex,
                      ocrRunId: extractedContentRow.ocrRunId,
                      unreadPages: extractedContentRow.unreadPages,
                      unreadPagesExtractedAt:
                        extractedContentRow.unreadPagesExtractedAt,
                      unreadPagesReaderVersion:
                        extractedContentRow.unreadPagesReaderVersion,
                    }
                  : null,
                versions: [{ id: "entity_version_1" }],
                currentVersion: {
                  createdAt: new Date("2026-01-01T00:00:00.000Z"),
                  id: "entity_version_1",
                  fields: currentVersionFields.map((content, index) => ({
                    id: `field_${index + 1}`,
                    propertyId: `property_${index + 1}`,
                    content,
                  })),
                },
              };
            },
          },
          extractedContent: {
            findFirst: async () => extractedContentRow,
            findMany: async () =>
              extractedContentRow
                ? [
                    {
                      ...extractedContentRow,
                      entity: {
                        ...extractedContentRow.entity,
                        currentVersionId:
                          extractedContentRow.sourceEntityVersionId,
                        workspace: { status: "active" },
                        versions: [
                          {
                            id:
                              processingState.latestVersionId ??
                              "entity_version_1",
                          },
                        ],
                        currentVersion: {
                          createdAt: new Date("2026-01-01T00:00:00.000Z"),
                          deletedAt: null,
                          id: "entity_version_1",
                          fields: currentVersionFields.map(
                            (content, index) => ({
                              id: `field_${index + 1}`,
                              content,
                            }),
                          ),
                        },
                      },
                    },
                  ]
                : rows.flatMap((row) => {
                    if (
                      typeof row !== "object" ||
                      row === null ||
                      !("entityId" in row) ||
                      typeof row.entityId !== "string" ||
                      !("workspaceId" in row) ||
                      typeof row.workspaceId !== "string" ||
                      !("fieldId" in row) ||
                      typeof row.fieldId !== "string"
                    ) {
                      return [];
                    }
                    const sourceFileId = `file_${row.entityId}`;
                    const sourceSha256Hex = "a".repeat(64);
                    return [
                      {
                        ...createExtractedContentRow({
                          entityId: row.entityId,
                          workspaceId: row.workspaceId,
                          sourceEntityVersionId: "entity_version_1",
                          sourceFieldId: row.fieldId,
                          sourceFileId,
                          sourceSha256Hex,
                        }),
                        entity: {
                          name: "Document",
                          workspace: { status: "active" },
                          versions: [{ id: "entity_version_1" }],
                          currentVersion: {
                            createdAt: new Date("2026-01-01T00:00:00.000Z"),
                            deletedAt: null,
                            id: "entity_version_1",
                            fields: [
                              {
                                id: row.fieldId,
                                content: {
                                  type: "file",
                                  id: sourceFileId,
                                  sha256Hex: sourceSha256Hex,
                                },
                              },
                            ],
                          },
                        },
                      },
                    ];
                  }),
          },
          documentProcessingRuns: {
            findFirst: findNoDocumentProcessingRun,
            findMany: async (input) => {
              const filtered = (processingState.runs ?? []).filter((run) => {
                if (typeof run !== "object" || run === null) {
                  return true;
                }
                const sourceFileId =
                  "sourceFileId" in run ? run.sourceFileId : undefined;
                const sourceSha256Hex =
                  "sourceSha256Hex" in run ? run.sourceSha256Hex : undefined;
                const fieldId = "fieldId" in run ? run.fieldId : "field_1";
                return (
                  (input?.where?.fieldId?.eq === undefined ||
                    fieldId === input.where.fieldId.eq) &&
                  (input?.where?.sourceFileId?.eq === undefined ||
                    sourceFileId === input.where.sourceFileId.eq) &&
                  (input?.where?.sourceSha256Hex?.eq === undefined ||
                    sourceSha256Hex === input.where.sourceSha256Hex.eq)
                );
              });
              const selected =
                input?.limit === undefined
                  ? filtered
                  : filtered.slice(0, input.limit);
              return selected.map((run) =>
                typeof run === "object" && run !== null && !("fieldId" in run)
                  ? Object.assign(run, {
                      fieldId: input?.where?.fieldId?.eq,
                    })
                  : run,
              );
            },
          },
          entityVersions: {
            findFirst: async () => ({
              id: processingState.latestVersionId ?? "entity_version_1",
            }),
          },
          fields: {
            findMany: async () => [
              {
                content: { type: "file" },
                id: "field_1",
                propertyId: "property_1",
              },
            ],
          },
          organizationSettings: {
            findFirst: async () => ({
              documentProcessingMode:
                processingState.documentProcessingMode ?? "off",
            }),
          },
          searchDocuments: {
            findFirst: async () =>
              processingState.searchUpdatedAt === undefined ||
              processingState.searchUpdatedAt === null
                ? undefined
                : { updatedAt: processingState.searchUpdatedAt },
          },
        },
        select: () => createSelectBuilder(rows),
        selectDistinct: () => createSelectBuilder([{ id: WORKSPACE_ID }]),
      } satisfies MockMcpTransaction),
    );

const createRecordAuditEventMock = () =>
  mock<AuditRecorder>(async () => undefined);

/** The court spellings a Czech corpus stores, as the court filter reads them. */
const STORED_CZ_COURTS = [
  "Krajský soud v Brně",
  "Krajský soud v Ostravě",
  "Nejvyšší soud",
  "Nejvyšší správní soud",
  "Ústavní soud",
] as const;

const createContext = ({
  accessibleWorkspaceIds = [WORKSPACE_ID],
  archivedWorkspaceIds = [],
  recordAuditEvent = createRecordAuditEventMock(),
  scopedDb = createScopedDb(),
  testDependencies = {},
}: {
  accessibleWorkspaceIds?: string[];
  archivedWorkspaceIds?: string[];
  recordAuditEvent?: AuditRecorder;
  scopedDb?: AuthorizedMcpRequestContext["scopedDb"];
  /** Overrides merged over the suite's own seams, for the few tests that
   *  need a different answer from one of them. */
  testDependencies?: AuthorizedMcpRequestContext["testDependencies"];
} = {}): AuthorizedMcpRequestContext =>
  authorizedMcpContextForTest({
    accessibleWorkspaceIds: accessibleWorkspaceIds.map((workspaceId) =>
      toSafeId<"workspace">(workspaceId),
    ),
    accessibleWorkspaceIdSet: new Set(accessibleWorkspaceIds),
    accessibleWorkspaceStatusById: new Map(
      accessibleWorkspaceIds.map((workspaceId) => [
        workspaceId,
        archivedWorkspaceIds.includes(workspaceId) ? "archived" : "active",
      ]),
    ),
    accessibleWorkspaces: [],
    grantedScopes: [],
    memberRole: "owner",
    organizationId: toSafeId<"organization">("org_1"),
    recordAuditEvent,
    safeDb: toSafeDbMock(scopedDb),
    scopedDb,
    // The MCP transport holds a permit for every request (`context.ts`).
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    testDependencies: {
      ...testDependencies,
      anonymizeTextFields: anonymizeTextFieldsMock,
      getSearchReader: () => ({
        search: searchProviderSearchMock,
        searchContent: mock(async () => ({ hits: [], totalCount: 0 })),
      }),
      loadAnonymizationAllowlistCanonicalsByWorkspace:
        loadAllowlistByWorkspaceMock,
      loadAnonymizationGazetteerEntriesByWorkspace:
        loadGazetteerByWorkspaceMock,
      readDecisionReviews:
        testDependencies.readDecisionReviews ??
        (async ({ decisionIds }) =>
          new Map(decisionIds.map((id) => [id, noDecisionReviewFound()]))),
      readGatedDecisionCitations: readGatedDecisionCitationsMock,
      readGatedDecisionCitationDigest: readGatedDecisionCitationDigestMock,
      readGatedDecisionWithDocument: readGatedDecisionMock,
      readOverviewHandler: readOverviewHandlerMock,
      readWorkspaceContactsHandler: readWorkspaceContactsHandlerMock,
      readWorkspaceHandler: readWorkspaceHandlerMock,
      readWorkspaceMembersHandler: readWorkspaceMembersHandlerMock,
      searchDecisionsHandler: asTestRaw<typeof searchDecisionsHandler>(
        searchDecisionsHandlerMock,
      ),
      listCaseLawProvisionDecisions: listCaseLawProvisionDecisionsMock,
      readCaseLawProvisionScope: readCaseLawProvisionScopeMock,
      readCaseLawServingTarget: readCaseLawServingTargetMock,
      readProvisionWorkLinked: readProvisionWorkLinkedMock,
      readCaseLawCourtNames: async () => STORED_CZ_COURTS,
      searchLegislationHandler: asTestRaw<typeof searchLegislationHandler>(
        searchLegislationHandlerMock,
      ),
      resolveStatuteExpression: resolveStatuteExpressionMock,
      resolveStatuteWorkVersion: resolveStatuteWorkVersionMock,
      readPublicLegislationHandler: readPublicLegislationHandlerMock,
      listStatuteVersionsHandler: listStatuteVersionsHandlerMock,
      readProvisionHistoryHandler: readProvisionHistoryHandlerMock,
      readLegislationProvisionVersions: readLegislationProvisionVersionsMock,
      readVersionBlocks: readVersionBlocksMock,
      withTimeout: withTimeoutDependency,
    },
    userId: toSafeId<"user">("user_1"),
    userEmail: "standard@example.test",
  });

/**
 * The sentence the factory appends to a country description, rendered from the
 * same guidance the schema emits so this test cannot pin wording the model is
 * no longer shown.
 */
/**
 * An advertised property as the factory emits it once a kind is bound: the
 * marker dispatch reads, and the guidance appended to its description. Built
 * from the same metadata function, so these tests pin the binding and not
 * the wording.
 */
// Keeps the annotation's literal type: the widened annotation union carries
// the country branch's readonly list, which the JSON schema type refuses.
const withKind = <
  TProperty extends { description: string },
  TAnnotation extends Exclude<
    Parameters<typeof agentInputNormalizationMetadata>[0],
    { kind: typeof AGENT_INPUT_NORMALIZATION_KIND.country }
  >,
>(
  property: TProperty,
  annotation: TAnnotation,
) => ({
  ...property,
  [AGENT_INPUT_NORMALIZATION_KEY]: annotation,
  description: agentInputNormalizationMetadata(annotation, property.description)
    .description,
});

const FILTER_KIND = { kind: AGENT_INPUT_NORMALIZATION_KIND.filter } as const;
const PAGE_SIZE_KIND = {
  kind: AGENT_INPUT_NORMALIZATION_KIND.number,
  range: "clamp",
} as const;

const COUNTRY_INPUT_GUIDANCE = agentInputNormalizationGuidance({
  kind: AGENT_INPUT_NORMALIZATION_KIND.country,
  country: { spelling: "alpha-3" },
});

const createBillingContext = (
  options: Parameters<typeof createContext>[0] = {},
) => {
  const context = createContext(options);
  return {
    ...context,
    featureAccessSnapshot: enrolledTimeBillingSnapshot({
      userId: context.userId,
      organizationId: context.organizationId,
    }),
  };
};

describe("OpenAI-compatible MCP tools", () => {
  let analytics: RecordingAnalytics;

  beforeEach(() => {
    docxWindowTextCache.clear();
    extractedWindowTextCache.clear();
    analytics = installRecordingAnalytics();
    anonymizeTextFieldsMock.mockReset();
    loadGazetteerByWorkspaceMock.mockReset();
    loadGazetteerByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
    loadAllowlistByWorkspaceMock.mockReset();
    loadAllowlistByWorkspaceMock.mockImplementation(emptyCatalogsByWorkspace);
    searchAcrossMattersExecute.mockReset();
    searchProviderSearchMock.mockClear();
    readContentAcrossMattersExecute.mockReset();
    readContactExecute.mockReset();
    searchDecisionsHandlerMock.mockReset();
    listCaseLawProvisionDecisionsMock.mockReset();
    readCaseLawProvisionScopeMock.mockReset();
    readCaseLawProvisionScopeMock.mockResolvedValue({
      type: "decisions",
      decisionIds: [],
    });
    // No generation serves unless a test says so: under a corpus-index
    // provider the provision read then keeps its warning.
    readCaseLawServingTargetMock.mockReset();
    readCaseLawServingTargetMock.mockResolvedValue(
      Result.err(
        new CorpusServingGenerationAbsentError({
          message: "No serving corpus generation: case_law",
          family: "case_law",
        }),
      ),
    );
    readProvisionWorkLinkedMock.mockReset();
    readProvisionWorkLinkedMock.mockResolvedValue(true);
    searchLegislationHandlerMock.mockReset();
    resolveStatuteExpressionMock.mockReset();
    resolveStatuteWorkVersionMock.mockReset();
    readPublicLegislationHandlerMock.mockReset();
    listStatuteVersionsHandlerMock.mockReset();
    readProvisionHistoryHandlerMock.mockReset();
    readLegislationProvisionVersionsMock.mockReset();
    readVersionBlocksMock.mockReset();
    readDecisionHandlerMock.mockReset();
    readGatedDecisionMock.mockReset();
    readGatedDecisionCitationsMock.mockReset();
    readGatedDecisionCitationDigestMock.mockReset();
    readGatedDecisionCitationDigestMock.mockResolvedValue(
      createCitationDigest(),
    );
    // The gate passes by default and the read answers; a denied subject is
    // set up per test by resolving the gate to null.
    readGatedDecisionMock.mockImplementation(
      async ({ locator, ...rest }: { locator: { kind: "id"; id: string } }) =>
        (await readDecisionHandlerMock({
          subject: { id: locator.id },
          ...rest,
        })) as unknown,
    );
    withRedistributableSubjectMock.mockReset();
    withRedistributableSubjectMock.mockImplementation(
      async (
        _db: unknown,
        locator: { kind: "id"; id: string },
        read: (subject: { id: string }) => Promise<unknown>,
      ) => await read({ id: locator.id }),
    );
    withTimeoutMock.mockClear();
    // `search` asks the public corpus on every call where the corpus gate is
    // open, which it is in dev and test. These tests are about the matter half,
    // so both corpora answer an empty page unless a test says otherwise.
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      hits: [],
      nextCursor: null,
    });
    searchLegislationHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      items: [],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
    });
    fake = startFakeS3();
  });

  afterEach(() => {
    analytics.restore();
    fake.stop();
  });

  afterAll(() => {
    mock.restore();
  });

  test("advertises the exact search compatibility input schema", async () => {
    const searchTool = (await listMcpTools(createContext())).find(
      (tool) => tool.name === "search",
    );

    expect(searchTool?.inputSchema).toEqual({
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query",
          minLength: 1,
          maxLength: 500,
        },
        cursor: {
          type: "string",
          description: "nextCursor from the previous page",
          minLength: 1,
          maxLength: COMPAT_SEARCH_CURSOR_MAX_LENGTH,
        },
      },
      required: ["query"],
      additionalProperties: false,
    });
  });

  test("shows overlapping case-law groups from one public summary read", async () => {
    const reads: string[][] = [];
    const groups = [
      { label: "Liability", decision_ids: [DECISION_ID, CITING_DECISION_ID] },
      { label: " Liability ", decision_ids: [DECISION_ID] },
      { label: "Remedies", decision_ids: [DECISION_ID] },
    ];
    const result = await handleMcpToolCall({
      args: { groups },
      context: createContext({
        testDependencies: {
          readPublicDecisionSummaries: async ({ decisionIds }) => {
            reads.push([...decisionIds]);
            return await Promise.resolve([
              {
                id: toSafeId<"caseLawDecision">(DECISION_ID),
                caseNumber: "29 Cdo 123/2024",
                caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                citationCount: 0,
                country: "CZE",
                court: "Nejvyšší soud",
                createdAt: "2024-02-01T00:00:00.000Z",
                decisionDate: "2024-02-01",
                decisionType: "rozsudek",
                ecli: null,
                headnote: { type: "absent", reason: "not_published" },
                language: "cs",
                languageAlternates: [],
                slug: "stable-official-slug",
                sourceUrl: "https://example.test/decision",
                textWithheldReason: null,
              },
            ]);
          },
        },
      }),
      toolName: "preview_case_law_results",
    });
    expect(result.isError).not.toBe(true);
    expect(reads).toEqual([[DECISION_ID, CITING_DECISION_ID]]);
    expect(parseToolPayload(result)).toMatchObject({
      groups: [
        { label: "Liability", decisionIds: [DECISION_ID] },
        { label: "Remedies", decisionIds: [DECISION_ID] },
      ],
      results: [{ decisionId: DECISION_ID }],
      unavailableCount: 1,
    });
  });

  test("advertises the case-law search tool with filter support", async () => {
    const searchTool = (await listMcpTools(createContext())).find(
      (tool) => tool.name === "search_case_law",
    );

    expect(searchTool?.inputSchema).toEqual({
      type: "object",
      properties: {
        facets: {
          type: "array",
          items: { type: "string", enum: [...CASE_LAW_SEARCH_FACET_NAMES] },
          maxItems: CASE_LAW_SEARCH_FACET_NAMES.length,
          description: "Opt-in facet names; first phrasing, page one only.",
          default: [],
        },
        // The released surface: queries carries no string-list marker.
        queries: {
          type: "array",
          description:
            "Several phrasings of ONE question, at most 5. One phrasing is valid. Results merge and deduplicate within each page. Omit queries and pass provision to list decisions with a recorded link to the provision, by authority or date, paged without a total.",
          items: { type: "string", minLength: 1, maxLength: 500 },
          minItems: 1,
          maxItems: 5,
        },
        limit: withKind(
          {
            type: "integer",
            description:
              "Merged-page size, split evenly across the queries (at least one hit each)",
            minimum: 1,
            maximum: 20,
          },
          PAGE_SIZE_KIND,
        ),
        cursor: {
          type: "string",
          description:
            "Same queries/order. Deduplicate overlapping pages by decisionId.",
          // Derived from the engine cursor codec's own maximum times the query
          // cap, so the tool takes back the longest cursor it can emit.
          maxLength: CASE_LAW_SEARCH_CURSOR_MAX_LENGTH,
          // An empty string is not a page boundary this tool ever issued, and
          // rejecting it is what makes the factory read it as absent.
          minLength: 1,
        },
        // Retired, still listed for one stable release (MCP_RETIRED_KEYS).
        continuation_token: {
          type: "string",
          description: "Ignored; the search answers in this call.",
        },
        court: withKind(
          {
            type: "string",
            description: "Filter by court name",
            maxLength: 512,
            minLength: 1,
          },
          FILTER_KIND,
        ),
        courts: withKind(
          {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 512 },
            minItems: 1,
            maxItems: 16,
            description:
              'Match any listed court. For Czech apex courts use ["NS", "NSS", "ÚS"]. Combined with court, both filters must match.',
          },
          { kind: AGENT_INPUT_NORMALIZATION_KIND.stringList },
        ),
        category: withKind(
          {
            type: "string",
            minLength: 1,
            maxLength: 128,
            description:
              'Exact metadata.category ("A"/"B"), independent of Sbírka publication. Bounded scan without facets or total.',
          },
          FILTER_KIND,
        ),
        docket_registers: withKind(
          {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 16 },
            minItems: 1,
            maxItems: 8,
            description:
              'CZ/SK only. Match any register, ignoring case, e.g. ["Cdo"]. Unregistered dockets never match. Bounded scan without facets or total.',
          },
          { kind: AGENT_INPUT_NORMALIZATION_KIND.stringList },
        ),
        senate: {
          type: "integer",
          minimum: 1,
          maximum: 999,
          description:
            'CZ/SK docket prefix, e.g. 21 in "21 Cdo 641/2018". Same limits as docket_registers.',
        },
        preferred_language: withKind(
          {
            type: "string",
            minLength: 1,
            maxLength: 8,
            description:
              "Prefer this version (cs, en, etc.) before organization languages and English. Snippets keep the matched language. Ignored with language.",
          },
          FILTER_KIND,
        ),
        provision: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description:
            'Cites this provision or a subsection, e.g. "§ 316 odst. 2 ZP", "čl. 10 Listiny". Abbreviations mean current acts. Cite earlier acts by number (č. 65/1965 Sb.). EU acts have no recorded links. Use queries instead.',
        },
        has_legal_sentence: {
          type: "boolean",
          description:
            "Has a stored legal sentence (právní věta). Bounded scan without facets or total.",
        },
        country: {
          type: "string",
          description: `Required corpus country. Admitted: ${PUBLIC_CASE_LAW_COUNTRIES.join(", ")}. ${COUNTRY_INPUT_GUIDANCE}`,
          maxLength: COUNTRY_INPUT_MAX_CHARS,
          // The marker dispatch reads: a country arrives canonical because the
          // reader ran, not because the caller spelled it that way.
          [AGENT_INPUT_NORMALIZATION_KEY]: {
            kind: AGENT_INPUT_NORMALIZATION_KIND.country,
            country: {
              spelling: "alpha-3",
              admitted: [...PUBLIC_CASE_LAW_COUNTRIES],
              tool: "search_case_law",
            },
          },
        },
        language: withKind(
          {
            type: "string",
            description: "Filter by language code",
            maxLength: 8,
            minLength: 1,
          },
          FILTER_KIND,
        ),
        decision_type: withKind(
          {
            type: "string",
            description: "Filter by decision type",
            maxLength: 128,
            minLength: 1,
          },
          FILTER_KIND,
        ),
        source_id: {
          type: "string",
          format: "uuid",
          description: "Filter by source ID",
        },
        date_from: withKind(
          {
            type: "string",
            format: "date",
            description: "From YYYY-MM-DD",
            maxLength: 10,
          },
          { kind: AGENT_INPUT_NORMALIZATION_KIND.date, bound: "start" },
        ),
        date_to: withKind(
          {
            type: "string",
            format: "date",
            description: "Through YYYY-MM-DD",
            maxLength: 10,
          },
          { kind: AGENT_INPUT_NORMALIZATION_KIND.date, bound: "end" },
        ),
        sort: {
          type: "string",
          enum: [...SEARCH_SORTS],
          default: DEFAULT_SEARCH_SORT,
          description:
            "relevance weighs text, citations and court rank. newest puts undated last. Docket/ECLI lookups ignore sort.",
        },
        strict: {
          type: "boolean",
          default: false,
          description:
            "Require every word including function words. searches[].queryUsed reports required words.",
        },
      },
      required: ["country"],
      additionalProperties: false,
    });
  });

  test("advertises the citation read with one discriminator and the agent-facing directions", async () => {
    const citationsTool = (await listMcpTools(createContext())).find(
      (tool) => tool.name === "read_case_law_citations",
    );

    expect(citationsTool?.inputSchema).toEqual({
      type: "object",
      properties: {
        decision_id: {
          type: "string",
          format: "uuid",
          description: "Case-law decision ID",
        },
        direction: {
          type: "string",
          enum: [...CITATION_READ_DIRECTIONS],
          description:
            "Recorded citations: cites points to cited decisions, cited_by to citing decisions. Either may include negative treatment.",
        },
        doctrine: {
          type: "string",
          enum: ["distinguishes", "limits"],
          description: "Only citations with this reviewed doctrinal finding.",
        },
        polarity: {
          type: "string",
          enum: [...CITATION_TREATMENTS],
          description: "Only citations with this polarity reading.",
        },
        detail: {
          type: "string",
          enum: [...CITATION_READ_DETAILS],
          default: CITATION_READ_DETAIL.FULL,
          description: `'compact' cuts each passage to ${LIMITS.caseLawCitationCompactPassageChars} characters around the citation, without evidenceQuote.`,
        },
        passage_query: {
          type: "string",
          description:
            "Only citations whose citing paragraph holds every word, in any inflection. Filters page by page: `scannedCitations` is how many the page read; an empty page with `nextCursor` may still match later.",
          minLength: 1,
          maxLength: LIMITS.caseLawCitationPassageQueryChars,
        },
        limit: withKind(
          {
            type: "integer",
            default: 20,
            description: "Recorded citations per page, at most 50.",
            minimum: 1,
            maximum: LIMITS.caseLawDecisionCitationPageSize,
          },
          PAGE_SIZE_KIND,
        ),
        cursor: {
          type: "string",
          description: "nextCursor from the previous page",
          minLength: 1,
          maxLength: 512,
        },
      },
      required: ["decision_id", "direction"],
      additionalProperties: false,
    });
  });

  test("requires search scope for the case-law search tool", async () => {
    expect(
      (await getMcpToolDefinition("search_case_law", createContext()))?.scope,
    ).toBe("stella:search");
  });

  test("serves the curated search tools on stella:search alone", async () => {
    for (const name of ["search", "search_across_matters"]) {
      expect((await getMcpToolDefinition(name, createContext()))?.scope).toBe(
        "stella:search",
      );
    }
    const toolNames = (
      await listMcpTools(createContext(), "default", ["stella:search"])
    ).map((tool) => tool.name);
    expect(toolNames).toContain("search");
    expect(toolNames).toContain("search_across_matters");
  });

  test("delete_task is a matter write and confirm-gated like the other deletes", async () => {
    const definition = await getMcpToolDefinition(
      "delete_task",
      createContext(),
    );
    expect(definition?.scope).toBe("stella:matters_write");
    expect(definition?.annotations.destructiveHint).toBe(true);
  });

  test("separates organization-wide contact mutations from matter writes", async () => {
    expect(
      (await getMcpToolDefinition("save_contact", createContext()))?.scope,
    ).toBe("stella:contacts_write");
    expect(
      (await getMcpToolDefinition("delete_contact", createContext()))?.scope,
    ).toBe("stella:contacts_write");
  });

  test("hints dynamic tool scopes from names before resolving definitions", () => {
    expect(getMcpToolRequiredScopesHint("search_case_law")).toEqual([
      "stella:search",
    ]);
    expect(getMcpToolRequiredScopesHint("save_filled_template")).toEqual([
      "stella:documents_write",
      "stella:templates",
    ]);
    expect(
      getMcpToolRequiredScopesHint("mcp__registry__lookup", "advanced"),
    ).toEqual(["stella:external_mcps"]);
    expect(getMcpToolRequiredScopesHint("skill__research", "advanced")).toEqual(
      ["stella:skills"],
    );
    expect(
      getMcpToolRequiredScopesHint("skill__research", "default"),
    ).toBeUndefined();
    expect(
      getMcpToolRequiredScopesHint("mcp__registry__lookup", "default"),
    ).toBeUndefined();
    expect(
      getMcpToolRequiredScopesHint("mcp__registry__lookup", "anonymized"),
    ).toBe(undefined);
  });

  test("does not resolve dynamic definitions for unprefixed unknown tools", async () => {
    const opened = mock(async () => undefined);
    const scopedDb = scopedDbDouble(opened);

    expect(
      await getMcpToolDefinition(
        "not_a_tool",
        createContext({ scopedDb }),
        "default",
      ),
    ).toBe(undefined);
    expect(opened).not.toHaveBeenCalled();
  });

  test("filters listed tools by granted scopes", async () => {
    const opened = mock(async () => undefined);
    const scopedDb = scopedDbDouble(opened);
    const toolNames = (
      await listMcpTools(createContext({ scopedDb }), "default", [
        "stella:read",
      ])
    ).map((tool) => tool.name);

    expect(toolNames).toContain("list_matters");
    expect(toolNames).not.toContain("search_case_law");
    expect(toolNames).not.toContain("set_practice_jurisdictions");
    expect(opened).not.toHaveBeenCalled();
  });

  test.each([
    { scopes: ["stella:read"], admitted: true },
    { scopes: ["stella:law_read"], admitted: true },
    { scopes: ["stella:search"], admitted: false },
    { scopes: [], admitted: false },
  ])(
    "legal resolve discovery follows law scope admission ($scopes)",
    async ({ scopes, admitted }) => {
      const toolNames = (
        await listMcpTools(createContext(), "default", scopes)
      ).map(({ name }) => name);
      for (const name of [
        "resolve_case_law_decision",
        "resolve_law_citation",
      ]) {
        expect(toolNames.includes(name)).toBe(admitted);
      }
      expect(toolNames).not.toContain("lookup_case_law");
      if (scopes.some((scope) => scope === "stella:law_read")) {
        expect(toolNames).not.toContain("list_matters");
      }
    },
  );

  test("lists the projected read surface in anonymized mode", async () => {
    // The anonymized surface is the registry minus excluded (write / dynamic
    // gateway) tools: every read/search/reference tool, in registry order.
    expect(
      (await listMcpTools(createBillingContext(), "anonymized")).map(
        (tool) => tool.name,
      ),
    ).toEqual([
      "search",
      "fetch",
      "list_matters",
      "search_across_matters",
      "search_case_law",
      "preview_case_law_results",
      "case_law_coverage",
      "read_content_across_matters",
      "read_case_law_decision",
      "read_case_law_citations",
      "read_contact",
      "verify_quote",
      "open_case_law_decision",
      "read_case_law_decision_blocks",
      "preview_cited_provision",
      "list_case_law_courts",
      "search_legislation",
      "read_statute",
      "read_statute_provisions",
      "read_provision_history",
      "search_guidance",
      "read_guidance",
      "resolve_case_law_decision",
      "resolve_law_citation",
      "list_templates",
      "preview_template_conditions",
      "list_documents",
      "read_document",
      "list_properties",
      "lookup_business_registry",
      "list_tasks",
      "list_clauses",
      "list_playbooks",
      "list_reader_annotations",
      "read_site_notes",
      "list_time_entries",
      "resolve_rate",
      "list_invoices",
      "get_usage",
      "search_boe_legislation",
    ]);
  });

  test("lists exactly the public corpus tools in law mode", async () => {
    // The audience exists so an orchestrator can take a short, stable tool
    // list: public-corpus reads only, in wire order, and nothing else. The
    // OpenAI-compatible pair leads it, because a client that can drive only
    // those two names reaches the corpus through them alone.
    expect(
      (await listMcpTools(createContext(), "law")).map((tool) => tool.name),
    ).toEqual([
      "search",
      "fetch",
      "search_case_law",
      "preview_case_law_results",
      "case_law_coverage",
      "read_case_law_decision",
      "read_case_law_citations",
      "verify_quote",
      "open_case_law_decision",
      "read_case_law_decision_blocks",
      "preview_cited_provision",
      "list_case_law_courts",
      "search_legislation",
      "read_statute",
      "read_statute_provisions",
      "read_provision_history",
      "search_guidance",
      "read_guidance",
      "resolve_case_law_decision",
      "resolve_law_citation",
    ]);
  });

  test("law mode resolves no write tool and no capability tool", async () => {
    for (const toolName of [
      "read_capability",
      "write_capability",
      "list_capabilities",
      "create_document",
      "search_boe_legislation",
      "prepare_feedback",
      "submit_feedback",
    ]) {
      expect(
        await getMcpToolDefinition(toolName, createContext(), "law"),
        `${toolName} must not resolve on the law surface`,
      ).toBeUndefined();
    }
  });

  test("law mode keeps the corpus tools on their unremapped read scopes", async () => {
    expect(
      (await getMcpToolDefinition("search_case_law", createContext(), "law"))
        ?.scope,
    ).toBe("stella:search");
    expect(
      (await getMcpToolDefinition("read_statute", createContext(), "law"))
        ?.scope,
    ).toBe("stella:read");
  });

  describe("lookup_business_registry org narrowing", () => {
    const registryTool = async (context: AuthorizedMcpRequestContext) =>
      (await listMcpTools(context)).find(
        (tool) => tool.name === "lookup_business_registry",
      );

    test("narrows the registry enum to the org's enabled registries", async () => {
      const tool = await registryTool({
        ...createContext(),
        loadEnabledRegistrySlugs: async () =>
          await Promise.resolve(readPresent(["orsr", "vies"])),
      });

      expect(tool?.inputSchema.properties?.["registry"]).toEqual({
        type: "string",
        enum: ["orsr", "vies"],
        description: expect.stringContaining(
          "Select orsr only for full commercial-register history or filing metadata",
        ),
      });
    });

    test("drops the tool when the org can reach no registry", async () => {
      const tool = await registryTool({
        ...createContext(),
        loadEnabledRegistrySlugs: async () =>
          await Promise.resolve(readPresent([])),
      });

      expect(tool).toBeUndefined();
    });

    test("leaves the full enum when the enabled set is unresolved", async () => {
      const tool = await registryTool(createContext());

      // A context that never resolved its reachable registries (test/synthetic
      // or a bootstrap read fault) keeps the full advertisement. The served
      // schema is shared with later sessions, and Bun's `toMatchObject` swaps
      // a matched property for its asymmetric matcher (frozen or not), so the
      // assertion reads a copy.
      expect(
        structuredClone(tool?.inputSchema.properties?.["registry"]),
      ).toMatchObject({
        enum: expect.arrayContaining(["ares", "vies"]),
      });
    });

    // A register the tool's own text names is a value a model will send as
    // `registry`. Its display name, and each acronym in it, is read off the
    // handlers; a mention that begins one of the register's identifier kinds
    // ("FDIC certificate") names an identifier, not the register.
    test("every register its text names is a spelling the registry input reads", async () => {
      const tool = await registryTool(createContext());
      const texts: string[] = [tool?.description ?? ""];
      const collect = (node: unknown): void => {
        if (Array.isArray(node)) {
          for (const item of node) {
            collect(item);
          }
          return;
        }
        if (typeof node !== "object" || node === null) {
          return;
        }
        for (const [key, value] of Object.entries(node)) {
          if (key === "description" && typeof value === "string") {
            texts.push(value);
          } else {
            collect(value);
          }
        }
      };
      collect(structuredClone(tool?.inputSchema));
      const text = texts.join("\n");

      const named: { label: string; slug: string }[] = [];
      for (const handler of Object.values(BUSINESS_REGISTRY_DISPATCH)) {
        const { identifierKinds } =
          BUSINESS_REGISTRY_SEARCH_CAPABILITIES[handler.slug];
        const labels = new Set([
          handler.displayName,
          ...handler.displayName
            .split(" ")
            .filter((word) => /^\p{Lu}[\p{Lu}\p{N}]+$/u.test(word)),
        ]);
        for (const label of labels) {
          const mentions = text.matchAll(
            new RegExp(
              `(?<![\\p{L}\\p{N}-])${label.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{L}\\p{N}-])`,
              "gu",
            ),
          );
          for (const mention of mentions) {
            const phrase = /^[\p{L}\p{N}-]+ [\p{L}\p{N}-]+/u.exec(
              text.slice(mention.index),
            )?.[0];
            if (
              phrase === undefined ||
              !identifierKinds.some((kind) => kind.startsWith(phrase))
            ) {
              named.push({ label, slug: handler.slug });
            }
          }
        }
      }
      expect(named.map(({ label }) => label)).toContain("GLEIF");

      // Stop at the handler schema. Dispatch would require each register's
      // configuration and could contact its publisher for every mention.
      const definition = DEFAULT_MCP_TOOL_DEFINITIONS.find(
        (candidate) => candidate.name === "lookup_business_registry",
      );
      if (definition === undefined || !("inputSchemaSource" in definition)) {
        panic("Expected the business registry input schema");
      }
      for (const { label, slug } of named) {
        const reading = normalizeObjectInputAtBoundary({
          access: definition.access,
          tool: definition,
          value: { registry: label, query: "27074358" },
        });
        if (!reading.ok) {
          panic(`Registry spelling ${label} was refused: ${reading.hint}`);
        }
        expect(
          v.parse(definition.inputSchemaSource, reading.value),
          label,
        ).toMatchObject({
          registry: slug,
        });
      }
    });

    test("allows a manual lookup outside the advertised home jurisdictions", async () => {
      const baseContext = createContext();
      const executeRegistryLookupMock = mock(
        async ({ handler }: Parameters<typeof executeRegistryLookup>[0]) => {
          expect(activeStatementCeiling()).toEqual({
            kind: "mcp",
            key: "lookup_business_registry",
          });
          return {
            type: "lookup" as const,
            registry: handler.slug,
            hit: null,
          };
        },
      );
      const result = await handleMcpToolCall({
        args: { registry: "krs", query: "0001952764" },
        context: {
          ...baseContext,
          loadEnabledRegistrySlugs: async () =>
            await Promise.resolve(readPresent(["ares"])),
          testDependencies: {
            ...baseContext.testDependencies,
            executeRegistryLookup: executeRegistryLookupMock,
          },
        },
        toolName: "lookup_business_registry",
      });

      expect(result.isError).toBeUndefined();
      expect(parseToolPayload(result)).toEqual({
        type: "lookup",
        registry: "krs",
        hit: null,
      });
      expect(executeRegistryLookupMock).toHaveBeenCalledTimes(1);
      expect(executeRegistryLookupMock.mock.calls.at(0)?.at(0)).toMatchObject({
        handler: { slug: "krs" },
        query: "0001952764",
      });
    });

    test("reports registry settings read failures instead of provider absence", async () => {
      let providerLoads = 0;
      const cause = new DatabaseError({ message: "Settings read unavailable" });
      const result = await handleMcpToolCall({
        args: { registry: "krs", query: "Company name" },
        context: {
          ...createContext(),
          loadWebSearchProvider: async () => {
            providerLoads += 1;
            return Result.err(cause);
          },
        },
        toolName: "lookup_business_registry",
      });
      expect(providerLoads).toBe(1);
      expect(result.isError).toBe(true);
      expect(parseToolPayload(result)).toMatchObject({
        error: { code: "internal_error" },
      });
    });

    test("passes the requested detail through to the lookup", async () => {
      const baseContext = createContext();
      const executeRegistryLookupMock = mock(
        async ({ handler }: Parameters<typeof executeRegistryLookup>[0]) => ({
          type: "lookup" as const,
          registry: handler.slug,
          hit: null,
        }),
      );
      await handleMcpToolCall({
        args: { registry: "orsr", query: "98004310", detail: "full" },
        context: {
          ...baseContext,
          testDependencies: {
            ...baseContext.testDependencies,
            executeRegistryLookup: executeRegistryLookupMock,
          },
        },
        toolName: "lookup_business_registry",
      });

      expect(executeRegistryLookupMock.mock.calls.at(0)?.at(0)).toMatchObject({
        handler: { slug: "orsr" },
        detail: "full",
      });
    });

    test("answers an unconfigured register with an actionable typed error", async () => {
      testState.deleteEnv("COMPANIES_HOUSE_API_KEY");
      const executeRegistryLookupMock = mock(
        async (_options: Parameters<typeof executeRegistryLookup>[0]) =>
          await Promise.resolve(
            panic("An unconfigured register must not be looked up"),
          ),
      );
      const baseContext = createContext();
      const result = await handleMcpToolCall({
        args: { registry: "companies-house", query: "99000001" },
        context: {
          ...baseContext,
          // No organization credential either.
          scopedDb: async (callback) =>
            await callback(
              transactionDouble({
                query: {
                  businessRegistryCredentials: { findMany: async () => [] },
                },
              }),
            ),
          testDependencies: {
            ...baseContext.testDependencies,
            executeRegistryLookup: executeRegistryLookupMock,
          },
        },
        toolName: "lookup_business_registry",
      });

      expect(result.isError).toBe(true);
      expect(parseToolPayload(result)).toEqual({
        error: {
          code: "feature_disabled",
          message:
            "Configure credentials for the 'companies-house' registry before using it",
          issues: [
            {
              path: "",
              reason: "not_admitted",
              code: "registry_configuration_required",
              message:
                "Configure credentials for the 'companies-house' registry before using it",
            },
          ],
          hint: expect.stringContaining("organization settings"),
        },
      });
      expect(executeRegistryLookupMock).not.toHaveBeenCalled();
    });

    test.each([
      {
        args: {
          registry: "gleif",
          query: "Apple Inc.",
          legal_jurisdiction: "US-CA",
        },
        filters: { legalJurisdiction: "US-CA" },
      },
      {
        args: {
          registry: "us-fdic",
          query: "Wells Fargo",
          location: "Sioux Falls, SD",
        },
        filters: { location: "Sioux Falls, SD" },
      },
    ])(
      "accepts the source's name-search filter for $args.registry",
      async ({ args, filters }) => {
        const baseContext = createContext();
        const executeRegistryLookupMock = mock(
          async ({ handler }: Parameters<typeof executeRegistryLookup>[0]) => ({
            type: "search" as const,
            registry: handler.slug,
            hits: [],
          }),
        );
        const result = await handleMcpToolCall({
          args,
          context: {
            ...baseContext,
            testDependencies: {
              ...baseContext.testDependencies,
              executeRegistryLookup: executeRegistryLookupMock,
            },
          },
          toolName: "lookup_business_registry",
        });
        expect(result.isError).toBeUndefined();
        expect(executeRegistryLookupMock.mock.calls.at(0)?.at(0)).toMatchObject(
          {
            handler: { slug: args.registry },
            query: args.query,
            searchFilters: filters,
          },
        );
      },
    );
  });

  test("looks up an InfoSoud proceeding through the registered tool", async () => {
    const { client } = replayInfoSoudClient(await infoSoudReplayBody());
    const result = await handleMcpToolCall({
      args: INFO_SOUD_LOOKUP_ARGS,
      context: createContext({ testDependencies: { infoSoudClient: client } }),
      toolName: "lookup_court_proceeding",
    });

    expect(result.isError).toBeUndefined();
    expect(parseToolPayload(result)).toMatchObject({
      proceeding: { source: "cz-infosoud", caseMark: "30 CDO 161/2024" },
    });
  });

  test("refuses a court InfoSoud cannot identify on the court field", async () => {
    const { client } = replayInfoSoudClient(await infoSoudReplayBody());
    const result = await handleMcpToolCall({
      args: {
        source: { ...INFO_SOUD_LOOKUP_ARGS.source, court: "Neexistující soud" },
      },
      context: createContext({ testDependencies: { infoSoudClient: client } }),
      toolName: "lookup_court_proceeding",
    });

    expect(validationEnvelope(result)["issues"]).toEqual([
      {
        path: "source.court",
        message: "InfoSoud could not identify a single court",
        reason: "unrecognized",
      },
    ]);
  });

  // A counterparty check reports an insolvency file number without its court
  // prefix, so a lookup that omits the court is refused on that field.
  test("refuses an insolvency file number without its court on the court field", async () => {
    const result = await handleMcpToolCall({
      args: { source: { type: "cz-isir", file_number: "25 INS 61432/2016" } },
      context: createContext(),
      toolName: "lookup_court_proceeding",
    });

    expect(validationEnvelope(result)["issues"]).toEqual([
      {
        path: "source.court",
        message: "The insolvency file number needs a court code",
        reason: "missing",
      },
    ]);
  });

  // The court is read through the court directory, so a name without
  // diacritics or with a comma for the branch dash names the same court:
  // here it reads as KSOL and so conflicts with the file number's KSPH.
  test("reads an insolvency court name as the court directory does", async () => {
    const result = await handleMcpToolCall({
      args: {
        source: {
          type: "cz-isir",
          court: "Krajsky soud v Ostrave, pobocka v Olomouci",
          file_number: "KSPH 25 INS 61432/2016",
        },
      },
      context: createContext(),
      toolName: "lookup_court_proceeding",
    });

    expect(validationEnvelope(result)["issues"]).toMatchObject([
      { path: "source.court", reason: "conflict" },
    ]);
  });

  test("takes an insolvency court by the full name the register prints", () => {
    expect(
      v.safeParse(courtProceedingInput, {
        source: {
          type: "cz-isir",
          court: "Krajský soud v Českých Budějovicích – pobočka v Táboře",
          file_number: "25 INS 61432/2016",
        },
      }).success,
    ).toBe(true);
  });

  describe("check_counterparty", () => {
    const source = CZ_INSOLVENCY_SOURCE;
    const company = { type: "company-id", value: "99300516" } as const;
    const clearOutcome = {
      status: "clear",
      kind: "cz-insolvency",
      source,
      subject: company,
      checkedAt: "2026-09-26T14:00:00Z",
      sourceDataAsOf: null,
      record: null,
    } satisfies EntityCheckResult;
    const outcomes = [
      clearOutcome,
      {
        status: "found",
        kind: "cz-vat-reliability",
        source: CZ_VAT_RELIABILITY_SOURCE,
        subject: {
          type: "tax-id",
          value: "CZ89277562",
          derivedFrom: { type: "company-id", value: "89277562" },
        },
        checkedAt: "2026-09-26T14:00:00Z",
        sourceDataAsOf: null,
        totalMatches: 1,
        findings: [{ type: "unreliable-vat-payer", publishedOn: "2017-03-16" }],
        record: {
          subjectType: "vat-payer",
          name: "LIBOCHOVICKÁ ZEMĚDĚLSKÁ, A.S.",
          address: "48, LIBOCHOVICE, 41117 LIBOCHOVICE, Česká republika",
          taxOfficeCode: "456",
          publishedAccounts: [
            {
              account: "2874193017/0600",
              publishedOn: "2023-07-26",
              withdrawnOn: null,
            },
          ],
        },
      },
      {
        status: "not-registered",
        kind: "cz-vat-reliability",
        source: CZ_VAT_RELIABILITY_SOURCE,
        subject: { type: "tax-id", value: "CZ12345679", derivedFrom: null },
        checkedAt: "2026-09-26T14:00:00Z",
        sourceDataAsOf: null,
      },
      {
        status: "found",
        kind: "cz-insolvency",
        source,
        subject: company,
        checkedAt: "2026-09-26T14:00:00Z",
        sourceDataAsOf: "2026-09-26T13:26:35.000Z",
        totalMatches: 1,
        findings: [
          {
            fileNumber: "25 INS 61432/2016",
            court: "Krajský soud v Ostravě",
            phase: "ongoing",
            stateCode: "REORGANIZ",
            matchedBy: "company-id",
            debtor: {
              name: "Doubravská správa pohledávek, a.s.",
              firstName: null,
              companyId: "99300516",
              birthDate: null,
              address: "Hornosušská 412, 735 06 Karviná",
            },
            insolvencyDeclaredOn: "2016-05-09",
            insolvencyEndedOn: null,
            url: "https://isir.justice.cz/isir/ueu/evidence_upadcu_detail.do?id=7C1A05E9D3B84F62A91E40B7C25D6F18",
          },
        ],
        record: null,
      },
      {
        status: "unavailable",
        kind: "cz-insolvency",
        source,
        subject: company,
        checkedAt: "2026-09-26T14:00:00Z",
        reason: "outage-page",
        detail: "200",
      },
      {
        status: "not-covered",
        kind: "cz-insolvency",
        source,
        subject: company,
        reason: "subject-type-not-supported",
        supportedSubjectTypes: ["person"],
      },
    ] satisfies EntityCheckResult[];

    const callWith = async (
      runEntityCheck: typeof runEntityCheckForTest,
      args: McpToolCallInput<"check_counterparty">,
    ) => {
      const baseContext = createContext();
      return await handleMcpToolCall({
        args,
        context: {
          ...baseContext,
          testDependencies: { ...baseContext.testDependencies, runEntityCheck },
        },
        toolName: "check_counterparty",
      });
    };

    test.each(outcomes)(
      "returns a $status outcome as data, never as an error",
      async (outcome) => {
        const result = await callWith(
          async () => Result.ok(structuredClone(outcome)),
          {
            check: "cz-insolvency",
            subject: { type: "company-id", company_id: "99300516" },
          },
        );
        expect(result.isError).toBeUndefined();
        expect(parseToolPayload(result)).toEqual(outcome);
      },
    );

    test("threads a Polish VAT as-of date and returns Ministry evidence", async () => {
      const outcome = {
        status: "not-registered",
        kind: "pl-vat-status",
        source: {
          name: "Wykaz podatników VAT (WL2)",
          authority: "Ministerstwo Finansów",
          url: "https://www.gov.pl/web/kas/api-wykazu-podatnikow-vat",
        },
        subject: { type: "tax-id", value: "6621635637", derivedFrom: null },
        checkedAt: "2026-12-02T10:00:00Z",
        sourceDataAsOf: null,
        vatRegistration: {
          vatStatus: "not-listed",
          publisherRequestId: "test-wl2-receipt",
          requestedDate: "2026-12-02",
        },
      } satisfies EntityCheckResult;
      const runEntityCheck = mock<typeof runEntityCheckForTest>(async () =>
        Result.ok(outcome),
      );
      const result = await callWith(runEntityCheck, {
        check: "pl-vat-status",
        subject: { type: "tax-id", tax_id: "6621635637" },
        as_of: "2026-12-02",
      });
      expect(runEntityCheck.mock.calls.at(0)?.at(0)).toMatchObject({
        kind: "pl-vat-status",
        subject: { type: "tax-id", value: "6621635637" },
        asOf: "2026-12-02",
      });
      expect(result.isError).toBeUndefined();
      expect(parseToolPayload(result)).toEqual(outcome);
    });

    test("reads a person subject and a localized birth date", async () => {
      const runEntityCheck = mock<typeof runEntityCheckForTest>(async () =>
        Result.ok(clearOutcome),
      );
      await callWith(runEntityCheck, {
        check: "cz-insolvency",
        subject: {
          type: "person",
          first_name: "Jan",
          last_name: "Novák",
          birth_date: "15. 3. 1980",
        },
      });
      expect(runEntityCheck.mock.calls.at(0)?.at(0)).toMatchObject({
        kind: "cz-insolvency",
        subject: {
          type: "person",
          firstName: "Jan",
          lastName: "Novák",
          birthDate: "1980-03-15",
        },
      });
    });

    test("reports a subject the source rejects as a validation error", async () => {
      const result = await callWith(
        async () =>
          Result.err(
            new EntityCheckInputError({
              message: "Company ID must be a valid Czech IČO (8 digits)",
              input: "value",
              reason: "unrecognized",
            }),
          ),
        {
          check: "cz-insolvency",
          subject: { type: "company-id", company_id: "26863155" },
        },
      );
      expectValidationMessage(
        result,
        "Company ID must be a valid Czech IČO (8 digits)",
      );
      expect(validationEnvelope(result)["issues"]).toEqual([
        {
          path: "subject.company_id",
          message: "Company ID must be a valid Czech IČO (8 digits)",
          reason: "unrecognized",
        },
      ]);
    });

    describe("sanctions", () => {
      const sanctionsResult = {
        kind: "sanctions",
        status: "possible-match",
        subject: {
          type: "person",
          name: "Ivan Sidorov",
          dateOfBirth: { precision: "year", year: 1960 },
          nationalityCodes: ["RU"],
        },
        checkedAt: "2026-09-29T08:00:00.000Z",
        cutoff: 0.8,
        lists: [
          {
            source: "eu",
            issuer: "EU",
            classification: "binding",
            status: "possible-match",
            reason: null,
            editionId: "0b8f7c1e-3a52-4c1b-9d0e-4f6a2b7c8d90",
            publishedAt: "2026-09-28",
            verifiedAt: "2026-09-29T06:00:00.000Z",
            pendingUpdate: null,
            totalMatches: 1,
            truncated: false,
            possibleMatches: [
              {
                sourceEntryId: "EU.123.45",
                editionId: "0b8f7c1e-3a52-4c1b-9d0e-4f6a2b7c8d90",
                score: 0.8,
                source_url: "https://lists.example/eu/123",
                name: "Ivan Petrovich Sidorov",
                referenceNumber: "EU.123.45",
                entityType: "person",
                programme: null,
                listedOn: "2022-02-28",
                evidence: {
                  nameScore: 0.96,
                  matchedName: "Ivan Sidorov",
                  birthDate: "mismatch",
                  nationality: "match",
                  entityType: "match",
                  identifier: "not-compared",
                  conflicts: ["birth-date"],
                },
              },
            ],
          },
          {
            source: "uk",
            issuer: "GB",
            classification: "informational",
            status: "unavailable",
            reason: "stale",
            editionId: "5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f",
            publishedAt: "2026-09-20",
            verifiedAt: "2026-09-25T06:00:00.000Z",
            pendingUpdate: null,
            totalMatches: 0,
            truncated: false,
            possibleMatches: [],
          },
        ],
      } satisfies SanctionsCheckResult;

      const callSanctions = async (
        runSanctionsCheck: typeof runSanctionsCheckForTest,
        subject: McpToolCallInput<"check_counterparty">["subject"],
      ) => {
        const baseContext = createContext();
        return await handleMcpToolCall({
          args: { check: "sanctions", subject },
          context: {
            ...baseContext,
            testDependencies: {
              ...baseContext.testDependencies,
              runEntityCheck: async () =>
                panic("The register must not be asked"),
              runSanctionsCheck,
            },
          },
          toolName: "check_counterparty",
        });
      };

      test("returns every list's outcome, with its edition, as data", async () => {
        const result = await callSanctions(
          async () => Result.ok(structuredClone(sanctionsResult)),
          { type: "person", first_name: "Ivan", last_name: "Sidorov" },
        );
        expect(result.isError).toBeUndefined();
        // Each match states its publisher link as `source_url`, with the
        // earlier `sourceUrl` beside it for one release.
        expect(parseToolPayload(result)).toEqual({
          ...sanctionsResult,
          lists: sanctionsResult.lists.map((list) => ({
            ...list,
            possibleMatches: list.possibleMatches.map((match) => ({
              ...match,
              sourceUrl: match.source_url,
            })),
          })),
        });
      });

      test("retains the Polish sanctions coverage note after name resolution", async () => {
        const runSanctionsCheck = mock<typeof runSanctionsCheckForTest>(
          async () =>
            Result.ok({
              ...sanctionsResult,
              coverageNote:
                "Screening excludes Poland’s MSWiA and GIIF national lists. Status applies to the lists shown.",
            }),
        );
        const result = await callSanctions(runSanctionsCheck, {
          type: "company-id",
          company_id: "0001946305",
          country: "Poland",
        });
        expect(runSanctionsCheck.mock.calls.at(0)?.at(0)?.subject).toEqual({
          type: "company-id",
          value: "0001946305",
          country: "PL",
        });
        expect(parseToolPayload(result)).toMatchObject({
          coverageNote: expect.stringContaining("MSWiA and GIIF"),
        });
      });

      test("reads country and nationality spellings and a partial birth date", async () => {
        const runSanctionsCheck = mock<typeof runSanctionsCheckForTest>(
          async () => Result.ok(structuredClone(sanctionsResult)),
        );
        await callSanctions(runSanctionsCheck, {
          type: "person",
          first_name: "Ivan",
          last_name: "Sidorov",
          date_of_birth: { precision: "year", year: 1960 },
          nationality_codes: ["ru", "Slovakia"],
        });
        await callSanctions(runSanctionsCheck, {
          type: "company-id",
          company_id: "98901923",
          country: "Slovakia",
        });
        await callSanctions(runSanctionsCheck, {
          type: "company-id",
          company_id: "99300516",
        });
        expect(
          runSanctionsCheck.mock.calls.map((call) => call.at(0)?.subject),
        ).toEqual([
          {
            type: "person",
            firstName: "Ivan",
            lastName: "Sidorov",
            dateOfBirth: { precision: "year", year: 1960 },
            nationalityCodes: ["RU", "SK"],
          },
          { type: "company-id", value: "98901923", country: "SK" },
          { type: "company-id", value: "99300516", country: "CZ" },
        ]);
      });

      test("passes the check's own next step with a subject it refuses", async () => {
        const result = await callSanctions(
          async () => panic("The lists must not be screened"),
          {
            type: "tax-id",
            tax_id: "CZ89644255",
          },
        );
        const error = validationEnvelope(result);
        expect(error["code"]).toBe("validation_error");
        expect(error["message"]).toBe(
          "The sanctions check screens a name, and a tax ID alone has none",
        );
        expect(error["hint"]).toEqual(expect.stringContaining("company-id"));
      });

      test("takes a full birth date beside a year that agrees with it", async () => {
        const runSanctionsCheck = mock<typeof runSanctionsCheckForTest>(
          async () => Result.ok(structuredClone(sanctionsResult)),
        );
        await callSanctions(runSanctionsCheck, {
          type: "person",
          first_name: "Ivan",
          last_name: "Sidorov",
          birth_date: "1960-05-12",
          date_of_birth: { precision: "year", year: 1960 },
        });
        expect(runSanctionsCheck.mock.calls.at(0)?.at(0)?.subject).toEqual({
          type: "person",
          firstName: "Ivan",
          lastName: "Sidorov",
          dateOfBirth: { precision: "day", year: 1960, month: 5, day: 12 },
          nationalityCodes: [],
        });
      });

      test.each([
        {
          date: { birth_date: "2099-01-01" },
          message: "The birth date must be from 1900 through today",
        },
        {
          date: { date_of_birth: { precision: "year", year: 2099 } },
          message:
            "Unrecognised: `subject.date_of_birth` (Expected a valid birth date from 1900 through today).",
        },
      ])("rejects a future birth date in either input form", async (input) => {
        const result = await callSanctions(
          async () => panic("The lists must not be screened"),
          {
            type: "person",
            first_name: "Ivan",
            last_name: "Sidorov",
            ...input.date,
          },
        );
        expectValidationMessage(result, input.message);
      });

      test("asks for one birth date when the two given disagree", async () => {
        const result = await callSanctions(
          async () => panic("The lists must not be screened"),
          {
            type: "person",
            first_name: "Ivan",
            last_name: "Sidorov",
            birth_date: "1960-05-12",
            date_of_birth: { precision: "year", year: 1961 },
          },
        );
        expectValidationMessage(
          result,
          "The full birth date and the date of birth name different dates",
        );
      });
    });
  });

  test("remaps case-law tools to anonymized scopes", async () => {
    expect(
      (
        await getMcpToolDefinition(
          "search_case_law",
          createContext(),
          "anonymized",
        )
      )?.scope,
    ).toBe("stella:search_anonymized");
    expect(
      (
        await getMcpToolDefinition(
          "read_case_law_decision",
          createContext(),
          "anonymized",
        )
      )?.scope,
    ).toBe("stella:read_anonymized");
  });

  test("returns only fetchable documents with canonical document URLs", async () => {
    searchAcrossMattersExecute.mockResolvedValue({
      hits: [
        {
          entityId: "00000000-0000-4000-8000-0000000e0001",
          workspaceId: WORKSPACE_ID,
          name: "Share Purchase Agreement",
        },
        {
          entityId: "00000000-0000-4000-8000-0000000e0002",
          workspaceId: WORKSPACE_ID_2,
          name: "Not Fetchable",
        },
      ],
    });

    const result = await handleMcpToolCall({
      args: { query: "share purchase" },
      context: createContext({
        scopedDb: createScopedDb([
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            fieldId: "field_1",
            workspaceId: WORKSPACE_ID,
          },
        ]),
      }),
      toolName: "search",
    });

    expect(searchAcrossMattersExecute).toHaveBeenCalledWith(
      {
        limit: 8,
        query: "share purchase",
      },
      {
        messages: [],
        toolCallId: "mcp",
      },
    );

    expect(parseToolPayload(result)).toEqual({
      nextCursor: null,
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      results: [
        {
          id: "00000000-0000-4000-8000-0000000e0001",
          title: "Share Purchase Agreement",
          url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
        },
      ],
    });
  });

  test("fetch returns document text with citation metadata", async () => {
    const context = createContext({
      scopedDb: createScopedDb(
        [],
        createExtractedContentRow({ name: "Share Purchase Agreement" }),
      ),
    });
    const result = await handleMcpToolCall({
      args: { id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "fetch",
    });

    expect(parseToolPayload(result)).toEqual({
      id: "00000000-0000-4000-8000-0000000e0001",
      title: "Share Purchase Agreement",
      text: "Full document text",
      url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
      nextCursor: null,
      metadata: {
        kind: "document",
        charCount: "Full document text".length,
        missingText: null,
        source: "stella",
        truncated: false,
        workspaceId: WORKSPACE_ID,
      },
    });
  });

  test("fetch rejects a resource URI passed as an id", async () => {
    // A client that hands the fetch tool a `stella://` resource URI must get a
    // validation_error naming `id` and pointing at resources/read. A document
    // id is matched against a uuid column, so reaching the query at all is the
    // Postgres cast failure this once surfaced as internal_error.
    const result = await handleMcpToolCall({
      args: { id: "stella://reference/template-markers" },
      context: createContext({
        scopedDb: scopedDbDouble(() => {
          throw new Error("the malformed id must never reach the database");
        }),
      }),
      toolName: "fetch",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "id",
        reason: "unrecognized",
        message: "Expected an id returned by search.",
      },
    ]);
    expect(error["hint"]).toContain("resources/read");
    // The hint has to name the vocabulary, or a model that guessed an id once
    // has nothing to correct towards.
    expect(error["hint"]).toContain("decision:<uuid>");
  });

  test("fetch pages long document text via the returned cursor", async () => {
    const longText = "x".repeat(8000) + "y".repeat(1000);
    const context = createContext({
      scopedDb: createScopedDb(
        [],
        createExtractedContentRow({
          encrypted: await encryptContent(ORGANIZATION_ID, longText),
        }),
      ),
    });

    const first = asTestRaw<{
      text: string;
      nextCursor: string | null;
      metadata: { charCount: number; truncated: boolean };
    }>(
      parseToolPayload(
        await handleMcpToolCall({
          args: { id: "00000000-0000-4000-8000-0000000e0001" },
          context,
          toolName: "fetch",
        }),
      ),
    );
    expect(first.text).toBe("x".repeat(8000));
    expect(first.metadata.charCount).toBe(9000);
    expect(first.metadata.truncated).toBe(true);
    expect(first.nextCursor).not.toBeNull();

    const second = asTestRaw<{
      text: string;
      nextCursor: string | null;
      metadata: { truncated: boolean };
    }>(
      parseToolPayload(
        await handleMcpToolCall({
          args: {
            id: "00000000-0000-4000-8000-0000000e0001",
            cursor: first.nextCursor ?? panic("Expected a next cursor"),
          },
          context,
          toolName: "fetch",
        }),
      ),
    );
    expect(second.text).toBe("y".repeat(1000));
    expect(second.metadata.truncated).toBe(false);
    expect(second.nextCursor).toBeNull();
  });

  test("search_case_law and its handler interpret the enabled query variant identically", async () => {
    const configuredVariant = "provision-refs";
    const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
    const resolution = corpusIndexReadTarget({
      manifest,
      jurisdiction: "CZE",
      attestedGroups: new Set(),
      enrolledGroups: new Set(),
    });
    if (resolution.type !== "ready") {
      panic("Expected the base Czech corpus group to be ready");
    }
    const target = {
      ...resolution.target,
      manifest,
      serving: {
        family: "case_law",
        generation: manifest.generation,
        cluster: manifest.cluster,
      },
    } as const satisfies ServingCorpusIndexTarget;
    // An off-variant cursor stops the real handler after interpretation,
    // before database or engine reads, when provision grouping is enabled.
    const cursor = encodeCorpusSearchCursor({
      dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
      id: DECISION_ID,
      score: 0.5,
      sort: "relevance",
      windowStart: 0,
      target: corpusQueryVariantCursorTarget(
        corpusRankingCursorTarget(
          target.cursorTarget,
          envBase.CORPUS_INDEX_RANKING_MODE,
        ),
        "off",
      ),
    });
    const unreadableDb = Object.assign(
      async () => panic("A cross-variant cursor must not read the database"),
      caseLawPublicReadDb,
    );
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body, observer }) =>
        await searchCorpusIndexDecisions({
          body,
          caseLawDb: unreadableDb,
          observer,
          dependencies: {
            configuredVariant,
            readServingTarget: async () => Result.ok(target),
          },
        }),
    );
    const capture = spyOn(searchInterpretation, "interpretDecisionQuery");
    try {
      const result = await handleMcpToolCall({
        args: {
          country: "CZE",
          queries: ["§ 451 občanského zákoníku"],
          cursor,
        },
        context: createContext({
          testDependencies: { corpusIndexQueryVariant: configuredVariant },
        }),
        toolName: "search_case_law",
      });
      expect(result.isError).toBe(true);
      expect(parseToolPayload(result)).toMatchObject({
        error: {
          code: "validation_error",
          message: "Invalid cursor",
          hint: expect.stringContaining("search_case_law"),
        },
      });
      expect(capture).toHaveBeenCalledTimes(2);
      const mcpInterpretation = capture.mock.results.at(0);
      const handlerInterpretation = capture.mock.results.at(1);
      expect(mcpInterpretation).toEqual({
        type: "return",
        value: expect.objectContaining({ queryVariant: "provision-refs" }),
      });
      expect(handlerInterpretation).toEqual(mcpInterpretation);
    } finally {
      capture.mockRestore();
    }
  });

  test.each([
    { facets: undefined },
    { facets: [] },
    { facets: ["court", "year"] },
  ] as const)(
    "search_case_law computes requested facets for only the first phrasing (%j)",
    async ({ facets }) => {
      const requests: { query: string; aggs: Record<string, unknown> }[] = [];
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body }: Parameters<typeof searchCorpusIndexDecisions>[0]) => {
          // The handler reads no aggregation for a body that names no
          // facets (`search.test.ts` pins that side).
          if (body.facets === undefined) {
            return {
              facets: null,
              hits: [],
              nextCursor: null,
              queryUsed: body.query,
              warnings: [],
              paginationOutcome: SEARCH_PAGINATION_COMPLETE,
              pageReach: SEARCH_PAGE_REACH.REACHED,
              total: SEARCH_TOTAL_NOT_COUNTED,
            };
          }
          const read = await readCorpusSearchFacets({
            aggregate: async (request) => {
              requests.push(request);
              return Result.ok(
                Object.fromEntries(
                  Object.keys(request.aggs).map((name) => [
                    name,
                    name === "total" ? { value: 17 } : { buckets: [] },
                  ]),
                ),
              );
            },
            currentYear: 2026,
            decisionCountField: "document_id",
            excludedSourceIds: [],
            queryFor: () => body.query,
            requestedFacets: body.facets,
            totalQuery: body.query,
          });
          if (Result.isError(read)) {
            panic(read.error.message);
          }
          return {
            facets:
              body.facets.length === 0
                ? null
                : // The stand-in engine answers no buckets.
                  {
                    courtYear: null,
                    court: [],
                    year: [],
                    decisionType: [],
                    source: [],
                    language: [],
                  },
            hits: [],
            nextCursor: null,
            queryUsed: body.query,
            warnings: [],
            paginationOutcome: SEARCH_PAGINATION_COMPLETE,
            pageReach: SEARCH_PAGE_REACH.REACHED,
            total: countedSearchTotal(
              SEARCH_TOTAL_TYPE.ESTIMATE,
              read.value.total,
            ),
          };
        },
      );
      for (const queries of [
        ["contract"],
        ["contract", "damages", "liability"],
      ]) {
        requests.length = 0;
        const result = await handleMcpToolCall({
          args: {
            country: "CZE",
            queries,
            ...(facets === undefined ? {} : { facets: [...facets] }),
          },
          context: createContext(),
          toolName: "search_case_law",
        });
        expect(result.isError).not.toBe(true);
        // One aggregation read for the first phrasing when facets were asked
        // for; a call that names none pays for no read over its result set.
        expect(requests).toHaveLength((facets?.length ?? 0) > 0 ? 1 : 0);
        expect(
          requests.filter(({ aggs }) =>
            Object.keys(aggs).some((name) => name !== "total"),
          ),
        ).toHaveLength(facets?.length ? 1 : 0);
        expect(requests.every(({ aggs }) => !("courtYear" in aggs))).toBe(true);
        // An uncounted total says what it is where a number would be read.
        const counted = queries.length === 1 && (facets?.length ?? 0) > 0;
        expect(JSON.stringify(parseToolPayload(result))).toEqual(
          counted
            ? expect.not.stringContaining("does not mean zero")
            : expect.stringContaining("does not mean zero"),
        );
        expect(parseToolPayload(result)).toMatchObject({
          total:
            queries.length === 1 && (facets?.length ?? 0) > 0
              ? countedSearchTotal(SEARCH_TOTAL_TYPE.ESTIMATE, 17)
              : SEARCH_TOTAL_NOT_COUNTED,
        });
      }
    },
  );

  test.each(["available", "metadata_only"] as const)(
    "search_case_law maps filters and returns decision links with %s text",
    async (textAvailability) => {
      searchDecisionsHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        facets: {
          courtYear: COURT_YEAR_FIXTURE,
          court: [
            {
              tierLabel: "supreme",
              courts: [{ count: 1, label: null, value: "Nejvyšší soud" }],
            },
          ],
          year: [{ count: 1, label: null, value: "2024" }],
          decisionType: [{ count: 1, label: null, value: "judgment" }],
          source: [
            {
              count: 1,
              countType: FACET_COUNT_TYPE.EXACT,
              label: "Nejvyšší soud ČR",
              value: "source-id",
            },
          ],
          language: [{ count: 1, label: null, value: "cs" }],
        },
        hits: [
          {
            caseNumber: "29 Cdo 123/2024",
            caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            citationAuthority: 1.75,
            citationCount: 7,
            country: "CZE",
            court: "Nejvyšší soud",
            courtAbbreviation: "NS",
            decisionDate: "2024-02-01",
            decisionId: DECISION_ID,
            decisionType: "judgment",
            decisionTypeKind: "judgment",
            identifiersOmitted: 0,
            courtTier: "supreme",
            createdAt: "2024-02-01T00:00:00.000Z",
            anchorId: null,
            ecli: "ECLI:CZ:NS:2024:29.CDO.123.2024.1",
            identifiers: [
              {
                type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                value: "29 Cdo 123/2024",
              },
              {
                type: DECISION_IDENTIFIER_TYPES.ECLI,
                value: "ECLI:CZ:NS:2024:29.CDO.123.2024.1",
              },
            ],
            // The handler builds the headline for the web UI; the MCP snippet
            // must come back as plain text.
            headline: "Relevant <mark>holding</mark> on &quot;smlouva&quot;",
            textWithheldReason: null,
            language: "cs",
            headnote: {
              type: "present",
              text: "Publisher holding on causation and compensation. ".repeat(
                16,
              ),
              truncated: false,
            },
            keywords: null,
            textAvailability,
            matchingPassages: 4,
            match: "all_terms",
            matchedTerms: [],
            missingTerms: [],
            languageAlternates: [
              {
                caseNumber: "29 Cdo 123/2024",
                caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                country: "CZE",
                court: "Nejvyšší soud",
                decisionDate: "2024-02-01",
                id: DECISION_ID,
                language: "cs",
                slug: "stable-official-slug",
              },
              {
                caseNumber: "29 Cdo 123/2024",
                caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                country: "CZE",
                court: "Nejvyšší soud",
                decisionDate: "2024-02-01",
                id: "dec_124",
                language: "de",
                slug: "stable-official-slug-de",
              },
            ],
            slug: "stable-official-slug",
            sourceUrl: "https://example.test/decision",
          },
        ],
        nextCursor: "cursor_2",
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        queryUsed: "shareholder dispute",
        warnings: [],
      });

      const context = createContext();
      const { result, observer } = await handleMcpToolCallWithCapturedObserver({
        args: {
          country: "CZE",
          court: "Nejvyšší soud",
          date_from: "2024-01-01",
          decision_type: "judgment",
          limit: 5,
          queries: ["shareholder dispute"],
          sort: "newest",
          source_id: "11111111-1111-4111-8111-111111111111",
        },
        context,
        toolName: "search_case_law",
      });

      // snake_case in, the body's camelCase out, and `sort` reaches the handler
      // as the closed value the public body declares.
      expect(searchDecisionsHandlerMock).toHaveBeenCalledWith({
        body: {
          country: "CZE",
          court: "Nejvyšší soud",
          dateFrom: "2024-01-01",
          decisionType: "judgment",
          limit: 5,
          sentenceAlignedExcerpt: true,
          headnotePresentation: "expanded",
          query: "shareholder dispute",
          termDecisionCounts: true,
          sort: "newest",
          sourceId: "11111111-1111-4111-8111-111111111111",
          // The schema's declared default, not a value the caller sent.
          strict: false,
        },
        caseLawDb: caseLawPublicReadDb,
        observer,
        signal: expect.any(AbortSignal),
        callScope: expect.any(Object),
      });

      expect(parseToolPayload(result)).toEqual({
        headnotes: "included",
        facets: {
          courtYear: COURT_YEAR_FIXTURE,
          court: [
            {
              tierLabel: "supreme",
              courts: [{ count: 1, label: null, value: "Nejvyšší soud" }],
            },
          ],
          year: [{ count: 1, label: null, value: "2024" }],
          decisionType: [{ count: 1, label: null, value: "judgment" }],
          source: [
            {
              count: 1,
              countType: FACET_COUNT_TYPE.EXACT,
              label: "Nejvyšší soud ČR",
              value: "source-id",
            },
          ],
          language: [{ count: 1, label: null, value: "cs" }],
        },
        nextCursor: "cursor_2",
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        searches: [
          {
            query: "shareholder dispute",
            queryUsed: "shareholder dispute",
            paginationOutcome: SEARCH_PAGINATION_COMPLETE,
            warnings: [],
          },
        ],
        results: [
          {
            url: `${APP_BASE_URL}/law/cze/cases/nejvyssi-soud/cs/stable-official-slug`,
            source_url: "https://example.test/decision",
            caseNumber: "29 Cdo 123/2024",
            caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            citationAuthority: 1.75,
            citationCount: 7,
            country: "CZE",
            court: "Nejvyšší soud",
            courtAbbreviation: "NS",
            decisionDate: "2024-02-01",
            decisionId: DECISION_ID,
            resourceName: `stella://resource/case_law_decision/id=${DECISION_ID}`,
            decisionType: "judgment",
            decisionTypeKind: "judgment",
            ecli: "ECLI:CZ:NS:2024:29.CDO.123.2024.1",
            language: "cs",
            matchedQueries: [0],
            headnote: {
              type: "present",
              text: "Publisher holding on causation and compensation. ".repeat(
                16,
              ),
              truncated: false,
            },
            keywords: null,
            textAvailability,
            matchingPassages: 4,
            match: "all_terms",
            terms: { query: 0, matched: [], missing: [] },
            snippet: 'Relevant holding on "smlouva"',
          },
        ],
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
      });
    },
  );

  test.each([
    {
      toolName: "search_case_law",
      search: async () =>
        await handleMcpToolCall({
          args: { country: "CZE", queries: ["contract"] },
          context: createContext(),
          toolName: "search_case_law",
        }),
    },
    {
      toolName: "search_legislation",
      search: async () =>
        await handleMcpToolCall({
          args: { country: "CZE", query: "contract" },
          context: createContext(),
          toolName: "search_legislation",
        }),
    },
  ])(
    "$toolName surfaces exclusion-budget truncation even without a continuation",
    async ({ search }) => {
      const result = {
        paginationOutcome: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        nextCursor: null,
        total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
      };
      searchDecisionsHandlerMock.mockResolvedValue({
        ...result,
        facets: null,
        hits: [],
        queryUsed: "contract",
        warnings: [],
      });
      searchLegislationHandlerMock.mockResolvedValue({ ...result, items: [] });
      const payload = parseToolPayload(await search());
      expect(payload).toMatchObject({
        paginationOutcome: SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
        nextCursor: null,
      });
    },
  );

  test.each([
    { name: "one phrasing", queries: ["contract"] },
    { name: "several phrasings", queries: ["contract", "damages"] },
  ])(
    "an empty page with a cursor says the search has not finished, over $name",
    async ({ queries }) => {
      const result = {
        paginationOutcome: SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        nextCursor: "next-window",
        total: SEARCH_TOTAL_NOT_COUNTED,
      };
      searchDecisionsHandlerMock.mockResolvedValue({
        ...result,
        facets: null,
        hits: [],
        queryUsed: "contract",
        warnings: [],
      });
      searchLegislationHandlerMock.mockResolvedValue({ ...result, items: [] });
      const decisions = parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries },
          context: createContext(),
          toolName: "search_case_law",
        }),
      );
      const statutes = parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", query: "contract" },
          context: createContext(),
          toolName: "search_legislation",
        }),
      );
      for (const payload of [decisions, statutes]) {
        expect(payload).toMatchObject({
          results: [],
          nextCursor: expect.any(String),
          paginationOutcome: {
            ...SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
            hint: expect.stringContaining("nextCursor"),
          },
        });
      }
    },
  );

  test.each(CORPUS_SCAN_ENDS)(
    "both law searches report $name, and what to do about a stop",
    async ({ end, stopped }) => {
      const result = {
        paginationOutcome: end.paginationOutcome,
        pageReach: end.reach,
        nextCursor: null,
        total: SEARCH_TOTAL_NOT_COUNTED,
      };
      searchDecisionsHandlerMock.mockResolvedValue({
        ...result,
        facets: null,
        hits: [],
        queryUsed: "contract",
        warnings: [],
      });
      searchLegislationHandlerMock.mockResolvedValue({ ...result, items: [] });
      const decisions = parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries: ["contract", "damages"] },
          context: createContext(),
          toolName: "search_case_law",
        }),
      );
      const statutes = parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", query: "contract" },
          context: createContext(),
          toolName: "search_legislation",
        }),
      );
      const said = {
        nextCursor: null,
        paginationOutcome: toolSearchOutcome(end.paginationOutcome),
      };
      expect(said.paginationOutcome.type).toBe(
        stopped ? "truncated" : "complete",
      );
      expect(statutes).toMatchObject(said);
      expect(decisions).toMatchObject({
        ...said,
        searches: [
          { paginationOutcome: said.paginationOutcome },
          { paginationOutcome: said.paginationOutcome },
        ],
      });
      // The four budgets no cursor passes tell the model to narrow.
      expect(JSON.stringify(statutes).includes("Try a narrower search.")).toBe(
        end.paginationOutcome.type === "truncated" &&
          end.paginationOutcome.reason ===
            SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET.reason,
      );
    },
  );

  test("both law searches say a page that fell short on its reach alone stopped", async () => {
    const result = {
      // The outcome reads complete; only the reach says the scan fell short.
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
      nextCursor: null,
      total: SEARCH_TOTAL_NOT_COUNTED,
    };
    searchDecisionsHandlerMock.mockResolvedValue({
      ...result,
      facets: null,
      hits: [],
      queryUsed: "contract",
      warnings: [],
    });
    searchLegislationHandlerMock.mockResolvedValue({ ...result, items: [] });
    const decisions = parseToolPayload(
      await handleMcpToolCall({
        args: { country: "CZE", queries: ["contract", "damages"] },
        context: createContext(),
        toolName: "search_case_law",
      }),
    );
    const statutes = parseToolPayload(
      await handleMcpToolCall({
        args: { country: "CZE", query: "contract" },
        context: createContext(),
        toolName: "search_legislation",
      }),
    );
    const stopped = toolSearchOutcome(SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET);
    expect(statutes).toMatchObject({
      nextCursor: null,
      paginationOutcome: stopped,
    });
    expect(decisions).toMatchObject({
      nextCursor: null,
      paginationOutcome: stopped,
      searches: [
        { paginationOutcome: stopped },
        { paginationOutcome: stopped },
      ],
    });
  });

  test.each([
    SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
    // A stop the page's reach alone states.
    SEARCH_PAGINATION_COMPLETE,
  ])(
    "a phrasing that stopped (%j) beside one with more pages says both",
    async (stopOutcome) => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body }: Parameters<typeof searchCorpusIndexDecisions>[0]) => ({
          facets: null,
          hits: [],
          queryUsed: body.query,
          warnings: [],
          total: SEARCH_TOTAL_NOT_COUNTED,
          ...(body.query === "contract"
            ? {
                nextCursor: null,
                paginationOutcome: stopOutcome,
                pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
              }
            : {
                // The phrasing with more ends on its next page.
                nextCursor: body.cursor === undefined ? "damages-next" : null,
                paginationOutcome: SEARCH_PAGINATION_COMPLETE,
                pageReach: SEARCH_PAGE_REACH.REACHED,
              }),
        }),
      );
      const queries = ["contract", "damages"];
      const payload = parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries },
          context: createContext(),
          toolName: "search_case_law",
        }),
      );
      const stopped = {
        ...SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
        hint: "The search stopped before it finished, so there may be results it did not reach. Try a narrower search.",
      };
      const cursor = asTestRaw<{ nextCursor: string }>(payload).nextCursor;
      // The cursor pages the phrasing that has more; the hint says only what is
      // true beside it: the stopped one may have missed results.
      expect(payload).toMatchObject({
        paginationOutcome: stopped,
        searches: [
          { paginationOutcome: stopped },
          { paginationOutcome: SEARCH_PAGINATION_COMPLETE },
        ],
      });
      expect(cursor).toEqual(expect.any(String));

      // The stopped phrasing is not run again, and the page after still says
      // it stopped: no later page of the merged answer reads as complete.
      searchDecisionsHandlerMock.mockClear();
      const next = parseToolPayload(
        await handleMcpToolCall({
          args: {
            country: "CZE",
            queries,
            cursor,
          },
          context: createContext(),
          toolName: "search_case_law",
        }),
      );
      expect(
        searchDecisionsHandlerMock.mock.calls.map(
          (call) =>
            asTestRaw<{ body: { query: string } }>(call.at(0)).body.query,
        ),
      ).toEqual(["damages"]);
      expect(next).toMatchObject({
        paginationOutcome: stopped,
        nextCursor: null,
        searches: [
          { paginationOutcome: stopped },
          { paginationOutcome: SEARCH_PAGINATION_COMPLETE },
        ],
      });
    },
  );

  test("search_case_law returns a decision's version in the caller's reading order", async () => {
    const CZECH_VERSION_ID = "019dce0c-e98c-7000-a129-07b2b5486972";
    const ENGLISH_VERSION_ID = "019dce0c-e98c-7000-a129-07b2b5486973";
    const alternate = (language: string, id: string) => ({
      caseNumber: "C-51/17",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      country: "EU",
      court: "Soudní dvůr",
      decisionDate: "2018-09-20",
      id,
      language,
      slug: `c-51-17-${language}`,
    });
    const resultFor = async (
      args: Record<string, unknown>,
      context = createContext(),
    ) => {
      searchDecisionsHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        facets: null,
        hits: [
          {
            ...createCaseLawHit(DECISION_ID, "holding"),
            language: "pl",
            languageAlternates: [
              alternate("pl", DECISION_ID),
              alternate("cs", CZECH_VERSION_ID),
              alternate("en", ENGLISH_VERSION_ID),
            ],
          },
        ],
        nextCursor: null,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        queryUsed: "C-51/17",
        warnings: [],
      });
      const payload = parseToolPayload(
        await handleMcpToolCall({
          args: { country: "EU", queries: ["C-51/17"], ...args },
          context,
          toolName: "search_case_law",
        }),
      );
      return v
        .parse(
          v.object({ results: v.array(v.record(v.string(), v.unknown())) }),
          payload,
        )
        .results.at(0);
    };

    const preferred = await resultFor({ preferred_language: "cs" });
    expect(preferred).toMatchObject({
      decisionId: CZECH_VERSION_ID,
      language: "cs",
    });
    expect(preferred).not.toHaveProperty("source_url");

    // A caller who states no language, in an organization with no practice
    // jurisdictions, reads English where it is held; so does one whose
    // language the decision lacks. The snippet stays the matched one.
    for (const args of [{}, { preferred_language: "de" }]) {
      expect(await resultFor(args)).toMatchObject({
        decisionId: ENGLISH_VERSION_ID,
        language: "en",
        snippet: "holding",
      });
    }

    // An organization practising in Czechia reads the Czech version first.
    const czechPractice = createContext({
      scopedDb: createScopedDbMock({
        query: {
          organizationSettings: {
            findFirst: async () => ({
              practiceJurisdictions: [{ countryCode: "CZ", isPrimary: true }],
            }),
          },
        },
      }).scopedDb,
    });
    expect(await resultFor({}, czechPractice)).toMatchObject({
      decisionId: CZECH_VERSION_ID,
      language: "cs",
      snippet: "holding",
    });

    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: ["pl", "sk"].map((language, index) => ({
        ...createCaseLawHit(
          index === 0 ? DECISION_ID : "019ffc49-a0a8-7000-b0a0-d05079ac10cd",
          "holding",
        ),
        language,
        languageAlternates: [
          alternate(
            language,
            index === 0 ? DECISION_ID : "019ffc49-a0a8-7000-b0a0-d05079ac10cd",
          ),
          alternate("cs", CZECH_VERSION_ID),
        ],
      })),
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 2),
      queryUsed: "C-51/17",
      warnings: [],
    });
    const once = v.parse(
      v.object({ results: v.array(v.record(v.string(), v.unknown())) }),
      parseToolPayload(
        await handleMcpToolCall({
          args: {
            country: "EU",
            queries: ["C-51/17"],
            preferred_language: "cs",
          },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );
    expect(once.results.map(({ decisionId }) => decisionId)).toEqual([
      CZECH_VERSION_ID,
    ]);

    const filtered = await resultFor({
      language: "pl",
      preferred_language: "cs",
    });
    expect(filtered).toMatchObject({ decisionId: DECISION_ID, language: "pl" });
  });

  test("search_case_law carries a publisher link only through the link rule", async () => {
    const hitWith = (sourceUrl: string | null): DecisionHit => ({
      ...createCaseLawHit(DECISION_ID, "holding"),
      sourceUrl,
    });
    const linksOf = async (sourceUrl: string | null) => {
      searchDecisionsHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        facets: null,
        hits: [hitWith(sourceUrl)],
        nextCursor: null,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        queryUsed: "smlouva",
        warnings: [],
      });
      const payload = parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries: ["smlouva"] },
          context: createContext(),
          toolName: "search_case_law",
        }),
      );
      return v
        .parse(
          v.object({ results: v.array(v.record(v.string(), v.unknown())) }),
          payload,
        )
        .results.at(0);
    };

    const http = await linksOf("https://example.test/decision");
    expect(http).toHaveProperty("source_url", "https://example.test/decision");
    expect(http).not.toHaveProperty("sourceUrl");

    // A stored value the rule does not accept reaches the caller nowhere.
    const other = await linksOf("ftp://example.test/decision");
    expect(other).not.toHaveProperty("source_url");
    expect(other).not.toHaveProperty("sourceUrl");
    expect(JSON.stringify(other)).not.toContain("ftp://");

    const none = await linksOf(null);
    expect(none).not.toHaveProperty("source_url");
    expect(none).not.toHaveProperty("sourceUrl");
  });

  test("search_case_law warns where a citation count of zero is unknown", async () => {
    searchDecisionsHandlerMock.mockResolvedValue({
      ...answeredCaseLawSearchPage("smlouva"),
      hits: [
        {
          ...createCaseLawHit(DECISION_ID, "holding"),
          country: "CZE",
          citationCount: 2,
        },
        {
          ...createCaseLawHit(CITING_DECISION_ID, "holding"),
          country: "USA",
          citationCount: null,
        },
      ],
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 2),
    });
    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: { country: "CZE", queries: ["smlouva"] },
        context: createContext(),
        toolName: "search_case_law",
      }),
    );
    expect(payload).toMatchObject({
      results: [
        { country: "CZE", citationCount: 2 },
        { country: "USA", citationCount: 0 },
      ],
      searches: [
        {
          warnings: [
            {
              code: "citation_counts_unread",
              message: expect.stringContaining("a decision from USA is read"),
            },
          ],
        },
      ],
    });
  });

  test("search_case_law withholds a result's text when its source licence keeps it from AI use", async () => {
    const hit = {
      caseNumber: "29 Cdo 123/2024",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      citationAuthority: 1,
      citationCount: 0,
      country: "CZE",
      court: "Nejvyšší soud",
      courtAbbreviation: "NS",
      decisionDate: "2024-02-01",
      decisionId: DECISION_ID,
      decisionType: "judgment",
      decisionTypeKind: "judgment",
      identifiersOmitted: 0,
      courtTier: "supreme",
      createdAt: "2024-02-01T00:00:00.000Z",
      anchorId: null,
      ecli: null,
      identifiers: [
        {
          type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          value: "29 Cdo 123/2024",
        },
      ],
      headline: "Licensed <mark>passage</mark> text",
      language: "cs",
      headnote: {
        type: "present",
        text: "Licensed headnote text.",
        truncated: false,
      },
      keywords: { type: "keywords", items: ["Licensed keyword"], omitted: 0 },
      textAvailability: "available",
      textWithheldReason: null,
      matchingPassages: 1,
      match: "all_terms",
      matchedTerms: [],
      missingTerms: [],
      languageAlternates: [],
      slug: "stable-official-slug",
      sourceUrl: "https://example.test/decision",
    } as const satisfies DecisionHit;
    const search = async (textWithheldReason: "source_licence" | null) => {
      searchDecisionsHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        facets: null,
        hits: [{ ...hit, textWithheldReason }],
        nextCursor: null,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        queryUsed: "smlouva",
        warnings: [],
      });
      return await handleMcpToolCall({
        args: { country: "CZE", queries: ["smlouva"] },
        context: createContext(),
        toolName: "search_case_law",
      });
    };

    const withheld = await search("source_licence");
    expect(parseToolPayload(withheld)).toMatchObject({
      results: [
        {
          caseNumber: "29 Cdo 123/2024",
          excerpt: { type: "withheld", reason: "source_licence" },
          keywords: null,
          headnote: null,
        },
      ],
    });
    expect(JSON.stringify(withheld)).not.toContain("Licensed");

    // The same hit from a source that permits AI use keeps its text.
    const readable = await search(null);
    expect(parseToolPayload(readable)).toMatchObject({
      results: [
        {
          snippet: "Licensed passage text",
          keywords: { items: ["Licensed keyword"] },
          headnote: { text: "Licensed headnote text." },
        },
      ],
    });
  });

  const contractContext = () => createContext();

  test("an output with an undeclared key is stripped, returned, and logged as a defect", async () => {
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: {
        courtYear: null,
        court: [],
        // The handler answers off its own contract here on purpose:
        // a bucket field the output contract does not declare.
        year: asTestRaw<DecisionYearBuckets>([
          { count: 1, label: null, value: "2024", undeclared: true },
        ]),
        decisionType: [],
        source: [],
        language: [],
      },
      hits: [],
      nextCursor: null,
      total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
      queryUsed: "contract",
      warnings: [],
    });
    const logs = installRecordingLogger();
    try {
      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["contract"] },
        context: contractContext(),
        toolName: "search_case_law",
      });

      expect(result.isError).toBeUndefined();
      expect(parseToolPayload(result)).toMatchObject({
        facets: { year: [{ count: 1, label: null, value: "2024" }] },
      });
      expect(JSON.stringify(result)).not.toContain("undeclared");
      expect(
        logs.at("ERROR").map(({ message, attributes }) => ({
          message,
          defect: attributes?.["defect"],
          paths: attributes?.["paths"],
          source: attributes?.["source"],
          tool: attributes?.["tool"],
        })),
      ).toEqual([
        {
          message: "tool_output.contract_degraded",
          defect: "undeclared_fields",
          paths: "facets.year[].undeclared",
          source: "mcp",
          tool: "search_case_law",
        },
      ]);
    } finally {
      logs.restore();
    }
  });

  test("an output that violates a declared field of the tool's contract is logged as a defect", async () => {
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: {
        courtYear: null,
        court: [],
        // The handler answers off its own contract here on purpose:
        // a declared bucket field with the wrong type.
        year: asTestRaw<DecisionYearBuckets>([
          { count: "one", label: null, value: "2024" },
        ]),
        decisionType: [],
        source: [],
        language: [],
      },
      hits: [],
      nextCursor: null,
      total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
      queryUsed: "contract",
      warnings: [],
    });
    const logs = installRecordingLogger();
    try {
      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["contract"] },
        context: contractContext(),
        toolName: "search_case_law",
      });

      expect(result.isError).toBe(true);
      expect(parseToolPayload(result)).toMatchObject({
        error: { code: "internal_error" },
      });
      expect(
        logs.at("ERROR").map(({ message, attributes }) => ({
          message,
          tool: attributes?.["tool"],
          grade: attributes?.["failure.grade"],
          reason: attributes?.["failure.reason"],
        })),
      ).toEqual([
        {
          message: "mcp.output_contract_violated",
          tool: "search_case_law",
          grade: "defect",
          reason: "response_invalid",
        },
      ]);
    } finally {
      logs.restore();
    }
  });

  test("search_case_law returns the same payload in anonymized mode", async () => {
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: {
        courtYear: null,
        court: [],
        year: [],
        decisionType: [],
        source: [],
        language: [],
      },
      hits: [
        {
          caseNumber: "29 Cdo 123/2024",
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          citationAuthority: 1.75,
          citationCount: 7,
          country: "CZE",
          court: "Nejvyšší soud",
          courtAbbreviation: "NS",
          decisionDate: "2024-02-01",
          decisionId: DECISION_ID,
          decisionType: "judgment",
          decisionTypeKind: "judgment",
          identifiersOmitted: 0,
          courtTier: "supreme",
          createdAt: "2024-02-01T00:00:00.000Z",
          anchorId: null,
          ecli: "ECLI:CZ:NS:2024:29.CDO.123.2024.1",
          identifiers: [
            {
              type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
              value: "29 Cdo 123/2024",
            },
            {
              type: DECISION_IDENTIFIER_TYPES.ECLI,
              value: "ECLI:CZ:NS:2024:29.CDO.123.2024.1",
            },
          ],
          headline: "Relevant <mark>holding</mark>",
          textWithheldReason: null,
          language: "cs",
          languageAlternates: [],
          headnote: { type: "absent", reason: "not_published" },
          keywords: null,
          textAvailability: "available",
          matchingPassages: 1,
          match: "all_terms",
          matchedTerms: [],
          missingTerms: [],
          slug: "stable-official-slug",
          sourceUrl: "https://example.test/decision",
        },
      ],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
      queryUsed: "shareholder dispute",
      warnings: [],
    });

    const result = await handleMcpToolCall({
      args: { country: "CZE", queries: ["shareholder dispute"] },
      context: createContext(),
      mode: "anonymized",
      toolName: "search_case_law",
    });

    expect(parseToolPayload(result)).toEqual({
      headnotes: "included",
      facets: {
        courtYear: null,
        court: [],
        year: [],
        decisionType: [],
        source: [],
        language: [],
      },
      nextCursor: null,
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      searches: [
        {
          query: "shareholder dispute",
          queryUsed: "shareholder dispute",
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          warnings: [],
        },
      ],
      results: [
        {
          url: `${APP_BASE_URL}/law/cze/cases/nejvyssi-soud/stable-official-slug`,
          source_url: "https://example.test/decision",
          caseNumber: "29 Cdo 123/2024",
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          citationAuthority: 1.75,
          citationCount: 7,
          country: "CZE",
          court: "Nejvyšší soud",
          courtAbbreviation: "NS",
          decisionDate: "2024-02-01",
          decisionId: DECISION_ID,
          resourceName: `stella://resource/case_law_decision/id=${DECISION_ID}`,
          decisionType: "judgment",
          decisionTypeKind: "judgment",
          ecli: "ECLI:CZ:NS:2024:29.CDO.123.2024.1",
          language: "cs",
          matchedQueries: [0],
          headnote: null,
          keywords: null,
          textAvailability: "available",
          matchingPassages: 1,
          match: "all_terms",
          terms: { query: 0, matched: [], missing: [] },
          snippet: "Relevant holding",
        },
      ],
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
    });
    expect(anonymizeTextFieldsMock).not.toHaveBeenCalled();
  });

  test("search_case_law marks partial matches and warns when any were appended", async () => {
    const PARTIAL_ID = "f9c1f1a4-0a4f-4d7e-8a53-1d3b2f6a9e10";
    const baseHit = {
      identifiersOmitted: 0,
      courtTier: "supreme",
      createdAt: "2024-02-01T00:00:00.000Z",
      anchorId: null,
      caseNumber: "29 Cdo 123/2024",
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      citationAuthority: 1,
      citationCount: 1,
      country: "CZE",
      court: "Nejvyšší soud",
      courtAbbreviation: "NS",
      decisionDate: "2024-02-01",
      decisionId: DECISION_ID,
      decisionType: "judgment",
      decisionTypeKind: "judgment",
      ecli: null,
      identifiers: [
        {
          type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          value: "29 Cdo 123/2024",
        },
      ],
      headline: "<mark>holding</mark>",
      textWithheldReason: null,
      language: "cs",
      languageAlternates: [],
      headnote: { type: "absent", reason: "not_published" },
      keywords: null,
      textAvailability: "available",
      matchingPassages: 1,
      match: "all_terms",
      matchedTerms: [],
      missingTerms: [],
      slug: "stable-official-slug",
      sourceUrl: "https://example.test/decision",
    } satisfies DecisionHit;
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: [
        baseHit,
        {
          ...baseHit,
          decisionId: PARTIAL_ID,
          caseNumber: "29 Cdo 124/2024",
          slug: "other-official-slug",
          match: "some_terms",
          matchedTerms: [],
          missingTerms: [],
        },
      ],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
      queryUsed: "shareholder dispute",
      warnings: [],
    });

    const result = await handleMcpToolCall({
      args: { country: "CZE", queries: ["shareholder dispute"] },
      context: createContext(),
      toolName: "search_case_law",
    });

    const payload = v.parse(
      searchCaseLawPayloadSchema,
      parseToolPayload(result),
    );
    expect(
      payload.results.map(({ decisionId, match }) => ({ decisionId, match })),
    ).toEqual([
      { decisionId: DECISION_ID, match: "all_terms" },
      { decisionId: PARTIAL_ID, match: "some_terms" },
    ]);
    expect(payload.searches.at(0)?.warnings.map(({ code }) => code)).toEqual([
      "partial_matches_appended",
    ]);

    // Several phrasings: the warning counts the merged response. A partial
    // hit another phrasing matched in full is returned as all_terms and not
    // counted, and no phrasing claims the uncounted total or the first
    // phrasing's facets.
    const page = (
      hits: readonly {
        decisionId: string;
        match: "all_terms" | "some_terms";
        headline?: string;
      }[],
      queryUsed: string,
    ) => ({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: hits.map((hit, index) => ({
        ...baseHit,
        ...hit,
        caseNumber: `29 Cdo ${String(200 + index)}/2024`,
        slug: `slug-${hit.decisionId}`,
      })),
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
      queryUsed,
      warnings: [],
    });
    const OTHER_PARTIAL_ID = "018f0000-0000-7000-8000-0000000000c3";
    searchDecisionsHandlerMock
      .mockResolvedValueOnce(
        page(
          [
            { decisionId: DECISION_ID, match: "all_terms" },
            { decisionId: PARTIAL_ID, match: "some_terms" },
            { decisionId: OTHER_PARTIAL_ID, match: "some_terms" },
          ],
          "shareholder dispute",
        ),
      )
      .mockResolvedValueOnce(
        page([{ decisionId: PARTIAL_ID, match: "all_terms" }], "spor"),
      );
    const merged = v.parse(
      searchCaseLawPayloadSchema,
      parseToolPayload(
        await handleMcpToolCall({
          args: {
            country: "CZE",
            queries: ["shareholder dispute", "spor"],
          },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );
    expect(
      merged.results.find(({ decisionId }) => decisionId === PARTIAL_ID)?.match,
    ).toBe("all_terms");
    const [firstWarnings, secondWarnings] = merged.searches.map(
      ({ warnings }) =>
        warnings.filter(({ code }) => code === "partial_matches_appended"),
    );
    expect(firstWarnings).toHaveLength(1);
    expect(firstWarnings?.at(0)?.message).toContain("1 hit marked");
    expect(firstWarnings?.at(0)?.message).not.toContain("total and facets");
    expect(secondWarnings).toEqual([]);

    // Partial at rank 0 in one phrasing and full at rank 2 in the other: the
    // full occurrence represents it, with its own excerpt and its full-match
    // rank, so it sorts after the full match at rank 0, not before.
    searchDecisionsHandlerMock
      .mockResolvedValueOnce(
        page(
          [
            {
              decisionId: PARTIAL_ID,
              match: "some_terms",
              headline: "<mark>partial</mark> occurrence",
            },
          ],
          "shareholder dispute",
        ),
      )
      .mockResolvedValueOnce(
        page(
          [
            { decisionId: DECISION_ID, match: "all_terms" },
            { decisionId: OTHER_PARTIAL_ID, match: "all_terms" },
            {
              decisionId: PARTIAL_ID,
              match: "all_terms",
              headline: "<mark>full</mark> occurrence",
            },
          ],
          "spor",
        ),
      );
    const promoted = v.parse(
      searchCaseLawPayloadSchema,
      parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries: ["shareholder dispute", "spor"] },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );
    const representative = promoted.results.find(
      ({ decisionId }) => decisionId === PARTIAL_ID,
    );
    expect(representative?.match).toBe("all_terms");
    expect(representative?.snippet).toContain("full occurrence");
    expect(promoted.results.map(({ decisionId }) => decisionId)).toEqual([
      DECISION_ID,
      OTHER_PARTIAL_ID,
      PARTIAL_ID,
    ]);
  });

  test("pending public countries return typed unavailable through real MCP output contracts", async () => {
    const calls = [
      {
        call: async () =>
          await handleMcpToolCall({
            toolName: "search_case_law",
            args: { country: "AUT", queries: ["synthetic"] },
            context: createContext(),
            mode: "default",
          }),
        expectedDomain: "caseLaw",
      },
      {
        call: async () =>
          await handleMcpToolCall({
            toolName: "search_legislation",
            args: { country: "AUT", query: "synthetic" },
            context: createContext(),
            mode: "default",
          }),
        expectedDomain: "legislation",
      },
    ];
    for (const { expectedDomain, call } of calls) {
      const result = await call();
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: "unavailable",
        domain: expectedDomain,
        country: "AUT",
        reason: "pending_public",
      });
      expect(result.content).toContainEqual({
        type: "text",
        text: JSON.stringify(result.structuredContent),
      });
      expect(result.structuredContent).not.toHaveProperty("results");
    }
    expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
    expect(searchLegislationHandlerMock).not.toHaveBeenCalled();
  });

  // --- several phrasings in one call ---------------------------------------

  const createCaseLawHit = (
    decisionId: string,
    headline: string,
  ): DecisionHit => ({
    identifiersOmitted: 0,
    courtTier: "supreme",
    createdAt: "2024-02-01T00:00:00.000Z",
    anchorId: null,
    caseNumber: `case ${decisionId}`,
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    citationAuthority: 1,
    citationCount: 0,
    country: "CZE",
    court: "Nejvyšší soud",
    courtAbbreviation: "NS",
    decisionDate: "2024-02-01",
    decisionId,
    decisionType: "judgment",
    decisionTypeKind: "judgment",
    ecli: null,
    headline,
    textWithheldReason: null,
    identifiers: [
      {
        type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        value: `case ${decisionId}`,
      },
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
    slug: `slug-${decisionId}`,
    sourceUrl: "https://example.test/decision",
  });

  type MergedSearchPage = {
    facets: unknown;
    nextCursor: string | null;
    results: {
      decisionId: string;
      matchedQueries: number[];
      snippet: string | null;
    }[];
    total: { type: string };
  };

  test("search_case_law merges several phrasings by best rank", async () => {
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body: { query } }: { body: { query: string } }) => ({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        facets: {
          courtYear: null,
          court: [],
          year: [
            {
              value: query === "duty of care" ? "2024" : "2025",
              count: 3,
              label: null,
            },
          ],
          decisionType: [],
          source: [],
          language: [],
        },
        hits:
          query === "duty of care"
            ? [
                createCaseLawHit("dec-a", "a from first"),
                createCaseLawHit("dec-b", "b from first"),
                createCaseLawHit("dec-c", "c from first"),
              ]
            : [
                createCaseLawHit("dec-c", "c from second"),
                createCaseLawHit("dec-d", "d from second"),
              ],
        nextCursor: null,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 3),
        queryUsed: query,
        warnings: [],
      }),
    );

    const payload = asTestRaw<MergedSearchPage>(
      parseToolPayload(
        await handleMcpToolCall({
          args: {
            country: "CZE",
            limit: 10,
            queries: ["duty of care", "negligent breach"],
          },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );

    // dec-c ranks first in the second phrasing and both phrasings return it,
    // so it leads on rank and wins the rank-0 tie against dec-a. dec-b and
    // dec-d tie on rank 1 and on agreement, so their ids order them.
    expect(
      payload.results.map(({ decisionId, matchedQueries }) => [
        decisionId,
        matchedQueries,
      ]),
    ).toEqual([
      ["dec-c", [0, 1]],
      ["dec-a", [0]],
      ["dec-b", [0]],
      ["dec-d", [1]],
    ]);
    // The hit kept is the one from the query that ranked it highest.
    expect(payload.results.at(0)?.snippet).toBe("c from second");
    // Facets describe the first phrasing; overlapping counts are not summed.
    expect(payload.facets).toEqual({
      courtYear: null,
      court: [],
      year: [{ value: "2024", count: 3, label: null }],
      decisionType: [],
      source: [],
      language: [],
    });
    expect(payload.total).toMatchObject({
      type: SEARCH_TOTAL_TYPE.NOT_COUNTED,
    });
    // `limit` bounds the merged page, so each phrasing was asked for half.
    expect(
      searchDecisionsHandlerMock.mock.calls.map(
        (call) => asTestRaw<{ body: { limit: number } }>(call.at(0)).body.limit,
      ),
    ).toEqual([5, 5]);
  });

  test("search_case_law emits one agent grammar note naming all phrasings' dropped words", async () => {
    const phrasings = [
      { query: "náhrada za škodu vůči zaměstnavateli", words: ["za", "vůči"] },
      { query: "odpovědnost vůči zaměstnavateli", words: ["vůči"] },
      { query: "nárok na náhradu za škodu", words: ["na", "za"] },
      { query: "náhrada na opravu", words: ["na"] },
    ];
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body: { query } }: { body: { query: string } }) => {
        const phrasing = phrasings.find((entry) => entry.query === query);
        if (phrasing === undefined) {
          return panic("Expected one of the requested search phrasings");
        }
        return {
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          facets: null,
          hits: [createCaseLawHit(`dec-${query}`, query)],
          nextCursor: null,
          total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
          queryUsed: query,
          warnings: [functionWordsWarning(phrasing.words)],
        };
      },
    );

    const payload = v.parse(
      SEARCH_CASE_LAW_PROJECTION,
      parseToolPayload(
        await handleMcpToolCall({
          args: {
            country: "CZE",
            queries: phrasings.map(({ query }) => query),
          },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );
    if (!("searches" in payload)) {
      panic("Expected search results from the injected handler");
    }
    expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(phrasings.length);
    expect(payload.searches).toHaveLength(phrasings.length);
    expect(payload.searches.flatMap(({ warnings }) => warnings)).toEqual([
      { ...functionWordsWarning(["za", "vůči", "na"]), audience: "agent" },
    ]);
    expect(
      payload.searches.slice(1).every(({ warnings }) => warnings.length === 0),
    ).toBe(true);
  });

  test("search_case_law returns source facet buckets with their count type", async () => {
    const sourceFacets = [
      {
        value: "source-a",
        label: "Source A",
        count: 1000,
        countType: FACET_COUNT_TYPE.AT_LEAST,
      },
      {
        value: "source-b",
        label: "Source B",
        count: 2,
        countType: FACET_COUNT_TYPE.EXACT,
      },
    ];
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body: { query } }: { body: { query: string } }) => ({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        facets: {
          courtYear: null,
          court: [],
          year: [],
          decisionType: [],
          source: sourceFacets,
          language: [],
        },
        hits: [createCaseLawHit("dec-a", "a")],
        nextCursor: null,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        queryUsed: query,
        warnings: [],
      }),
    );

    const result = await handleMcpToolCall({
      args: { country: "CZE", limit: 10, queries: ["duty of care"] },
      context: createContext(),
      toolName: "search_case_law",
    });

    expect(result.isError).not.toBe(true);
    const payload = asTestRaw<MergedSearchPage>(parseToolPayload(result));
    expect(payload.facets).toEqual({
      courtYear: null,
      court: [],
      year: [],
      decisionType: [],
      source: sourceFacets,
      language: [],
    });
  });

  test("search_case_law resumes each phrasing from its own sub-cursor", async () => {
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body: { query } }: { body: { query: string } }) => ({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        facets: null,
        hits: [createCaseLawHit(`dec-${query}`, query)],
        nextCursor: query === "first" ? "engine-first-2" : null,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        queryUsed: query,
        warnings: [],
      }),
    );

    const firstPage = asTestRaw<MergedSearchPage>(
      parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries: ["first", "second"] },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );
    expect(firstPage.nextCursor).toBe(
      encodePaginationCursor(["engine-first-2", null]),
    );

    searchDecisionsHandlerMock.mockClear();
    const { observer } = await handleMcpToolCallWithCapturedObserver({
      args: {
        country: "CZE",
        cursor: firstPage.nextCursor ?? panic("Expected a next cursor"),
        queries: ["first", "second"],
      },
      context: createContext(),
      toolName: "search_case_law",
    });

    // The exhausted phrasing is not re-run, and the other resumes where its
    // own page ended.
    expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(1);
    expect(searchDecisionsHandlerMock).toHaveBeenCalledWith({
      body: expect.objectContaining({
        cursor: "engine-first-2",
        query: "first",
      }),
      caseLawDb: caseLawPublicReadDb,
      observer,
      signal: expect.any(AbortSignal),
      callScope: expect.any(Object),
    });
  });

  describe("a public search answers inside its call", () => {
    const answered = (query: string) => ({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: [createCaseLawHit(`dec-${query}`, query)],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
      queryUsed: query,
      warnings: [],
    });

    test("identical searches each run and answer their page, never a token", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          await Promise.resolve(answered(query)),
      );
      const context = createContext();
      const calls = await Promise.all(
        Array.from(
          { length: 5 },
          async () =>
            await handleMcpToolCall({
              args: { country: "CZE", queries: ["contract"] },
              context,
              toolName: "search_case_law",
            }),
        ),
      );
      for (const call of calls) {
        expect(call.isError).not.toBe(true);
        const payload = asTestRaw<Record<string, unknown>>(
          parseToolPayload(call),
        );
        expect(payload).not.toHaveProperty("status");
        expect(payload).not.toHaveProperty("continuationToken");
        expect(JSON.stringify(payload)).toContain("dec-contract");
      }
      expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(5);
    });

    test("a call repeated with an earlier continuation_token answers as a fresh call", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          await Promise.resolve(answered(query)),
      );
      const context = createContext();
      const fresh = await handleMcpToolCall({
        args: { country: "CZE", queries: ["contract"] },
        context,
        toolName: "search_case_law",
      });
      const repeated = await handleMcpToolCall({
        args: {
          country: "CZE",
          queries: ["contract"],
          continuation_token: "0".repeat(32),
        },
        context,
        toolName: uncheckedMcpToolName(
          "search_case_law",
          "sends continuation_token, which the listing keeps for one stable release and the handler never reads",
        ),
      });
      expect(repeated.isError).not.toBe(true);
      expect(parseToolPayload(repeated)).toEqual(parseToolPayload(fresh));
      expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(2);
    });

    describe("the OpenAI-compatible search", () => {
      type CompatPage = {
        results: { id: string }[];
        nextCursor: string | null;
        paginationOutcome?: unknown;
      };
      const compatSearch = async (
        context: AuthorizedMcpRequestContext,
        args: McpToolCallInput<"search">,
      ) => await handleMcpToolCall({ args, context, toolName: "search" });

      test("builds each compatibility page from the current search answer", async () => {
        let current = "before";
        searchDecisionsHandlerMock.mockImplementation(async () =>
          answered(current),
        );
        const searchIds = async () => {
          const result = await compatSearch(createContext(), {
            query: "náhrada",
          });
          expect(result.isError).not.toBe(true);
          return asTestRaw<CompatPage>(parseToolPayload(result)).results.map(
            ({ id }) => id,
          );
        };
        expect(await searchIds()).toContain("decision:dec-before");
        current = "after";
        const ids = await searchIds();
        expect(ids).toContain("decision:dec-after");
        expect(ids).not.toContain("decision:dec-before");
      });

      test("forwards the admitted case-law revision to the underlying search", async () => {
        searchDecisionsHandlerMock.mockImplementation(async () =>
          answered("available"),
        );
        const caseLawVisibilityRevision = "42";
        const result = await compatSearch(
          { ...createContext(), caseLawVisibilityRevision },
          { query: "náhrada" },
        );
        expect(result.isError).not.toBe(true);
        expect(searchDecisionsHandlerMock).toHaveBeenCalledWith(
          expect.objectContaining({ caseLawVisibilityRevision }),
        );
      });

      test("reads matters and the corpus under one caller slot", async () => {
        let slots = 0;
        let leases = 0;
        let slotsDuringMatterRead = -1;
        let slotsAtCorpusRead = -1;
        searchDecisionsHandlerMock.mockImplementation(
          async ({ body: { query } }: { body: { query: string } }) => {
            slotsAtCorpusRead = slots;
            return await Promise.resolve(answered(query));
          },
        );
        const context = createContext();
        const result = await compatSearch(
          {
            ...context,
            testDependencies: {
              ...context.testDependencies,
              getSearchReader: () => ({
                search: async () => {
                  slotsDuringMatterRead = slots;
                  return await Promise.resolve({
                    hits: [],
                    facets: { kind: [], workspace: [] },
                    totalCount: 0,
                    nextCursor: null,
                  });
                },
                searchContent: mock(async () => ({ hits: [], totalCount: 0 })),
              }),
              admitPublicRead: async ({ run }) => {
                slots += 1;
                leases += 1;
                const value = await run(new AbortController().signal);
                slots -= 1;
                return Result.ok({ status: "leased" as const, value });
              },
            },
          },
          { query: "náhrada" },
        );
        expect(result.isError).not.toBe(true);
        expect(leases).toBe(1);
        expect(slotsDuringMatterRead).toBe(1);
        expect(slotsAtCorpusRead).toBe(1);
      });

      test("a cursor that asked for the same page again is refused with how to start over", async () => {
        const cursor = encodePaginationCursor([
          null,
          {},
          {},
          "01900000-0000-7000-8000-000000000000",
        ]);
        const result = await compatSearch(createContext(), {
          query: "náhrada",
          cursor,
        });
        expect(result.isError).toBe(true);
        const { error } = asTestRaw<{
          error: { code: string; hint: string };
        }>(parseToolPayload(result));
        expect(error.code).toBe("validation_error");
        expect(error.hint).toContain("without cursor");
        expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
      });
    });
  });

  describe("a phrasing that runs out of its time budget", () => {
    const timedOut = () =>
      new HttpStatusResponse(503, {
        code: PUBLIC_READ_TIMEOUT_CODE,
        message: "Public read timed out. Please try again.",
      });
    const answered = (query: string, nextCursor: string | null) => ({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      facets: null,
      hits: [createCaseLawHit(`dec-${query}`, query)],
      nextCursor,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
      queryUsed: query,
      warnings: [],
    });
    // The time-budget outcome is the agent tool's own, wider than the
    // contract's HTTP pagination outcome, so the page reads it as sent.
    type PartialPage = MergedSearchPage & {
      paginationOutcome: ToolSearchPaginationOutcome;
      searches: {
        query: string;
        paginationOutcome: ToolSearchPaginationOutcome;
        warnings: { code: string; hint: string }[];
      }[];
    };

    const SHORT_COUNTS = {
      allTerms: 1,
      terms: [
        { term: "loajalita", count: 812 },
        { term: "odklonil", count: 4 },
      ],
      countType: FACET_COUNT_TYPE.ESTIMATE,
    };
    const partialUnread = (query: string) =>
      ({
        ...answered(query, null),
        hitOrder: "all_words_first",
        relaxedHitCount: 0,
        termDecisionCounts: SHORT_COUNTS,
        paginationOutcome: SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
      }) satisfies Partial<DecisionPage>;

    test("names the phrasing whose partial matches went unread", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          query === "short"
            ? partialUnread(query)
            : { ...answered(query, null), relaxedHitCount: 0 },
      );

      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["full", "short"] },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(result.isError).not.toBe(true);
      const page = asTestRaw<PartialPage>(parseToolPayload(result));
      expect(page.searches.at(0)?.warnings).toEqual([]);
      const warnings = page.searches.at(1)?.warnings ?? [];
      expect(warnings.map(({ code }) => code)).toEqual([
        "partial_matches_unread",
      ]);
      expect(JSON.stringify(warnings)).toContain('\\"short\\"');
      expect(warnings.at(0)?.hint).toContain("nextCursor");
      // Which word is rare reaches the agent beside the phrasing it belongs to.
      expect(
        asTestRaw<{ searches: { termDecisionCounts?: unknown }[] }>(
          page,
        ).searches.map(({ termDecisionCounts }) => termDecisionCounts),
      ).toEqual([undefined, SHORT_COUNTS]);
      // Never complete: the merged page says what stopped it.
      expect(page.paginationOutcome).toEqual(
        SEARCH_PAGINATION_TRUNCATED_PARTIAL_MATCHES_BUDGET,
      );
    });

    test.each([
      ["one phrasing", ["short"]],
      ["several phrasings", ["full", "short"]],
    ] as const)(
      "the cursor of a page with unread partial matches reruns that phrasing (%s)",
      async (_name, queries) => {
        searchDecisionsHandlerMock.mockImplementation(
          async ({ body: { query } }: { body: { query: string } }) =>
            query === "short"
              ? partialUnread(query)
              : { ...answered(query, null), relaxedHitCount: 0 },
        );
        const first = asTestRaw<PartialPage>(
          parseToolPayload(
            await handleMcpToolCall({
              args: { country: "CZE", queries: [...queries] },
              context: createContext(),
              toolName: "search_case_law",
            }),
          ),
        );
        // The strict scan had ended, so the engine gave no cursor; the
        // tool's own cursor is what keeps the phrasing open.
        expect(first.nextCursor).not.toBeNull();

        searchDecisionsHandlerMock.mockClear();
        searchDecisionsHandlerMock.mockImplementation(
          async ({ body: { query } }: { body: { query: string } }) =>
            ({
              ...answered(query, null),
              hitOrder: "all_words_first",
              relaxedHitCount: 0,
            }) satisfies Partial<DecisionPage>,
        );
        const second = asTestRaw<PartialPage>(
          parseToolPayload(
            await handleMcpToolCall({
              args: {
                country: "CZE",
                queries: [...queries],
                cursor: first.nextCursor ?? "",
              },
              context: createContext(),
              toolName: "search_case_law",
            }),
          ),
        );
        // Only the unread phrasing runs again, and from its first page,
        // which is where its partial phase runs.
        const bodies = searchDecisionsHandlerMock.mock.calls.map(
          ([{ body }]) => body,
        );
        expect(bodies.map(({ query }) => query)).toEqual(["short"]);
        expect(bodies.at(0)?.cursor).toBeUndefined();
        expect(second.paginationOutcome).toEqual(SEARCH_PAGINATION_COMPLETE);
        expect(second.nextCursor).toBeNull();
      },
    );

    test("leaves the phrasings that finished on the page and says it timed out", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          query === "slow" ? timedOut() : answered(query, null),
      );

      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["fast", "slow"] },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(result.isError).not.toBe(true);
      const page = asTestRaw<PartialPage>(parseToolPayload(result));
      expect(page.results.map(({ decisionId }) => decisionId)).toEqual([
        "dec-fast",
      ]);
      // The page is not the whole answer, and the slow phrasing is named
      // rather than left to read as "found nothing".
      expect(page.paginationOutcome).toEqual(
        SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
      );
      const slow = page.searches.at(1);
      expect(slow?.query).toBe("slow");
      expect(slow?.paginationOutcome).toEqual(
        SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
      );
      expect(slow?.warnings.map(({ code }) => code)).toEqual([
        "phrasing_timed_out",
      ]);
      // The slow phrasing's first page never ran, so the cursor carries it as
      // pending rather than ended.
      expect(page.nextCursor).toBe(encodePaginationCursor([null, ""]));
      expect(slow?.warnings.at(0)?.hint).toContain("nextCursor");
      expect(page.searches.at(0)?.paginationOutcome).toEqual(
        SEARCH_PAGINATION_COMPLETE,
      );
    });

    test("resumes a phrasing whose first page never ran from the returned cursor", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          query === "slow" ? timedOut() : answered(query, "engine-fast-2"),
      );
      const interrupted = asTestRaw<PartialPage>(
        parseToolPayload(
          await handleMcpToolCall({
            args: { country: "CZE", queries: ["fast", "slow"] },
            context: createContext(),
            toolName: "search_case_law",
          }),
        ),
      );
      expect(interrupted.nextCursor).toBe(
        encodePaginationCursor(["engine-fast-2", ""]),
      );

      searchDecisionsHandlerMock.mockClear();
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          answered(`${query} resumed`, null),
      );
      const resumed = asTestRaw<PartialPage>(
        parseToolPayload(
          await handleMcpToolCall({
            args: {
              country: "CZE",
              cursor: interrupted.nextCursor ?? undefined,
              queries: ["fast", "slow"],
            },
            context: createContext(),
            toolName: "search_case_law",
          }),
        ),
      );

      const cursorByQuery = new Map(
        searchDecisionsHandlerMock.mock.calls.map(
          ([{ body }]) => [body.query, body.cursor] as const,
        ),
      );
      expect(cursorByQuery.get("fast")).toBe("engine-fast-2");
      // Absent, not the marker: a first page carries no engine cursor.
      expect(cursorByQuery.has("slow")).toBe(true);
      expect(cursorByQuery.get("slow")).toBeUndefined();
      expect(resumed.paginationOutcome).toEqual(SEARCH_PAGINATION_COMPLETE);
      expect(resumed.nextCursor).toBeNull();
    });

    const budgetExpiry = () =>
      runWithinRequestLatencyBudget(
        { label: "search_case_law", budgetMs: 8000 },
        () =>
          requestBudgetExpiry(new Error("private read diagnostics"), {
            clampedTimeout: true,
          }) ?? panic("A budget expiry inside a scope is always attributed"),
      );

    test("records a thrown timeout beside a phrasing that finished", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) => {
          if (query === "slow") {
            throw budgetExpiry();
          }
          return answered(query, null);
        },
      );
      const logs = installRecordingLogger();
      try {
        const result = await handleMcpToolCall({
          args: { country: "CZE", queries: ["fast", "slow"] },
          context: createContext(),
          toolName: "search_case_law",
        });

        expect(result.isError).not.toBe(true);
        expect(logs.at("WARN").map(({ message }) => message)).toContain(
          "mcp.case_law_search_timeout",
        );
      } finally {
        logs.restore();
      }
    });

    test("isolates a phrasing the request's deadline ended on a database read", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) => {
          if (query === "slow") {
            throw budgetExpiry();
          }
          return answered(query, null);
        },
      );

      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["fast", "slow"] },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(result.isError).not.toBe(true);
      const page = asTestRaw<PartialPage>(parseToolPayload(result));
      expect(page.results.map(({ decisionId }) => decisionId)).toEqual([
        "dec-fast",
      ]);
      expect(page.paginationOutcome).toEqual(
        SEARCH_PAGINATION_TRUNCATED_TIME_BUDGET,
      );
      expect(page.searches.at(1)?.warnings.map(({ code }) => code)).toEqual([
        "phrasing_timed_out",
      ]);
      expect(JSON.stringify(result)).not.toContain("private read diagnostics");
    });

    test("answers a typed timeout when every phrasing hit the deadline, however it expired", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) => {
          if (query === "thrown") {
            throw budgetExpiry();
          }
          return timedOut();
        },
      );

      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["thrown", "answered"] },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(validationEnvelope(result)).toMatchObject({
        code: "public_read_timeout",
        retryable: false,
      });
      expect(JSON.stringify(result)).not.toContain("private read diagnostics");
    });

    test("stops each phrasing a reserve before its call's deadline", async () => {
      const budgetsSeen: (number | undefined)[] = [];
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) => {
          budgetsSeen.push(remainingRequestBudgetMs());
          return answered(query, null);
        },
      );

      // The MCP server opens the call's latency scope at its response
      // deadline; the reserve is 1 s of it.
      const deadlineMs = mcpToolLatencyBudgetMs("search_case_law");
      await runWithinRequestLatencyBudget(
        { label: "search_case_law", budgetMs: deadlineMs },
        async () =>
          await handleMcpToolCall({
            args: { country: "CZE", queries: ["one", "two"] },
            context: createContext(),
            toolName: "search_case_law",
          }),
      );

      expect(budgetsSeen).toHaveLength(2);
      for (const budget of budgetsSeen) {
        expect(budget).toBeLessThanOrEqual(deadlineMs - 1000);
        expect(budget).toBeGreaterThan(deadlineMs - 5000);
      }
    });

    test("keeps a timed-out continuation in the cursor, so the next page retries it", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          query === "slow" ? timedOut() : answered(query, "engine-fast-2"),
      );

      const page = asTestRaw<PartialPage>(
        parseToolPayload(
          await handleMcpToolCall({
            args: {
              country: "CZE",
              cursor: encodePaginationCursor([
                "engine-fast-1",
                "engine-slow-2",
              ]),
              queries: ["fast", "slow"],
            },
            context: createContext(),
            toolName: "search_case_law",
          }),
        ),
      );

      // The slow phrasing keeps the cursor it ran from, so passing the
      // returned cursor runs that page again; the hint says so.
      expect(page.nextCursor).toBe(
        encodePaginationCursor(["engine-fast-2", "engine-slow-2"]),
      );
      expect(page.searches.at(1)?.warnings.at(0)?.hint).toContain(
        "returned nextCursor",
      );
    });

    test("answers the narrowing timeout when no phrasing finished", async () => {
      searchDecisionsHandlerMock.mockImplementation(async () => timedOut());

      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["one", "two"] },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(validationEnvelope(result)).toMatchObject({
        code: "public_read_timeout",
        retryable: false,
      });
    });

    test.each([
      { status: 400, code: "validation_error", message: "Invalid country" },
      { status: 500, code: "internal_error", message: "Tool execution failed" },
    ] as const)(
      "a $status from the search answers in the typed envelope",
      async ({ status, code, message }) => {
        searchDecisionsHandlerMock.mockImplementation(
          async () =>
            new HttpStatusResponse(status, { message: "Invalid country" }),
        );

        const result = await handleMcpToolCall({
          args: { country: "CZE", queries: ["broken"] },
          context: createContext(),
          toolName: "search_case_law",
        });

        expect(result.isError).toBe(true);
        expect(validationEnvelope(result)).toMatchObject({ code, message });
      },
    );

    test("any other phrasing failure still fails the call", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          query === "broken"
            ? new HttpStatusResponse(500, { message: "Case-law search failed" })
            : answered(query, null),
      );

      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["fast", "broken"] },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(result.isError).toBe(true);
    });

    test("a thrown failure that is not the time budget still fails the call", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) => {
          if (query === "broken") {
            throw new Error("private failure detail");
          }
          return answered(query, null);
        },
      );

      const result = await handleMcpToolCall({
        args: { country: "CZE", queries: ["fast", "broken"] },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(validationEnvelope(result)["code"]).toBe("internal_error");
      expect(JSON.stringify(result)).not.toContain("private failure detail");
    });

    test("two timed-out continuations each keep their own note", async () => {
      searchDecisionsHandlerMock.mockImplementation(
        async ({ body: { query } }: { body: { query: string } }) =>
          query === "fast" ? answered(query, null) : timedOut(),
      );

      const page = asTestRaw<PartialPage>(
        parseToolPayload(
          await handleMcpToolCall({
            args: {
              country: "CZE",
              cursor: encodePaginationCursor(["engine-fast-1", "a-2", "b-2"]),
              queries: ["fast", "slow a", "slow b"],
            },
            context: createContext(),
            toolName: "search_case_law",
          }),
        ),
      );

      // The call keeps each distinct note once, so each names its phrasing.
      for (const query of ["slow a", "slow b"]) {
        const search = page.searches.find((entry) => entry.query === query);
        expect(search?.warnings.map(({ code }) => code)).toEqual([
          "phrasing_timed_out",
        ]);
      }
    });
  });

  test("search_case_law reports what an exhausted phrasing required", async () => {
    // A phrasing that ended on an earlier page runs nothing here, so there is
    // no page to read `queryUsed` off. Echoing the phrasing as sent would
    // claim every one of its words was required, which is the opposite of
    // what page one did with it.
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body: { query } }: { body: { query: string } }) => ({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        facets: null,
        hits: [createCaseLawHit(`dec-${query}`, query)],
        nextCursor: query.startsWith("dluh") ? "engine-dluh-2" : null,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        queryUsed: query,
        warnings: [],
      }),
    );
    const queries = ["dluh na nájemném", "výpověď z nájmu"];

    const firstPage = asTestRaw<MergedSearchPage>(
      parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );

    const secondPage = asTestRaw<{
      searches: {
        query: string;
        queryUsed: string;
        paginationOutcome: SearchPaginationOutcome;
        warnings: readonly unknown[];
      }[];
    }>(
      parseToolPayload(
        await handleMcpToolCall({
          args: {
            country: "CZE",
            cursor: firstPage.nextCursor ?? panic("Expected a next cursor"),
            queries,
          },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );

    expect(secondPage.searches).toEqual([
      {
        query: "dluh na nájemném",
        queryUsed: "dluh na nájemném",
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        warnings: [],
      },
      {
        query: "výpověď z nájmu",
        queryUsed: "výpověď nájmu",
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        warnings: [],
      },
    ]);
  });

  test("search_case_law accepts back the longest cursor its engine can emit", async () => {
    // Maximum group exclusions and dictionary identity must survive the
    // merged envelope and validate when the client sends it back.
    const longestEngineCursor = encodeCorpusSearchCursor({
      dictionary: { type: "dictionary", contentHash: "a".repeat(64) },
      excludedGroups: Array.from(
        { length: LIMITS.corpusIndexSearchMaxExcludedGroups },
        (_, index) => corpusSearchGroupToken(`judgment-${index}`),
      ),
      id: "00000000-0000-4000-8000-000000000001",
      rankingMode: "bm25-ratio",
      score: Number.MAX_VALUE,
      sort: "relevance",
      target: "a".repeat(32),
      windowStart: 9_999_999_999,
    });
    expect(longestEngineCursor.length).toBeGreaterThan(
      CORPUS_SEARCH_CURSOR_MAX_LENGTH,
    );
    expect(longestEngineCursor.length).toBeLessThanOrEqual(
      CORPUS_SEARCH_CURSOR_WITH_GROUPS_MAX_LENGTH,
    );
    searchDecisionsHandlerMock.mockImplementation(
      async ({ body: { query } }: { body: { query: string } }) => ({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        facets: null,
        hits: [createCaseLawHit("dec-a", "a")],
        nextCursor: longestEngineCursor,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        queryUsed: query,
        warnings: [],
      }),
    );

    const queries = Array.from(
      { length: LIMITS.caseLawSearchQueriesMax },
      (_unused, index) => `phrasing ${String(index)}`,
    );
    const firstPage = asTestRaw<MergedSearchPage>(
      parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries },
          context: createContext(),
          toolName: "search_case_law",
        }),
      ),
    );
    const emitted = firstPage.nextCursor ?? panic("Missing merged cursor");
    // Against the advertised bound, not a constant restated here: the contract
    // a client validates against is the one that has to accept this.
    const advertised = asTestRaw<{
      properties: { cursor: { maxLength: number } };
    }>(
      (await listMcpTools(createContext())).find(
        (tool) => tool.name === "search_case_law",
      )?.inputSchema,
    );
    expect(emitted.length).toBeLessThanOrEqual(
      advertised.properties.cursor.maxLength,
    );

    const { result: continued, observer } =
      await handleMcpToolCallWithCapturedObserver({
        args: { country: "CZE", cursor: emitted, queries },
        context: createContext(),
        toolName: "search_case_law",
      });
    expect(continued.isError).toBeUndefined();
    expect(searchDecisionsHandlerMock).toHaveBeenLastCalledWith({
      body: expect.objectContaining({ cursor: longestEngineCursor }),
      caseLawDb: caseLawPublicReadDb,
      observer,
      signal: expect.any(AbortSignal),
      callScope: expect.any(Object),
    });
  });

  test("search_case_law rejects a cursor issued for another query count", async () => {
    const result = await handleMcpToolCall({
      args: {
        country: "CZE",
        cursor: encodePaginationCursor(["engine-first-2", null]),
        queries: ["first", "second", "third"],
      },
      context: createContext(),
      toolName: "search_case_law",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "cursor",
        reason: "foreign_cursor",
        message: "This cursor continues 2 queries; the call carries 3.",
      },
    ]);
    expect(error["hint"]).toContain("same 2 queries");
    expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
  });

  // A deployment feature flag gates BOTH surfaces of a tagged tool: the
  // advertised list and dispatch. The case-law tools carry FEATURE_PUBLIC_LAW,
  // matching the public-routes gate on their backing corpus. Dev deployments
  // bypass the gate so local work is never blocked. The env object is mutated
  // in place (same approach the rest of this suite uses) and restored in a
  // finally so the flip cannot leak into a neighbouring test.
  const withPublicLaw = async (
    {
      featurePublicLaw,
      localDevOpen,
    }: { featurePublicLaw: boolean; localDevOpen: boolean },
    run: () => Promise<void>,
  ) => {
    const previousFeaturePublicLaw = env.FEATURE_PUBLIC_LAW;
    testState.setConfig("FEATURE_PUBLIC_LAW", featurePublicLaw);
    const restoreRuntimeMode = setRuntimeModeForTesting({
      mode: localDevOpen ? RUNTIME_MODE.open : RUNTIME_MODE.strict,
    });
    try {
      await run();
    } finally {
      testState.setConfig("FEATURE_PUBLIC_LAW", previousFeaturePublicLaw);
      restoreRuntimeMode();
    }
  };

  test("hides feature-gated tools from the list when the flag is off outside dev", async () => {
    await withPublicLaw(
      { featurePublicLaw: false, localDevOpen: false },
      async () => {
        const toolNames = (await listMcpTools(createContext())).map(
          (tool) => tool.name,
        );

        expect(toolNames).not.toContain("search_case_law");
        expect(toolNames).not.toContain("read_case_law_decision");
        // Untagged tools stay listed: the gate only drops flagged tools.
        expect(toolNames).toContain("list_matters");
      },
    );
  });

  test("lists feature-gated tools once the flag is on", async () => {
    await withPublicLaw(
      { featurePublicLaw: true, localDevOpen: false },
      async () => {
        const toolNames = (await listMcpTools(createContext())).map(
          (tool) => tool.name,
        );

        expect(toolNames).toContain("search_case_law");
        expect(toolNames).toContain("read_case_law_decision");
      },
    );
  });

  test("lists feature-gated tools in dev even when the flag is off", async () => {
    await withPublicLaw(
      { featurePublicLaw: false, localDevOpen: true },
      async () => {
        const toolNames = (await listMcpTools(createContext())).map(
          (tool) => tool.name,
        );

        expect(toolNames).toContain("search_case_law");
        expect(toolNames).toContain("read_case_law_decision");
      },
    );
  });

  test("rejects dispatch of a feature-gated tool when the flag is off outside dev", async () => {
    await withPublicLaw(
      { featurePublicLaw: false, localDevOpen: false },
      async () => {
        const result = await handleMcpToolCall({
          args: { country: "CZE", queries: ["shareholder dispute"] },
          context: createContext(),
          toolName: "search_case_law",
        });

        expectErrorEnvelope(result, {
          code: "feature_disabled",
          message: "This feature is not enabled on this deployment",
          hint: featureDisabledHint("FEATURE_PUBLIC_LAW"),
        });
        // The gate short-circuits before the backing handler runs, so guessing
        // the tool name cannot reach the corpus.
        expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
      },
    );
  });

  test("dispatches a feature-gated tool once the flag is on", async () => {
    await withPublicLaw(
      { featurePublicLaw: true, localDevOpen: false },
      async () => {
        searchDecisionsHandlerMock.mockResolvedValue({
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          facets: {
            courtYear: null,
            court: [],
            year: [],
            decisionType: [],
            source: [],
            language: [],
          },
          hits: [
            {
              caseNumber: "29 Cdo 123/2024",
              caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
              citationAuthority: 0,
              citationCount: 7,
              country: "CZE",
              court: "Nejvyšší soud",
              courtAbbreviation: "NS",
              decisionDate: "2024-02-01",
              decisionId: DECISION_ID,
              decisionType: "judgment",
              decisionTypeKind: "judgment",
              identifiersOmitted: 0,
              courtTier: "supreme",
              createdAt: "2024-02-01T00:00:00.000Z",
              anchorId: null,
              ecli: null,
              headline: null,
              textWithheldReason: null,
              identifiers: [
                {
                  type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                  value: "29 Cdo 123/2024",
                },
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
              slug: "stable-official-slug",
              sourceUrl: "https://example.test/decision",
            },
          ],
          nextCursor: null,
          total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
          queryUsed: "shareholder dispute",
          warnings: [],
        });

        const result = await handleMcpToolCall({
          args: { country: "CZE", queries: ["shareholder dispute"] },
          context: createContext(),
          toolName: "search_case_law",
        });

        // The gate opened: the backing handler ran instead of the not-enabled
        // rejection, which would short-circuit before any handler call. With the
        // flag on, app URLs resolve just as in dev.
        expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(1);
        expect(parseToolPayload(result)).toMatchObject({
          results: [
            {
              url: `${APP_BASE_URL}/law/cze/cases/nejvyssi-soud/stable-official-slug`,
              decisionId: DECISION_ID,
              resourceName: `stella://resource/case_law_decision/id=${DECISION_ID}`,
            },
          ],
          total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 1),
        });
      },
    );
  });

  test("an empty precedent citator still reports the decision's cassation review", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue({
      type: "page",
      decisionId: "01a03050-4387-76b6-aae3-4b05db9a0238",
      page: {
        items: [],
        nextCursor: null,
        limit: 5,
        tracking: "partly_tracked",
        linkedOnlyByEcli: [],
        doctrineAvailability: "available",
      },
    });
    const evidence = {
      status: "upheld" as const,
      basis: "available_corpus" as const,
      reviewedBy: [
        {
          reviewingDecisionId: "019dd78d-2e0c-7000-955a-63d713b246ba",
          reviewingCaseNumber: "7 As 32/2025-30",
          reviewingCourt: "Nejvyšší správní soud",
          reviewedDecisionId: "01a03050-4387-76b6-aae3-4b05db9a0238",
          reviewedCaseNumber: "25 A 20/2024-35",
          reviewedCourt: "Krajský soud v Ostravě",
          reviewedDecisionDate: "2025-01-16",
          outcome: "upheld" as const,
          source: "opening" as const,
          evidenceStatus: "opening_only" as const,
        },
      ],
      reviews: [],
      reviewedByTruncated: false,
      reviewsTruncated: false,
    };
    const result = await handleMcpToolCall({
      args: {
        decision_id: "01a03050-4387-76b6-aae3-4b05db9a0238",
        direction: "cited_by",
      },
      context: createContext({
        testDependencies: {
          readDecisionReviews: async ({ decisionIds }) =>
            new Map(decisionIds.map((id) => [id, evidence])),
        },
      }),
      toolName: "read_case_law_citations",
    });
    expect(parseToolPayload(result)).toMatchObject({
      citations: [],
      appealReviews: evidence,
    });
  });

  test("read_case_law_citations maps the direction and returns treatment, decision and passage", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue({
      type: "page",
      decisionId: DECISION_ID,
      page: {
        tracking: "partly_tracked",
        linkedOnlyByEcli: [],
        doctrineAvailability: "available",
        items: [
          {
            id: "00000000-0000-4000-8000-0000000c0001",
            citationText: "29 Cdo 123/2024",
            textWithheldReason: null,
            textIncompleteReason: null,
            evidenceIncompleteReason: "missing_privileges",
            polarityEvidence: null,
            citedPart: null,
            extractionWarnings: [],
            sectionIndex: 3,
            doctrine: "unread",
            treatment: "negative",
            decision: {
              id: CITING_DECISION_ID,
              caseNumber: "31 Cdo 900/2025",
              caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
              citationAuthority: 2.5,
              country: "CZE",
              court: "Nejvyšší soud",
              decisionDate: "2025-04-02",
              decisionType: "judgment",
              ecli: "ECLI:CZ:NS:2025:31.CDO.900.2025.1",
              language: "cs",
              // Multilingual: the url names the version, as the web route does.
              languageAlternates: [
                { language: "cs", id: CITING_DECISION_ID },
                { language: "en", id: DECISION_ID },
              ],
              slug: "ns-31-cdo-900-2025",
            },
            passage: {
              anchorId: "b-42",
              text: "Od závěru rozsudku 29 Cdo 123/2024 se velký senát odchyluje.",
              truncated: false,
              mention: "latest_of_several",
            },
          },
          {
            id: "00000000-0000-4000-8000-0000000c0002",
            citationText: "Rozhodnutí, které korpus nedrží",
            textWithheldReason: null,
            textIncompleteReason: null,
            evidenceIncompleteReason: "missing_privileges",
            polarityEvidence: null,
            citedPart: null,
            extractionWarnings: [],
            sectionIndex: null,
            doctrine: "unread",
            treatment: "unclassified",
            decision: null,
            passage: null,
          },
        ],
        nextCursor: "Y2l0YXRpb25fY3Vyc29yXzI",
      },
    });

    const result = await handleMcpToolCall({
      args: {
        decision_id: DECISION_ID,
        direction: "cited_by",
        doctrine: "limits",
        polarity: "negative",
        limit: 5,
      },
      context: createContext(),
      toolName: "read_case_law_citations",
    });

    expect(readGatedDecisionCitationsMock).toHaveBeenCalledWith({
      caseLawDb: caseLawPublicReadDb,
      cursor: undefined,
      decisionId: DECISION_ID,
      direction: "cited_by",
      doctrine: "limits",
      polarity: "negative",
      limit: 5,
      surface: "search",
    });
    expect(parseToolPayload(result)).toEqual({
      decisionId: DECISION_ID,
      appealReviews: noDecisionReviewFound(),
      direction: "cited_by",
      tracking: "partly_tracked",
      linkedOnlyByEcli: [],
      doctrineAvailability: "available",
      doctrine: "limits",
      polarity: "negative",
      nextCursor: "Y2l0YXRpb25fY3Vyc29yXzI",
      citations: [
        {
          citationId: "00000000-0000-4000-8000-0000000c0001",
          citationText: "29 Cdo 123/2024",
          textWithheldReason: null,
          textIncompleteReason: null,
          evidenceIncompleteReason: "missing_privileges",
          polarityEvidence: null,
          citedPart: null,
          extractionWarnings: [],
          polarity: "negative",
          doctrine: "unread",
          decision: {
            url: `${APP_BASE_URL}/law/cze/cases/nejvyssi-soud/cs/ns-31-cdo-900-2025`,
            caseNumber: "31 Cdo 900/2025",
            citationAuthority: 2.5,
            court: "Nejvyšší soud",
            decisionDate: "2025-04-02",
            decisionId: CITING_DECISION_ID,
            decisionType: "judgment",
            resourceName: `stella://resource/case_law_decision/id=${CITING_DECISION_ID}`,
          },
          passage: {
            anchorId: "b-42",
            text: "Od závěru rozsudku 29 Cdo 123/2024 se velký senát odchyluje.",
            truncated: false,
            mention: "latest_of_several",
          },
        },
        {
          citationId: "00000000-0000-4000-8000-0000000c0002",
          citationText: "Rozhodnutí, které korpus nedrží",
          textWithheldReason: null,
          textIncompleteReason: null,
          evidenceIncompleteReason: "missing_privileges",
          polarityEvidence: null,
          citedPart: null,
          extractionWarnings: [],
          polarity: "unclassified",
          doctrine: "unread",
          decision: null,
          passage: null,
        },
      ],
    });
  });

  test("read_case_law_citations hydrates the composing judgment after absorption", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue({
      type: "page",
      decisionId: CITING_DECISION_ID,
      page: {
        items: [],
        nextCursor: null,
        tracking: "partly_tracked",
        linkedOnlyByEcli: [],
        doctrineAvailability: "available",
      },
    });
    const readReviews = mock(
      async ({ decisionIds }: Parameters<typeof readDecisionReviews>[0]) =>
        new Map(decisionIds.map((id) => [id, noDecisionReviewFound()])),
    );
    const result = await handleMcpToolCall({
      args: { decision_id: DECISION_ID, direction: "cites" },
      context: createContext({
        testDependencies: { readDecisionReviews: readReviews },
      }),
      toolName: "read_case_law_citations",
    });
    expect(readReviews).toHaveBeenCalledWith({
      decisionIds: [CITING_DECISION_ID],
      caseLawDb: caseLawPublicReadDb,
    });
    expect(parseToolPayload(result)).toMatchObject({
      decisionId: CITING_DECISION_ID,
    });
  });

  test("read_case_law_citations defaults the page size and passes the cursor through", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue({
      type: "page",
      decisionId: DECISION_ID,
      page: {
        items: [],
        nextCursor: null,
        tracking: "partly_tracked",
        linkedOnlyByEcli: [],
        doctrineAvailability: "available",
      },
    });

    await handleMcpToolCall({
      args: {
        cursor: "Y2l0YXRpb25fY3Vyc29yXzI",
        decision_id: DECISION_ID,
        direction: "cites",
      },
      context: createContext(),
      toolName: "read_case_law_citations",
    });

    expect(readGatedDecisionCitationsMock).toHaveBeenCalledWith({
      caseLawDb: caseLawPublicReadDb,
      cursor: "Y2l0YXRpb25fY3Vyc29yXzI",
      decisionId: DECISION_ID,
      direction: "cites",
      limit: LIMITS.caseLawAgentCitationPageSizeDefault,
      surface: "search",
    });
  });

  test("read_case_law_citations refuses doctrine filters when doctrine is unavailable", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue({
      type: "doctrine_unavailable",
    });

    const result = await handleMcpToolCall({
      args: {
        decision_id: DECISION_ID,
        direction: "cited_by",
        doctrine: "distinguishes",
      },
      context: createContext(),
      toolName: "read_case_law_citations",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["message"]).toBe("Doctrine filtering is unavailable");
    expect(error["hint"]).toBe(
      "Call read_case_law_citations again without doctrine; the response's doctrineAvailability will report whether doctrine can be read.",
    );
    expect(error["issues"]).toEqual([
      {
        path: "doctrine",
        reason: "not_admitted",
        message: "Doctrine is unavailable on this case-law surface.",
      },
    ]);
  });

  test("read_case_law_citations answers not found for a subject the gate denies", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue(null);

    const result = await handleMcpToolCall({
      args: { decision_id: DECISION_ID, direction: "cited_by" },
      context: createContext(),
      toolName: "read_case_law_citations",
    });

    expectErrorEnvelope(result, {
      code: "not_found",
      message: "Decision not found",
      hint: "Find a decision with search_case_law and pass its decisionId as decision_id.",
    });
  });

  test("read_case_law_citations compact detail asks for the short passage", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue({
      type: "page",
      decisionId: DECISION_ID,
      page: {
        tracking: "partly_tracked",
        linkedOnlyByEcli: [],
        doctrineAvailability: "unavailable",
        items: [],
        nextCursor: null,
      },
    });

    await handleMcpToolCall({
      args: {
        decision_id: DECISION_ID,
        direction: "cited_by",
        detail: "compact",
      },
      context: createContext(),
      toolName: "read_case_law_citations",
    });

    expect(readGatedDecisionCitationsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        passageChars: LIMITS.caseLawCitationCompactPassageChars,
      }),
    );
    // Full detail is the default and carries no passage budget of its own.
    await handleMcpToolCall({
      args: { decision_id: DECISION_ID, direction: "cited_by" },
      context: createContext(),
      toolName: "read_case_law_citations",
    });
    expect(readGatedDecisionCitationsMock).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ passageChars: expect.anything() }),
    );
  });

  test("read_case_law_citations filters passages and says how many it read", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue({
      type: "page",
      decisionId: DECISION_ID,
      page: {
        tracking: "partly_tracked",
        linkedOnlyByEcli: [],
        doctrineAvailability: "unavailable",
        items: [],
        nextCursor: "Y2l0YXRpb25fY3Vyc29yXzI",
        scannedCitations: 20,
      },
    });

    const result = await handleMcpToolCall({
      args: {
        decision_id: DECISION_ID,
        direction: "cited_by",
        passage_query: "kamerový záznam",
      },
      context: createContext(),
      toolName: "read_case_law_citations",
    });

    const options:
      | {
          passageFilter?: (paragraph: string, language: string) => boolean;
        }
      | undefined = readGatedDecisionCitationsMock.mock.lastCall?.[0];
    expect(
      options?.passageFilter?.("Kamerové záznamy byly smazány.", "cs"),
    ).toBe(true);
    expect(options?.passageFilter?.("Kamerové systémy.", "cs")).toBe(false);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      passageQuery: "kamerový záznam",
      scannedCitations: 20,
      citations: [],
      nextCursor: "Y2l0YXRpb25fY3Vyc29yXzI",
    });
  });

  test("read_case_law_citations refuses a passage_query with no word", async () => {
    readGatedDecisionCitationsMock.mockClear();

    const result = await handleMcpToolCall({
      args: {
        decision_id: DECISION_ID,
        direction: "cited_by",
        passage_query: "...",
      },
      context: createContext(),
      toolName: "read_case_law_citations",
    });

    expect(validationEnvelope(result)["issues"]).toEqual([
      {
        path: "passage_query",
        reason: "unrecognized",
        message: "Pass at least one word, or omit passage_query.",
      },
    ]);
    expect(readGatedDecisionCitationsMock).not.toHaveBeenCalled();
  });

  test("read_case_law_citations names the next call when the cursor is unreadable", async () => {
    readGatedDecisionCitationsMock.mockResolvedValue({
      type: "invalid_cursor",
    });

    const result = await handleMcpToolCall({
      args: {
        // Inside the class the encoders emit, so it reaches the decoder.
        cursor: "bm90LWEtY3Vyc29y",
        decision_id: DECISION_ID,
        direction: "cited_by",
      },
      context: createContext(),
      toolName: "read_case_law_citations",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "cursor",
        reason: "malformed_cursor",
        message:
          '"bm90LWEtY3Vyc29y" is not a cursor read_case_law_citations issued.',
      },
    ]);
    // A cursor that does not decode is never restarted at page one: the hint
    // names the restart, so the caller knows its position is lost.
    expect(error["hint"]).toBe(
      "This cursor does not decode, so the position it held is lost. Call read_case_law_citations again without cursor to start from the first page, or pass nextCursor exactly as the previous response returned it.",
    );
  });

  test("read_case_law_citations refuses a direction outside the closed set", async () => {
    const result = await handleMcpToolCall({
      args: { decision_id: DECISION_ID, direction: "incoming" },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "read_case_law_citations",
        'sends direction "incoming", outside the direction enum',
      ),
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(readGatedDecisionCitationsMock).not.toHaveBeenCalled();
  });

  test("advertises the legislation search with the admitted countries and no facet promise", async () => {
    const searchTool = (await listMcpTools(createContext())).find(
      (tool) => tool.name === "search_legislation",
    );
    const schema = searchTool?.inputSchema;

    expect(schema?.required).toEqual(["query", "country"]);
    expect(Object.keys(schema?.properties ?? {})).toEqual([
      "query",
      "country",
      "document_type",
      "status",
      "language",
      "date_from",
      "date_to",
      "as_of",
      "limit",
      "cursor",
      "continuation_token",
    ]);
    // The admitted set is rendered from the contract, so a new jurisdiction
    // reaches the advertised schema without an edit here.
    expect(schema?.properties?.["country"]).toEqual({
      type: "string",
      maxLength: COUNTRY_INPUT_MAX_CHARS,
      description: `Required corpus country. Admitted: ${PUBLIC_LEGISLATION_COUNTRIES.join(", ")}. ${COUNTRY_INPUT_GUIDANCE}`,
      [AGENT_INPUT_NORMALIZATION_KEY]: {
        kind: AGENT_INPUT_NORMALIZATION_KIND.country,
        country: {
          spelling: "alpha-3",
          admitted: [...PUBLIC_LEGISLATION_COUNTRIES],
          tool: "search_legislation",
        },
      },
    });
    expect(schema?.properties?.["limit"]).toEqual(
      withKind(
        {
          type: "integer",
          minimum: 1,
          maximum: LIMITS.caseLawSearchPageSizeMax,
          default: 10,
          description: "Max results to return.",
        },
        PAGE_SIZE_KIND,
      ),
    );
    expect(schema?.["additionalProperties"]).toBe(false);
    expect(schema?.properties?.["as_of"]).toMatchObject({
      type: "string",
      format: "date",
      maxLength: 10,
    });
    expect(searchTool?.description).toContain("No facets are returned");
  });

  test("advertises the statute read with the point-in-time date, the text cursor and the in-act query", async () => {
    const readTool = (await listMcpTools(createContext())).find(
      (tool) => tool.name === "read_statute",
    );
    const schema = readTool?.inputSchema;

    expect(schema?.required).toEqual(["eli"]);
    expect(Object.keys(schema?.properties ?? {})).toEqual([
      "eli",
      "language",
      "as_of",
      "cursor",
      "query",
    ]);
    expect(schema?.properties?.["as_of"]).toMatchObject({
      type: "string",
      format: "date",
      maxLength: 10,
    });
    expect(schema?.["additionalProperties"]).toBe(false);
  });

  test("advertises the batch provision read as one bounded items array", async () => {
    const provisionsTool = (await listMcpTools(createContext())).find(
      (tool) => tool.name === "read_statute_provisions",
    );

    expect(provisionsTool?.inputSchema).toEqual({
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              eli: withKind(
                {
                  type: "string",
                  minLength: 1,
                  maxLength: 512,
                  description:
                    "European Legislation Identifier of the work, as search_legislation returns it (for example https://www.e-sbirka.cz/eli/cz/sb/2012/89). It addresses the act, not one consolidation of it.",
                },
                {
                  kind: AGENT_INPUT_NORMALIZATION_KIND.eli,
                  invalidValueDisposition: "handler-owned",
                },
              ),
              anchor: {
                type: "string",
                minLength: 1,
                maxLength: 256,
                description:
                  "Publisher provision anchor; confirm it in read_statute's outline for the chosen consolidation. Czech e-Sbírka commonly uses par_<section>, -odst_<paragraph>, and -pism_<letter> (par_1729, par_1729-odst_1, par_1729-odst_2-pism_a). Subdivision anchors narrow the answer to that subdivision. An annex also reads by number (priloha_3). Other publishers may use different schemes.",
              },
              as_of: {
                type: "string",
                format: "date",
                maxLength: 10,
                description:
                  "Select stored wording for YYYY-MM-DD (default today). Check wordingCheck for original or undated text.",
              },
              consolidation_id: {
                type: "string",
                format: "uuid",
                description:
                  "Exact consolidation handle returned as documentId by read_provision_history",
              },
              document_id: {
                type: "string",
                format: "uuid",
                description: "Deprecated alias of consolidation_id.",
              },
              language: {
                type: "string",
                minLength: 2,
                maxLength: 8,
                description:
                  "Language of the consolidation to read. Language is part of the work key, so an act published in two languages has one consolidation in each.",
              },
              text_cursor: {
                type: "string",
                minLength: 1,
                maxLength: 512,
                description:
                  "Opaque nextTextCursor from this provision and consolidation",
              },
            },
            required: ["eli", "anchor"],
            additionalProperties: false,
          },
          minItems: 1,
          maxItems: LIMITS.legislationProvisionBatchMax,
          description: `The provisions to read, at most ${LIMITS.legislationProvisionBatchMax} per call. Each entry is validated and answered on its own, so a malformed or unresolvable entry does not sink the rest: it comes back with its own status.`,
        },
      },
      required: ["items"],
      additionalProperties: false,
    });
  });

  test("advertises the provision history with the handler's own page bounds", async () => {
    const historyTool = (await listMcpTools(createContext())).find(
      (tool) => tool.name === "read_provision_history",
    );
    const schema = historyTool?.inputSchema;

    expect(schema?.required).toEqual(["eli", "anchor"]);
    expect(schema?.properties?.["limit"]).toEqual(
      withKind(
        {
          type: "integer",
          minimum: 1,
          maximum: LIMITS.legislationProvisionHistoryPageSizeMax,
          default: LIMITS.legislationProvisionHistoryPageSizeDefault,
          description: `Versions per page, at most ${LIMITS.legislationProvisionHistoryPageSizeMax}.`,
        },
        PAGE_SIZE_KIND,
      ),
    );
    expect(schema?.["additionalProperties"]).toBe(false);
  });

  test.each(LEGISLATION_SEARCH_MATCH_TYPES)(
    "search_legislation passes the admitted jurisdiction and projects each %s hit",
    async (matchType) => {
      searchLegislationHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        items: [
          {
            documentId: STATUTE_ID,
            effectiveDate: "2014-01-01",
            wordingCheck: "dated_wording",
            versionValidFrom: "2014-01-01",
            versionValidTo: null,
            claimCutoff: "2026-01-01",
            windowDispositionBasis: null,
            eli: STATUTE_ELI,
            country: "CZE",
            documentType: "act",
            headline: "nahrada <mark>skody</mark>",
            language: "cs",
            match: { type: matchType },
            score: 1.5,
            slug: "89-2012-sb-obcansky-zakonik",
            sourceUrl: "https://example.test/89-2012",
            status: "unknown",
            title: STATUTE_TITLE,
          },
        ],
        nextCursor: "legislation_cursor_2",
        total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
      });

      const result = await handleMcpToolCall({
        // Lower case on the wire: the country is folded by the contract, so a
        // model writing `cze` reaches the same jurisdiction.
        args: {
          as_of: "2027-01-01",
          country: "cze",
          query: "nahrada skody",
        },
        context: createContext(),
        toolName: "search_legislation",
      });

      expect(searchLegislationHandlerMock.mock.calls.at(0)?.at(0)).toEqual({
        asOf: "2027-01-01",
        jurisdiction: "CZE",
        limit: 10,
        query: "nahrada skody",
      });
      expect(parseToolPayload(result)).toEqual({
        nextCursor: "legislation_cursor_2",
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        results: [
          {
            url: `${APP_BASE_URL}/law/cze/statutes/89-2012-sb-obcansky-zakonik`,
            source_url: "https://example.test/89-2012",
            country: "CZE",
            documentId: STATUTE_ID,
            documentType: "act",
            effectiveDate: "2014-01-01",
            wordingCheck: "dated_wording",
            versionValidFrom: "2014-01-01",
            versionValidTo: null,
            windowEnd: { type: "stated-until", on: "2026-01-01" },
            eli: STATUTE_ELI,
            language: "cs",
            match: { type: matchType },
            resourceName: `stella://resource/legislation_document/id=${STATUTE_ID}`,
            score: 1.5,
            snippet: "nahrada skody",
            inlineScriptWarning: LEGACY_SCRIPT_WARNING,
            status: "unknown",
            title: STATUTE_TITLE,
          },
        ],
        total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
      });
    },
  );

  test("search_legislation accepts a relaxed cursor at the codec bounds and maximum page size", async () => {
    const tokens = Array.from(
      { length: LIMITS.corpusIndexSearchMaxExcludedGroups },
      (_, index) => corpusSearchGroupToken(`work-${index}`),
    );
    const cursor = encodeCorpusSearchCursor({
      dictionary: NO_EXPANSION_DICTIONARY_IDENTITY,
      excludedGroups: tokens.map((token) => `x${token.slice(1)}`),
      id: STATUTE_ID,
      score: 1.5,
      sort: "relevance",
      target: null,
      windowStart: 0,
      phase: {
        type: "relaxed",
        fingerprint: "a".repeat(64),
        generation: "A.b-".repeat(8),
        strictWorkTokens: tokens,
      },
    });
    expect(cursor.length).toBeGreaterThan(
      CORPUS_SEARCH_CURSOR_WITH_GROUPS_MAX_LENGTH,
    );
    expect(cursor.length).toBeLessThanOrEqual(
      CORPUS_SEARCH_CURSOR_WITH_PHASE_MAX_LENGTH,
    );
    const advertised = asTestRaw<{
      properties: { cursor: { maxLength: number } };
    }>(
      (await listMcpTools(createContext())).find(
        (tool) => tool.name === "search_legislation",
      )?.inputSchema,
    );
    expect(cursor.length).toBeLessThanOrEqual(
      advertised.properties.cursor.maxLength,
    );
    searchLegislationHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      items: [],
      nextCursor: null,
      total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
    });

    const result = await handleMcpToolCall({
      args: { country: "cze", cursor, limit: 100, query: "nahrada skody" },
      context: createContext(),
      toolName: "search_legislation",
    });

    expect(result.isError).toBeUndefined();
    expect(searchLegislationHandlerMock.mock.calls.at(0)?.at(0)).toEqual({
      cursor,
      jurisdiction: "CZE",
      limit: 100,
      query: "nahrada skody",
    });
  });

  test("search_legislation answers an empty cursor with the first page", async () => {
    searchLegislationHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      items: [],
      nextCursor: null,
      total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
    });

    const result = await handleMcpToolCall({
      // What a client that must fill every declared property sends before it
      // has a cursor to send.
      args: { country: "cze", cursor: "", query: "nahrada skody" },
      context: createContext(),
      toolName: "search_legislation",
    });

    expect(result.isError).toBeUndefined();
    expect(searchLegislationHandlerMock.mock.calls.at(0)?.at(0)).toEqual({
      jurisdiction: "CZE",
      limit: 10,
      query: "nahrada skody",
    });
  });

  test("search_legislation refuses a made-up cursor and says to omit it", async () => {
    const result = await handleMcpToolCall({
      args: { country: "cze", cursor: "none", query: "nahrada skody" },
      context: createContext(),
      toolName: "search_legislation",
    });

    expect(validationEnvelope(result)["issues"]).toEqual([
      {
        path: "cursor",
        message: expect.stringContaining("Omit it"),
        reason: "malformed_cursor",
      },
    ]);
    expect(searchLegislationHandlerMock).not.toHaveBeenCalled();
  });

  test("search_legislation names the admitted codes for a country outside the corpus", async () => {
    const result = await handleMcpToolCall({
      args: { country: "FRA", query: "responsabilite" },
      context: createContext(),
      toolName: "search_legislation",
    });

    expectErrorEnvelope(result, {
      code: "not_found",
      message: "Legislation country not found",
      legalAnswer: {
        reason: "unknown_country",
        basis: {
          read: "request",
          scope: "FRA",
          asOf: null,
          completeness: "unchecked",
        },
      },
      hint: `Pass one of the admitted country codes: ${PUBLIC_LEGISLATION_COUNTRIES.join(", ")}.`,
    });
    expect(searchLegislationHandlerMock).not.toHaveBeenCalled();
  });

  test("read_statute marks the outline incomplete when the structure was not read", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readPublicLegislationHandlerMock.mockResolvedValue({
      ...createStatuteReadResult(),
      documentAst: null,
      fulltext: "\u00a7 1729",
    });
    listStatuteVersionsHandlerMock.mockResolvedValue(
      createStatuteVersionsPage(),
    );

    const result = await handleMcpToolCall({
      args: { eli: STATUTE_ELI },
      context: createContext(),
      toolName: "read_statute",
    });

    expect(parseToolPayload(result)).toMatchObject({
      statute: {
        outline: [],
        outlineTruncated: true,
        text: "\u00a7 1729",
      },
    });
  });

  test("read_statute windows the text and returns the outline and the work's versions", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readPublicLegislationHandlerMock.mockResolvedValue(
      createStatuteReadResult(),
    );
    listStatuteVersionsHandlerMock.mockResolvedValue(
      createStatuteVersionsPage(),
    );

    const result = await handleMcpToolCall({
      args: { as_of: "2020-06-01", eli: STATUTE_ELI },
      context: createContext(),
      toolName: "read_statute",
    });

    expect(resolveStatuteExpressionMock.mock.calls.at(0)?.at(0)).toEqual({
      asOf: "2020-06-01",
      eli: STATUTE_ELI,
    });
    // An agent read answers for search-admitted countries only.
    expect(resolveStatuteExpressionMock.mock.calls.at(0)?.at(2)).toBe("search");
    expect(readPublicLegislationHandlerMock.mock.calls.at(0)?.at(2)).toBe(
      "search",
    );
    const expectedText = `\u00a7 1729\n\n${LONG_PROVISION_BODY}`;
    expect(parseToolPayload(result)).toEqual({
      nextCursor: encodePaginationCursor([8000]),
      statute: {
        wordingCheck: "dated_wording",
        url: `${APP_BASE_URL}/law/cze/statutes/89-2012-sb-obcansky-zakonik/v/2014-01-01`,
        source_url: "https://example.test/89-2012",
        charCount: expectedText.length,
        inlineScriptWarning: LEGACY_SCRIPT_WARNING,
        country: "CZE",
        documentId: STATUTE_ID,
        documentType: "act",
        effectiveDate: "2014-01-01",
        eli: STATUTE_ELI,
        language: "cs",
        outline: [
          { anchorId: PROVISION_ANCHOR, level: 3, text: "\u00a7 1729" },
        ],
        outlineOmitted: null,
        outlineTruncated: false,
        resourceName: `stella://resource/legislation_document/id=${STATUTE_ID}`,
        status: "in_force",
        text: expectedText.slice(0, 8000),
        title: STATUTE_TITLE,
        truncated: true,
        versionValidFrom: "2014-01-01",
        versionValidTo: null,
        ...EFFECTIVE_LABEL,
        pendingChanges: AMENDMENTS_NOT_TRACKED,
        versions: [
          {
            amendedBy: AMENDMENTS_NOT_TRACKED,
            documentId: STATUTE_ID,
            resourceName: `stella://resource/legislation_document/id=${STATUTE_ID}`,
            status: "unknown",
            versionValidFrom: "2014-01-01",
            versionValidTo: null,
            ...EFFECTIVE_LABEL,
          },
          {
            amendedBy: AMENDMENTS_NOT_TRACKED,
            documentId: STATUTE_PRIOR_ID,
            resourceName: `stella://resource/legislation_document/id=${STATUTE_PRIOR_ID}`,
            status: "historical",
            versionValidFrom: "2012-03-22",
            versionValidTo: "2013-12-31",
            ...EFFECTIVE_LABEL,
          },
        ],
      },
    });
  });

  test.each(["compatible", "contradictory"] as const)(
    "read_statute preserves conditional evidence and %s channel claims in its serialized response",
    async (claim) => {
      const relation = {
        publisherId: "publisher:condition-1",
        amendingEli: "https://example.test/acts/2026/101",
        amendingTitle: null,
        amendingAnchor: null,
        affectedAnchor: "section-5",
        changeKind: "changed",
        publisherInstruction: null,
        effective: {
          type: "conditional",
          condition: {
            text: "When the implementing rule takes effect",
            label: "Implementing rule",
          },
          workingDate: "2999-01-01",
          actualDate: null,
        },
      } satisfies LegislationAmendmentRelation;
      const observations = [
        {
          status: "present",
          channel: "bulk",
          observedAt: "2026-10-20T10:00:00Z",
          relation,
        },
        {
          status: "present",
          channel: "sparql",
          observedAt: "2026-10-21T10:00:00Z",
          relation: {
            ...relation,
            effective: {
              type: "date",
              on: claim === "compatible" ? "2999-01-01" : "2028-01-01",
            },
          },
        },
      ] satisfies LegislationAmendmentChannelObservation[];
      const effective = resolveLegislationAmendmentEffect(observations);
      expect(effective.type).toBe(
        claim === "compatible" ? "conditional" : "conflicting",
      );
      const coverage = {
        type: "partial",
        unlocatedRelations: 2,
        reason: "Unresolved publisher links",
      } as const;
      const pendingChanges = {
        items: [
          {
            publisherId: relation.publisherId,
            duplicatePublisherIds: [],
            amendingEli: relation.amendingEli,
            amendingHref: "/law/cze/statutes/510-2040-sb-stated-title",
            amendingTitle: relation.amendingTitle,
            affectedAnchor: relation.affectedAnchor,
            changeKind: relation.changeKind,
            effectiveDate: null,
            effectiveText:
              effective.type === "conditional"
                ? effective.condition.text
                : null,
            effective,
            observations,
          },
        ],
        observedAt: "2026-10-21T10:00:00Z",
        truncated: false,
        coverage: {
          ...coverage,
          aggregation: {
            representativeChannel: "bulk",
            channels: [
              { channel: "bulk", coverage },
              { channel: "sparql", coverage },
            ],
            distinctUnlocatedTotal: { type: "unknown" },
          },
        },
      } satisfies StatuteAmendmentPage;
      resolveStatuteExpressionMock.mockResolvedValue({
        type: "expression",
        asOf: "2020-01-01",
        id: STATUTE_ID,
      });
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...createStatuteReadResult(),
        pendingChanges,
      });
      const versions = createStatuteVersionsPage();
      listStatuteVersionsHandlerMock.mockResolvedValue({
        ...versions,
        items: versions.items.map((version) =>
          version.id === STATUTE_ID
            ? { ...version, amendedBy: pendingChanges }
            : version,
        ),
      });
      const expectedChanges = {
        ...pendingChanges,
        items: pendingChanges.items.map(
          ({ amendingHref: _uiHref, ...item }) => item,
        ),
      };
      const logs = installRecordingLogger();
      try {
        const result = await handleMcpToolCall({
          args: { as_of: "2020-06-01", eli: STATUTE_ELI },
          context: createContext(),
          toolName: "read_statute",
        });
        expect(
          logs
            .at("ERROR")
            .filter(
              ({ message }) => message === "tool_output.contract_degraded",
            ),
        ).toEqual([]);
        expect(result.isError).toBeUndefined();
        expect(JSON.stringify(parseToolPayload(result))).not.toContain(
          "amendingHref",
        );
        expect(parseToolPayload(result)).toHaveProperty(
          "statute.pendingChanges",
          expectedChanges,
        );
        expect(parseToolPayload(result)).toHaveProperty(
          "statute.versions.0.amendedBy",
          expectedChanges,
        );
        expect(parseToolPayload(result)).toMatchObject({
          statute: {
            pendingChanges: expectedChanges,
            versions: [
              { amendedBy: expectedChanges },
              { amendedBy: AMENDMENTS_NOT_TRACKED },
            ],
          },
        });
        expect(result.structuredContent).toMatchObject({
          statute: { pendingChanges: expectedChanges },
        });
        expect(
          deriveRefMediationEntry(READ_STATUTE_PROJECTION).passthroughIdPaths,
        ).toContain("statute.documentId");
      } finally {
        logs.restore();
      }
    },
  );

  test("read_statute keeps every annex in a bounded outline, and an annex reads by its number", async () => {
    // A long act: more section headings than the outline holds, then the
    // annexes, as 134/2016 Sb. stores them.
    const sections = Array.from(
      { length: LIMITS.legislationOutlineHeadingsMax + 40 },
      (_, index) => ({
        id: `s${String(index)}`,
        anchorId: `par_${String(index + 1)}`,
        type: "heading" as const,
        level: 3 as const,
        inlines: [{ type: "text" as const, text: `§ ${String(index + 1)}` }],
        plainText: `§ ${String(index + 1)}`,
      }),
    );
    const annexes = [1, 2, 3].map((number) => ({
      id: `a${String(number)}`,
      anchorId: `pril_${String(number)}`,
      type: "heading" as const,
      level: 1 as const,
      inlines: [
        { type: "text" as const, text: `Příloha č. ${String(number)}` },
      ],
      plainText: `Příloha č. ${String(number)}`,
    }));
    const annexBody = {
      id: "a3-body",
      anchorId: "pril_3-frag_8775881",
      type: "paragraph" as const,
      inlines: [{ type: "text" as const, text: "Trestné činy" }],
      plainText: "Trestné činy",
    };
    const documentAst = {
      ...createStatuteAst(),
      blocks: [...sections, ...annexes, annexBody],
    };
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readPublicLegislationHandlerMock.mockResolvedValue({
      ...createStatuteReadResult(),
      documentAst,
    });
    listStatuteVersionsHandlerMock.mockResolvedValue(
      createStatuteVersionsPage(),
    );

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: { eli: STATUTE_ELI },
        context: createContext(),
        toolName: "read_statute",
      }),
    );
    const statute = isRecord(payload) ? payload["statute"] : undefined;
    const outline =
      isRecord(statute) && Array.isArray(statute["outline"])
        ? statute["outline"].flatMap((entry) =>
            isRecord(entry) && typeof entry["anchorId"] === "string"
              ? [entry["anchorId"]]
              : [],
          )
        : [];
    expect(isRecord(statute) && statute["outlineOmitted"]).toEqual({
      divisions: 0,
      provisions: 43,
    });
    expect(isRecord(statute) && statute["outlineTruncated"]).toBe(true);
    expect(outline).toHaveLength(LIMITS.legislationOutlineHeadingsMax);
    expect(outline.slice(-3)).toEqual(["pril_1", "pril_2", "pril_3"]);
    expect(outline.at(0)).toBe("par_1");

    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(documentAst.blocks));
    const provisions = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            { eli: STATUTE_ELI, anchor: "priloha_3" },
            { eli: STATUTE_ELI, anchor: "příloha č. 9" },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );
    expect(provisions).toMatchObject({
      items: [
        { status: "found", text: "Příloha č. 3\nTrestné činy" },
        {
          status: "provision_not_found",
          message: expect.stringContaining(
            "Its annex anchors: pril_1, pril_2, pril_3.",
          ),
        },
      ],
    });
  });

  test("read_statute emits navigation once and reassembles every text window", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readPublicLegislationHandlerMock.mockResolvedValue(
      createStatuteReadResult(),
    );
    listStatuteVersionsHandlerMock.mockResolvedValue(
      createStatuteVersionsPage(),
    );

    type StatuteTextPage = {
      nextCursor: string | null;
      statute: {
        text: string | null;
        outline?: unknown;
        outlineOmitted?: unknown;
        outlineTruncated?: unknown;
        versions?: unknown;
      };
    };
    const pages: StatuteTextPage[] = [];
    let cursor: string | undefined;
    do {
      const payload = asTestRaw<StatuteTextPage>(
        parseToolPayload(
          await handleMcpToolCall({
            args: {
              eli: STATUTE_ELI,
              ...(cursor === undefined ? {} : { cursor }),
            },
            context: createContext(),
            toolName: "read_statute",
          }),
        ),
      );
      pages.push(payload);
      cursor = payload.nextCursor ?? undefined;
    } while (cursor !== undefined);

    expect(pages.length).toBeGreaterThan(1);
    expect(
      pages
        .slice(1)
        .every(
          ({ statute }) =>
            !("outline" in statute) &&
            !("outlineOmitted" in statute) &&
            !("outlineTruncated" in statute) &&
            !("versions" in statute),
        ),
    ).toBe(true);
    expect(pages.map(({ statute }) => statute.text ?? "").join("")).toBe(
      `\u00a7 1729\n\n${LONG_PROVISION_BODY}`,
    );
    expect(listStatuteVersionsHandlerMock).toHaveBeenCalledTimes(1);
  });

  test("read_statute tells an unknown act apart from a date the corpus does not cover", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "unknown-work",
      basis: missingBasis,
    });
    const unknown = await handleMcpToolCall({
      args: { eli: "https://www.e-sbirka.cz/eli/cz/sb/9999/1" },
      context: createContext(),
      toolName: "read_statute",
    });
    expectErrorEnvelope(unknown, {
      code: "not_found",
      message: "Legislation document not found",
      legalAnswer: { reason: "unknown_document", basis: missingBasis },
      hint: "Find the ELI with search_legislation and pass it as eli.",
    });

    resolveStatuteExpressionMock.mockResolvedValue({
      type: "uncovered-date",
      reason: "before_first_wording",
      basis: missingBasis,
    });
    const uncovered = await handleMcpToolCall({
      args: { as_of: "1990-01-01", eli: STATUTE_ELI },
      context: createContext(),
      toolName: "read_statute",
    });
    expectErrorEnvelope(uncovered, {
      code: "not_found",
      message: "No stored wording covers 1990-01-01.",
      legalAnswer: { reason: "before_first_wording", basis: missingBasis },
      hint: "Check stored dates with read_provision_history or consult the publisher.",
    });
    expect(readPublicLegislationHandlerMock).not.toHaveBeenCalled();
  });

  test("read_statute names the versions whose inconsistent publisher dates leave a date unanswered", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "publisher-data-inconsistent",
      basis: missingBasis,
      versions: [
        {
          basis: "reversed",
          id: STATUTE_PRIOR_ID,
          language: "cs",
          versionValidFrom: "2017-01-01",
          versionValidTo: "2016-12-31",
          claimCutoff: null,
        },
      ],
    });
    const gap = await handleMcpToolCall({
      args: { as_of: "2018-06-01", eli: STATUTE_ELI },
      context: createContext(),
      toolName: "read_statute",
    });
    expectErrorEnvelope(gap, {
      code: "not_found",
      message: "No in-force reading for this date: publisher data inconsistent",
      legalAnswer: {
        reason: "publisher_window_inconsistent",
        basis: missingBasis,
      },
      hint: `Versions with inconsistent publisher dates: stella://resource/legislation_document/id=${STATUTE_PRIOR_ID} (cs, stated start 2017-01-01, exclusive end 2016-12-31, reversed). Check stored dates with read_provision_history or consult the publisher.`,
    });
    expect(readPublicLegislationHandlerMock).not.toHaveBeenCalled();
  });

  test.each([
    ["2027-01-01", "stated until 2026-12-31"],
    ["2017-01-01", "force unknown from the stated start"],
    ["2016-12-31", "force unknown from the stated start"],
  ])(
    "read_statute reads a claim before %s beside inconsistent publisher dates",
    async (claimCutoff, limit) => {
      resolveStatuteExpressionMock.mockResolvedValue({
        type: "publisher-data-inconsistent",
        basis: missingBasis,
        versions: [
          {
            basis: "reversed",
            id: STATUTE_PRIOR_ID,
            language: "cs",
            versionValidFrom: "2017-01-01",
            versionValidTo: null,
            claimCutoff,
          },
        ],
      });
      const gap = await handleMcpToolCall({
        args: { as_of: "2018-06-01", eli: STATUTE_ELI },
        context: createContext(),
        toolName: "read_statute",
      });
      expectErrorEnvelope(gap, {
        code: "not_found",
        message:
          "No in-force reading for this date: publisher data inconsistent",
        legalAnswer: {
          reason: "publisher_window_inconsistent",
          basis: missingBasis,
        },
        hint: `Versions with inconsistent publisher dates: stella://resource/legislation_document/id=${STATUTE_PRIOR_ID} (cs, stated start 2017-01-01, ${limit}, reversed). Check stored dates with read_provision_history or consult the publisher.`,
      });
    },
  );

  test("read_statute_provisions tells a date whose publisher dates leave the version undecided from one no version covers", async () => {
    resolveStatuteExpressionMock.mockImplementation(
      async ({ asOf }: { asOf?: string }) =>
        await Promise.resolve(
          asOf === "2018-06-01"
            ? {
                type: "publisher-data-inconsistent",
                basis: missingBasis,
                versions: [
                  {
                    basis: "reversed",
                    id: STATUTE_PRIOR_ID,
                    language: "cs",
                    versionValidFrom: "2017-01-01",
                    versionValidTo: "2016-12-31",
                    claimCutoff: null,
                  },
                ],
              }
            : {
                type: "uncovered-date",
                reason: "before_first_wording",
                basis: missingBasis,
              },
        ),
    );
    readLegislationProvisionVersionsMock.mockResolvedValue([]);

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            { anchor: PROVISION_ANCHOR, as_of: "2018-06-01", eli: STATUTE_ELI },
            { anchor: PROVISION_ANCHOR, as_of: "1990-01-01", eli: STATUTE_ELI },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );
    expect(payload).toEqual({
      items: [
        {
          anchor: PROVISION_ANCHOR,
          eli: STATUTE_ELI,
          message: `No in-force reading for this date: publisher data inconsistent. Versions with inconsistent publisher dates: stella://resource/legislation_document/id=${STATUTE_PRIOR_ID} (cs, stated start 2017-01-01, exclusive end 2016-12-31, reversed).`,
          reason: "publisher_window_inconsistent",
          status: "uncovered_date",
          basis: missingBasis,
        },
        {
          anchor: PROVISION_ANCHOR,
          eli: STATUTE_ELI,
          message: "No stored wording covers 1990-01-01.",
          reason: "before_first_wording",
          status: "uncovered_date",
          basis: missingBasis,
        },
      ],
    });
  });

  test("read_statute withholds the text but not the metadata when AI use is barred", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readPublicLegislationHandlerMock.mockResolvedValue(
      createStatuteReadResult({ allowsDerivedAi: false }),
    );
    listStatuteVersionsHandlerMock.mockResolvedValue(
      createStatuteVersionsPage(),
    );

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: { eli: STATUTE_ELI },
        context: createContext(),
        toolName: "read_statute",
      }),
    );

    expect(payload).toMatchObject({
      nextCursor: null,
      statute: {
        charCount: null,
        outline: [
          { anchorId: PROVISION_ANCHOR, level: 3, text: "\u00a7 1729" },
        ],
        text: null,
        textWithheldReason:
          "The source licence does not permit AI use of the full text.",
        truncated: false,
      },
    });
  });

  test.each([true, false])(
    "read_statute refuses a wording with neither structure nor text (AI use permitted: %p)",
    async (allowsDerivedAi) => {
      resolveStatuteExpressionMock.mockResolvedValue({
        type: "expression",
        asOf: "2020-01-01",
        id: STATUTE_ID,
      });
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...createStatuteReadResult({ allowsDerivedAi }),
        documentAst: null,
        fulltext: null,
      });
      listStatuteVersionsHandlerMock.mockResolvedValue(
        createStatuteVersionsPage(),
      );

      expectErrorEnvelope(
        await handleMcpToolCall({
          args: { eli: STATUTE_ELI },
          context: createContext(),
          toolName: "read_statute",
        }),
        {
          code: "not_found",
          message: "The text of this wording is not available.",
          hint: "Read another wording with as_of, or consult the publisher.",
          legalAnswer: {
            reason: "document_unavailable",
            basis: {
              read: "document",
              scope: STATUTE_ELI,
              sourceDocument: STATUTE_ID,
              asOf: "2020-01-01",
              completeness: "unchecked",
            },
          },
        },
      );
    },
  );

  describe("read_statute query", () => {
    const readExcerpt = ({ allowsDerivedAi = true } = {}) => {
      resolveStatuteExpressionMock.mockResolvedValue({
        type: "expression",
        asOf: "2020-01-01",
        id: STATUTE_ID,
      });
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...createStatuteReadResult({ allowsDerivedAi }),
        eli: BUSINESS_CORPORATIONS_ACT_ELI,
        documentAst: {
          ...createStatuteAst(),
          blocks: [...BUSINESS_CORPORATIONS_ACT_EXCERPT_BLOCKS],
        },
      });
    };

    type QueryPayload = {
      nextCursor: string | null;
      statute: {
        matches?: {
          hitCount: number;
          provisions: {
            anchor: string;
            headingPath: string[];
            snippet?: string;
          }[];
        };
        outline?: unknown;
        text: string | null;
        versions?: unknown;
      };
    };

    const query = async (args: Record<string, unknown>) =>
      asTestRaw<QueryPayload>(
        parseToolPayload(
          await handleMcpToolCall({
            args: { eli: BUSINESS_CORPORATIONS_ACT_ELI, ...args },
            context: createContext(),
            toolName: "read_statute",
          }),
        ),
      );

    test("an inflected phrase lists each company form's own provision with the title it sits in", async () => {
      readExcerpt();
      const { nextCursor, statute } = await query({
        query: "finanční asistenci",
      });
      expect(nextCursor).toBeNull();
      expect(statute.text).toBeNull();
      expect("outline" in statute || "versions" in statute).toBe(false);
      expect(listStatuteVersionsHandlerMock).not.toHaveBeenCalled();
      const provisions = statute.matches?.provisions ?? [];
      expect(provisions.map(({ anchor }) => anchor)).toEqual([
        "par_41",
        "par_190",
        "par_200",
        "par_311",
      ]);
      const titleOf = (anchor: string) =>
        provisions.find((provision) => provision.anchor === anchor)
          ?.headingPath[1];
      expect(titleOf("par_200")).toBe(
        "HLAVA IV\nSPOLEČNOST S RUČENÍM OMEZENÝM",
      );
      expect(titleOf("par_311")).toBe("HLAVA V\nAKCIOVÁ SPOLEČNOST");
      expect(provisions.every(({ snippet }) => snippet !== undefined)).toBe(
        true,
      );
    });

    test("a source that bars AI use answers anchors and headingPath without snippets", async () => {
      readExcerpt({ allowsDerivedAi: false });
      const { statute } = await query({ query: "finanční asistence" });
      expect(statute).toMatchObject({
        text: null,
        textWithheldReason:
          "The source licence does not permit AI use of the full text.",
      });
      const provisions = statute.matches?.provisions ?? [];
      expect(provisions.map(({ anchor }) => anchor)).toContain("par_311");
      expect(provisions.some((provision) => "snippet" in provision)).toBe(
        false,
      );
    });

    test("matches page through nextMatchesCursor, bound to the query", async () => {
      readExcerpt();
      const limit = LIMITS.legislationQueryProvisionsMax;
      // Each section repeats the term, so a page holds `limit` of them.
      const sections = Array.from({ length: limit + 2 }, (_, index) => [
        {
          id: `h${String(index)}`,
          anchorId: `par_${String(index + 1)}`,
          type: "heading" as const,
          level: 3 as const,
          inlines: [],
          plainText: `§ ${String(index + 1)}`,
        },
        {
          id: `p${String(index)}`,
          anchorId: `par_${String(index + 1)}-odst_1`,
          type: "paragraph" as const,
          inlines: [],
          plainText: "Valná hromada rozhoduje usnesením.",
        },
      ]).flat();
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...createStatuteReadResult(),
        documentAst: { ...createStatuteAst(), blocks: sections },
      });
      const first = await query({ query: "valné hromady" });
      expect(first.statute.matches?.provisions).toHaveLength(limit);
      expect(first.statute.matches?.hitCount).toBe(limit + 2);
      const cursor = first.nextCursor;
      expect(cursor).toBeString();
      if (cursor === null) {
        panic("Expected a matches cursor on the first page");
      }

      const second = await query({ query: "valné hromady", cursor });
      expect(
        second.statute.matches?.provisions.map(({ anchor }) => anchor),
      ).toEqual([`par_${String(limit + 1)}`, `par_${String(limit + 2)}`]);
      expect(second.nextCursor).toBeNull();

      // A matches cursor continues its own query only, and a text window
      // cursor is no matches cursor.
      const wrongQuery = validationEnvelope(
        await handleMcpToolCall({
          args: { eli: STATUTE_ELI, query: "usnesení", cursor },
          context: createContext(),
          toolName: "read_statute",
        }),
      );
      expect(wrongQuery["issues"]).toEqual([
        expect.objectContaining({ path: "cursor" }),
      ]);
      readPublicLegislationHandlerMock.mockResolvedValue(
        createStatuteReadResult(),
      );
      listStatuteVersionsHandlerMock.mockResolvedValue(
        createStatuteVersionsPage(),
      );
      const textWindow = await query({});
      const textCursor = textWindow.nextCursor;
      expect(textCursor).toBeString();
      if (textCursor === null) {
        panic("Expected a text window cursor");
      }
      expect(
        validationEnvelope(
          await handleMcpToolCall({
            args: {
              eli: STATUTE_ELI,
              query: "valné hromady",
              cursor: textCursor,
            },
            context: createContext(),
            toolName: "read_statute",
          }),
        )["code"],
      ).toBe("validation_error");
    });

    test("a query with no word is refused before the act is read", async () => {
      expectValidationMessage(
        await handleMcpToolCall({
          args: { eli: STATUTE_ELI, query: " — " },
          context: createContext(),
          toolName: "read_statute",
        }),
        "query holds no word to match.",
      );
      expect(resolveStatuteExpressionMock).not.toHaveBeenCalled();
    });
  });

  describe("a statute whose source prints words stella does not hold", () => {
    const PICTURE_MARK =
      "[stella: text missing here (picture), see source_url]";
    const FORMULA_MARK =
      "[stella: text missing here (formula), see source_url]";
    const picture = textGapInline({
      kind: "picture",
      file: "https://example.test/89-2012/fee.png",
    });
    const heading = (anchorId: string, text: string): Block => ({
      anchorId,
      id: anchorId,
      inlines: [{ type: "text", text }],
      level: 3,
      plainText: text,
      type: "heading",
    });
    const marked = (
      anchorId: string,
      [before, after]: readonly [string, string],
      gap: InlineTextGap,
    ): Block => ({
      anchorId,
      id: anchorId,
      inlines: [
        { type: "text", text: before },
        gap,
        { type: "text", text: after },
      ],
      plainText: `${before}${OBJECT_SIGN}${after}`,
      type: "paragraph",
    });
    const blocks: Block[] = [
      heading(PROVISION_ANCHOR, "\u00a7 1729"),
      marked(`${PROVISION_ANCHOR}-odst_1`, ["The fee is ", " a day."], picture),
      {
        anchorId: `${PROVISION_ANCHOR}-odst_2`,
        id: "b-3",
        inlines: [{ type: "text", text: LONG_PROVISION_BODY }],
        plainText: LONG_PROVISION_BODY,
        type: "paragraph",
      },
      heading("par_1730", "\u00a7 1730"),
      marked(
        "par_1730-odst_1",
        ["The rate is ", " of the fee."],
        textGapInline({ kind: "formula" }),
      ),
    ];
    const PICTURE_PLACE = {
      kind: "picture",
      anchor: `${PROVISION_ANCHOR}-odst_1`,
      fileUrl: "https://example.test/89-2012/fee.png",
    };
    const FORMULA_PLACE = { kind: "formula", anchor: "par_1730-odst_1" };

    type StatedText = {
      text?: string | null;
      textComplete?: boolean;
      textGaps?: unknown;
    };

    beforeEach(() => {
      resolveStatuteExpressionMock.mockResolvedValue({
        type: "expression",
        asOf: "2020-01-01",
        id: STATUTE_ID,
      });
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...createStatuteReadResult(),
        documentAst: { ...createStatuteAst(), blocks },
      });
      listStatuteVersionsHandlerMock.mockResolvedValue(
        createStatuteVersionsPage(),
      );
      readLegislationProvisionVersionsMock.mockResolvedValue([
        createProvisionVersionRow(),
      ]);
      readVersionBlocksMock.mockResolvedValue(structureOf(blocks));
    });

    const call = async <
      const TName extends McpCallToolName,
      const TArgs extends object,
    >(
      toolName: TName,
      args: McpToolCall<TName, TArgs>["args"],
    ) =>
      parseToolPayload(
        await handleMcpToolCall<TName, TArgs>({
          args,
          context: createContext(),
          toolName,
        }),
      );

    test("every law text carries the note until the stored reading can be read", async () => {
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...createStatuteReadResult(),
        status: "current",
        documentAst: { ...createStatuteAst(), blocks },
      });
      const request = { eli: STATUTE_ELI, anchor: PROVISION_ANCHOR };
      const { statute } = asTestRaw<{ statute: StatedText }>(
        await call("read_statute", { eli: STATUTE_ELI }),
      );
      const query = asTestRaw<{ statute: StatedText }>(
        await call("read_statute", { eli: STATUTE_ELI, query: "fee" }),
      );
      const { items } = asTestRaw<{ items: StatedText[] }>(
        await call("read_statute_provisions", { items: [request] }),
      );
      const { metadata } = asTestRaw<{ metadata: StatedText }>(
        await call("fetch", { id: `statute:${STATUTE_ELI}` }),
      );
      expect(items).toHaveLength(1);
      for (const result of [statute, query.statute, ...items, metadata]) {
        expect(result).toHaveProperty(
          "inlineScriptWarning",
          LEGACY_SCRIPT_WARNING,
        );
      }
    });

    test("read_statute marks each place in the window that holds it and counts the rest", async () => {
      const pages: StatedText[] = [];
      let cursor: string | undefined;
      do {
        const page = asTestRaw<{
          nextCursor: string | null;
          statute: StatedText;
        }>(
          await call("read_statute", {
            eli: STATUTE_ELI,
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
        pages.push(page.statute);
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);

      expect(pages).toHaveLength(2);
      expect(pages.map(({ text }) => text ?? "").join("")).toBe(
        [
          "\u00a7 1729",
          `The fee is ${PICTURE_MARK} a day.`,
          LONG_PROVISION_BODY,
          "\u00a7 1730",
          `The rate is ${FORMULA_MARK} of the fee.`,
        ].join("\n\n"),
      );
      expect(
        pages.map(({ textComplete, textGaps }) => ({ textComplete, textGaps })),
      ).toEqual([
        {
          textComplete: false,
          textGaps: {
            here: 1,
            elsewhere: 1,
            places: [
              { where: "here", ...PICTURE_PLACE },
              { where: "elsewhere", ...FORMULA_PLACE },
            ],
          },
        },
        {
          textComplete: false,
          textGaps: {
            here: 1,
            elsewhere: 1,
            places: [
              { where: "here", ...FORMULA_PLACE },
              { where: "elsewhere", ...PICTURE_PLACE },
            ],
          },
        },
      ]);
    });

    test("read_statute_provisions says whether the words are missing in the part read or beside it", async () => {
      const { items } = asTestRaw<{ items: StatedText[] }>(
        await call("read_statute_provisions", {
          items: [
            { anchor: "par_1730", eli: STATUTE_ELI },
            { anchor: `${PROVISION_ANCHOR}-odst_2`, eli: STATUTE_ELI },
            { anchor: "par_9999", eli: STATUTE_ELI },
          ],
        }),
      );

      expect(items).toMatchObject([
        {
          status: "found",
          text: expect.stringContaining(FORMULA_MARK),
          textComplete: false,
          textGaps: {
            here: 1,
            elsewhere: 0,
            places: [{ where: "here", ...FORMULA_PLACE }],
          },
        },
        {
          status: "found",
          text: expect.not.stringContaining("[stella:"),
          textComplete: false,
          textGaps: {
            here: 0,
            elsewhere: 1,
            places: [{ where: "elsewhere", ...PICTURE_PLACE }],
          },
        },
        {
          // The act was read, and what it lacks may be the provision itself.
          status: "provision_not_found",
          basis: { completeness: "partial" },
          textComplete: false,
          textGaps: { here: 0, elsewhere: 2 },
        },
      ]);
    });

    test("read_provision_history marks the version that lacks the words, and no other", async () => {
      resolveStatuteWorkVersionMock.mockResolvedValue({
        type: "expression",
        asOf: null,
        id: STATUTE_ID,
      });
      const version = {
        country: "CZE",
        slug: "89-2012-sb-obcansky-zakonik",
        sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
        allowsDerivedAi: true,
        status: "found",
        wordingChange: "unknown",
        governingText: [],
        ...PROVISION_LABEL,
      };
      readProvisionHistoryHandlerMock.mockResolvedValue({
        items: [
          {
            ...version,
            documentId: STATUTE_ID,
            text: `The fee is ${OBJECT_SIGN} a day.`,
            gaps: [
              {
                kind: "picture",
                at: "The fee is ".length,
                anchorId: `${PROVISION_ANCHOR}-odst_1`,
              },
            ],
            versionValidFrom: "2014-01-01",
            versionValidTo: null,
          },
          {
            ...version,
            documentId: STATUTE_PRIOR_ID,
            text: "The fee is 5 a day.",
            versionValidFrom: "2012-03-22",
            versionValidTo: "2013-12-31",
          },
        ],
        nextCursor: null,
      });

      const { items } = asTestRaw<{ items: StatedText[] }>(
        await call("read_provision_history", {
          anchor: PROVISION_ANCHOR,
          eli: STATUTE_ELI,
        }),
      );

      for (const item of items) {
        expect(item).toHaveProperty(
          "inlineScriptWarning",
          LEGACY_SCRIPT_WARNING,
        );
      }
      expect(
        items.map(({ text, textComplete, textGaps }) => ({
          text,
          textComplete,
          textGaps,
        })),
      ).toEqual([
        {
          text: `The fee is ${PICTURE_MARK} a day.`,
          textComplete: false,
          textGaps: {
            here: 1,
            elsewhere: 0,
            places: [
              {
                where: "here",
                kind: "picture",
                anchor: `${PROVISION_ANCHOR}-odst_1`,
              },
            ],
          },
        },
        {
          text: "The fee is 5 a day.",
          textComplete: undefined,
          textGaps: undefined,
        },
      ]);
    });

    test("search_legislation keeps stored snippets and warns even without a headline", async () => {
      searchLegislationHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        items: (
          [
            { headline: "Čl. 18^3a <mark>fee</mark>" },
            { headline: "Čl. 183a <mark>fee</mark>" },
            { headline: null },
            { headline: `the <mark>fee</mark> is ${OBJECT_SIGN} a day` },
          ] as const
        ).map((reading) => ({
          ...reading,
          documentId: STATUTE_ID,
          effectiveDate: "2014-01-01",
          wordingCheck: "dated_wording",
          versionValidFrom: "2014-01-01",
          versionValidTo: null,
          eli: STATUTE_ELI,
          country: "CZE",
          documentType: "act",
          language: "cs",
          match: { type: LEGISLATION_SEARCH_MATCH_TYPES[0] },
          score: 1.5,
          slug: "89-2012-sb-obcansky-zakonik",
          sourceUrl: "https://example.test/89-2012",
          status: "in_force",
          title: STATUTE_TITLE,
        })),
        nextCursor: null,
        total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
      });

      const { results } = asTestRaw<{ results: { snippet: string | null }[] }>(
        await call("search_legislation", { country: "CZE", query: "fee" }),
      );
      for (const hit of results) {
        expect(hit).toHaveProperty(
          "inlineScriptWarning",
          LEGACY_SCRIPT_WARNING,
        );
      }
      expect(results.map(({ snippet }) => snippet)).toEqual([
        "Čl. 18^3a fee",
        "Čl. 183a fee",
        null,
        `the fee is ${OBJECT_SIGN} a day`,
      ]);
    });

    test("fetch marks the same places and counts them beside the text", async () => {
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...createStatuteReadResult(),
        status: "current",
        documentAst: { ...createStatuteAst(), blocks },
      });
      const page = asTestRaw<{ text: string; metadata: StatedText }>(
        await call("fetch", { id: `statute:${STATUTE_ELI}` }),
      );
      expect(page.text).toContain(`The fee is ${PICTURE_MARK} a day.`);
      expect(page.text).not.toContain(OBJECT_SIGN);
      expect(page.metadata).toMatchObject({
        textComplete: false,
        textGaps: { here: 1, elsewhere: 1 },
      });
    });

    const gaplessCases: readonly {
      name: string;
      blocks: Block[] | null;
      fulltext: string;
      expectedProvisionText: string | null;
      phraseQuery: string | null;
      expectedDefinedTerm: string | null;
    }[] = [
      {
        name: "no sign",
        blocks: [
          {
            id: "part1",
            anchorId: "cast_1",
            type: "heading",
            level: 1,
            inlines: [{ type: "text", text: "ČÁST PRVNÍ" }],
            plainText: "ČÁST PRVNÍ",
          },
          {
            id: "h1",
            anchorId: PROVISION_ANCHOR,
            type: "heading",
            level: 3,
            inlines: [{ type: "text", text: "§ 1729" }],
            plainText: "§ 1729",
          },
          {
            id: "p1",
            anchorId: `${PROVISION_ANCHOR}-odst_1`,
            type: "paragraph",
            inlines: [
              {
                type: "text",
                text: "The fee is 5 a day (dále jen „sazba“).",
              },
            ],
            plainText: "The fee is 5 a day (dále jen „sazba“).",
          },
        ],
        fulltext: "ČÁST PRVNÍ\n§ 1729\nThe fee is 5 a day (dále jen „sazba“).",
        expectedProvisionText: "§ 1729\nThe fee is 5 a day (dále jen „sazba“).",
        phraseQuery: "fee is",
        expectedDefinedTerm: "sazba",
      },
      {
        name: "an image inline",
        blocks: [
          {
            id: "part1",
            anchorId: "cast_1",
            type: "heading",
            level: 1,
            inlines: [{ type: "text", text: "ČÁST PRVNÍ " }, IMAGE_PLACEHOLDER],
            plainText: `ČÁST PRVNÍ ${OBJECT_SIGN}`,
          },
          {
            id: "h1",
            anchorId: PROVISION_ANCHOR,
            type: "heading",
            level: 3,
            inlines: [{ type: "text", text: "§ 1729 " }, IMAGE_PLACEHOLDER],
            plainText: `§ 1729 ${OBJECT_SIGN}`,
          },
          {
            id: "p1",
            anchorId: `${PROVISION_ANCHOR}-odst_1`,
            type: "paragraph",
            inlines: [
              { type: "text", text: "The fee is " },
              IMAGE_PLACEHOLDER,
              { type: "text", text: " a day (dále jen „sazba " },
              IMAGE_PLACEHOLDER,
              { type: "text", text: "“)." },
            ],
            plainText: `The fee is ${OBJECT_SIGN} a day (dále jen „sazba ${OBJECT_SIGN}“).`,
          },
        ],
        fulltext: `ČÁST PRVNÍ ${OBJECT_SIGN}\n§ 1729 ${OBJECT_SIGN}\nThe fee is ${OBJECT_SIGN} a day (dále jen „sazba ${OBJECT_SIGN}“).`,
        expectedProvisionText: `§ 1729 ${OBJECT_SIGN}\nThe fee is ${OBJECT_SIGN} a day (dále jen „sazba ${OBJECT_SIGN}“).`,
        phraseQuery: "is a",
        expectedDefinedTerm: `sazba ${OBJECT_SIGN}`,
      },
      {
        name: "a sign the publisher prints",
        blocks: [
          {
            id: "part1",
            anchorId: "cast_1",
            type: "heading",
            level: 1,
            inlines: [{ type: "text", text: `ČÁST PRVNÍ ${OBJECT_SIGN}` }],
            plainText: `ČÁST PRVNÍ ${OBJECT_SIGN}`,
          },
          {
            id: "h1",
            anchorId: PROVISION_ANCHOR,
            type: "heading",
            level: 3,
            inlines: [{ type: "text", text: `§ 1729 ${OBJECT_SIGN}` }],
            plainText: `§ 1729 ${OBJECT_SIGN}`,
          },
          {
            id: "p1",
            anchorId: `${PROVISION_ANCHOR}-odst_1`,
            type: "paragraph",
            inlines: [
              {
                type: "text",
                text: `The fee is ${OBJECT_SIGN} a day (dále jen „sazba ${OBJECT_SIGN}“).`,
              },
            ],
            plainText: `The fee is ${OBJECT_SIGN} a day (dále jen „sazba ${OBJECT_SIGN}“).`,
          },
        ],
        fulltext: `ČÁST PRVNÍ ${OBJECT_SIGN}\n§ 1729 ${OBJECT_SIGN}\nThe fee is ${OBJECT_SIGN} a day (dále jen „sazba ${OBJECT_SIGN}“).`,
        expectedProvisionText: `§ 1729 ${OBJECT_SIGN}\nThe fee is ${OBJECT_SIGN} a day (dále jen „sazba ${OBJECT_SIGN}“).`,
        phraseQuery: "is a",
        expectedDefinedTerm: `sazba ${OBJECT_SIGN}`,
      },
      {
        name: "fulltext with more signs than the blocks",
        blocks: [
          {
            id: "h1",
            anchorId: PROVISION_ANCHOR,
            type: "heading",
            level: 3,
            inlines: [{ type: "text", text: "§ 1729" }],
            plainText: "§ 1729",
          },
          {
            id: "p1",
            anchorId: `${PROVISION_ANCHOR}-odst_1`,
            type: "paragraph",
            inlines: [{ type: "text", text: "The fee is 5 a day." }],
            plainText: "The fee is 5 a day.",
          },
        ],
        fulltext: `§ 1729\nThe fee is ${OBJECT_SIGN} a day.`,
        expectedProvisionText: "§ 1729\nThe fee is 5 a day.",
        phraseQuery: "fee is",
        expectedDefinedTerm: null,
      },
      {
        name: "fulltext with fewer signs than the blocks",
        blocks: [
          {
            id: "h1",
            anchorId: PROVISION_ANCHOR,
            type: "heading",
            level: 3,
            inlines: [{ type: "text", text: "§ 1729" }],
            plainText: "§ 1729",
          },
          {
            id: "p1",
            anchorId: `${PROVISION_ANCHOR}-odst_1`,
            type: "paragraph",
            inlines: [
              { type: "text", text: "The fee is " },
              IMAGE_PLACEHOLDER,
              { type: "text", text: " and " },
              IMAGE_PLACEHOLDER,
              { type: "text", text: " a day." },
            ],
            plainText: `The fee is ${OBJECT_SIGN} and ${OBJECT_SIGN} a day.`,
          },
        ],
        fulltext: `§ 1729\nThe fee is ${OBJECT_SIGN} a day.`,
        expectedProvisionText: `§ 1729\nThe fee is ${OBJECT_SIGN} and ${OBJECT_SIGN} a day.`,
        phraseQuery: "is and",
        expectedDefinedTerm: null,
      },
      {
        name: "no blocks at all",
        blocks: null,
        fulltext: `The fee is ${OBJECT_SIGN} a day.`,
        expectedProvisionText: null,
        phraseQuery: null,
        expectedDefinedTerm: null,
      },
    ];
    test.each(gaplessCases)(
      "acts without a gap node answer unchanged ($name)",
      async ({
        blocks: caseBlocks,
        expectedDefinedTerm,
        expectedProvisionText,
        fulltext,
        phraseQuery,
      }) => {
        readPublicLegislationHandlerMock.mockResolvedValue({
          ...createStatuteReadResult(),
          status: "current",
          documentAst:
            caseBlocks === null
              ? null
              : { ...createStatuteAst(), blocks: caseBlocks },
          fulltext,
        });
        if (caseBlocks !== null) {
          readVersionBlocksMock.mockResolvedValue(structureOf(caseBlocks));
        }

        const readPage = asTestRaw<{ statute: StatedText }>(
          await call("read_statute", { eli: STATUTE_ELI }),
        );
        expect(readPage.statute.text).toBe(fulltext);
        expect(readPage.statute).not.toHaveProperty("textComplete");
        expect(readPage.statute).not.toHaveProperty("textGaps");

        const fetched = asTestRaw<{ text: string; metadata: StatedText }>(
          await call("fetch", { id: `statute:${STATUTE_ELI}` }),
        );
        expect(fetched.text).toBe(fulltext);
        expect(fetched.metadata).not.toHaveProperty("textComplete");
        expect(fetched.metadata).not.toHaveProperty("textGaps");

        searchLegislationHandlerMock.mockResolvedValue({
          paginationOutcome: SEARCH_PAGINATION_COMPLETE,
          pageReach: SEARCH_PAGE_REACH.REACHED,
          items: [
            {
              country: "CZE",
              documentId: STATUTE_ID,
              documentType: "zákon",
              effectiveDate: "2014-01-01",
              wordingCheck: "date_unchecked",
              versionValidFrom: "2014-01-01",
              versionValidTo: null,
              eli: STATUTE_ELI,
              headline: fulltext,
              language: "cs",
              match: { type: "strict" },
              score: 1,
              slug: "89-2012-sb-obcansky-zakonik",
              sourceUrl: "https://example.test/89-2012",
              status: "in_force",
              title: STATUTE_TITLE,
            },
          ],
          nextCursor: null,
          total: { type: SEARCH_TOTAL_TYPE.NOT_COUNTED },
        });
        const snippetSearch = asTestRaw<{ results: { snippet: string }[] }>(
          await call("search_legislation", { country: "CZE", query: "fee" }),
        );
        expect(snippetSearch.results.at(0)?.snippet).toBe(fulltext);

        if (caseBlocks !== null) {
          const { items } = asTestRaw<{
            items: (StatedText & { headingPath?: string[] })[];
          }>(
            await call("read_statute_provisions", {
              items: [{ anchor: PROVISION_ANCHOR, eli: STATUTE_ELI }],
            }),
          );
          const item = items.at(0);
          expect(item?.text).toBe(expectedProvisionText);
          const expectedHeadingPath = caseBlocks
            .filter((block) => block.type === "heading")
            .map((block) => block.plainText);
          expect(item?.headingPath).toEqual(expectedHeadingPath);
          expect(item).not.toHaveProperty("textComplete");
          expect(item).not.toHaveProperty("textGaps");

          const searched = asTestRaw<{
            statute: StatedText & {
              matches?: { hitCount: number; provisions: { anchor: string }[] };
            };
          }>(
            await call("read_statute", {
              eli: STATUTE_ELI,
              query: phraseQuery ?? "fee",
            }),
          );
          expect(searched.statute.matches?.hitCount).toBeGreaterThan(0);
          expect(searched.statute).not.toHaveProperty("textComplete");
          expect(searched.statute).not.toHaveProperty("textGaps");

          const preview = buildProvisionPreview({
            anchor: PROVISION_ANCHOR,
            blocks: caseBlocks,
            citedAnchor: undefined,
            day: "2020-01-01",
            version: {
              country: "CZE",
              id: toSafeId<"legislationDocument">(STATUTE_ID),
              language: "cs",
            },
          });
          const ancestorHeadings = caseBlocks.filter(
            (block) =>
              block.type === "heading" && block.anchorId !== PROVISION_ANCHOR,
          );
          expect(preview.headings.map(({ text }) => text)).toEqual(
            ancestorHeadings.map(({ plainText }) => plainText),
          );
          expect(preview.heading?.gaps).toBeUndefined();
          expect(preview.blocks.every(({ gaps }) => gaps === undefined)).toBe(
            true,
          );

          if (expectedDefinedTerm !== null && expectedProvisionText !== null) {
            const terms = statuteTermFields({
              blocks: caseBlocks,
              language: "cs",
              provisionAnchor: PROVISION_ANCHOR,
              text: expectedProvisionText,
            });
            expect(terms.definesTerms?.map(({ term }) => term)).toEqual([
              expectedDefinedTerm,
            ]);
          }
        }

        resolveStatuteWorkVersionMock.mockResolvedValue({
          type: "expression",
          asOf: null,
          id: STATUTE_ID,
        });
        readProvisionHistoryHandlerMock.mockResolvedValue({
          items: [
            {
              country: "CZE",
              slug: "89-2012-sb-obcansky-zakonik",
              sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
              allowsDerivedAi: true,
              status: "found",
              wordingChange: "unknown",
              governingText: [],
              ...PROVISION_LABEL,
              documentId: STATUTE_ID,
              text: fulltext,
              versionValidFrom: "2014-01-01",
              versionValidTo: null,
            },
          ],
          nextCursor: null,
        });
        const history = asTestRaw<{ items: StatedText[] }>(
          await call("read_provision_history", {
            anchor: PROVISION_ANCHOR,
            eli: STATUTE_ELI,
          }),
        );
        expect(history.items.at(0)?.text).toBe(fulltext);
        expect(history.items.at(0)).not.toHaveProperty("textComplete");
        expect(history.items.at(0)).not.toHaveProperty("textGaps");
      },
    );

    test("read_statute without query states gaps when text is withheld", async () => {
      readPublicLegislationHandlerMock.mockResolvedValue({
        ...createStatuteReadResult(),
        allowsDerivedAi: false,
        status: "current",
        documentAst: { ...createStatuteAst(), blocks },
      });
      const page = asTestRaw<{ statute: StatedText }>(
        await call("read_statute", { eli: STATUTE_ELI }),
      );
      expect(page.statute.text).toBeNull();
      expect(page.statute).toMatchObject({
        textComplete: false,
        textGaps: {
          here: 0,
          elsewhere: 2,
          places: [
            { where: "elsewhere", ...PICTURE_PLACE },
            { where: "elsewhere", ...FORMULA_PLACE },
          ],
        },
      });
    });
  });

  test("read_statute and read_statute_provisions read a Work held only as promulgated and say so", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "promulgated-only",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readPublicLegislationHandlerMock.mockResolvedValue({
      ...createStatuteReadResult(),
      wordingCheck: "original_wording",
      expressionKind: "promulgated",
    });
    listStatuteVersionsHandlerMock.mockResolvedValue(
      createStatuteVersionsPage(),
    );
    readLegislationProvisionVersionsMock.mockResolvedValue([
      { ...createProvisionVersionRow(), expressionKind: "promulgated" },
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));

    expect(
      parseToolPayload(
        await handleMcpToolCall({
          args: { eli: STATUTE_ELI },
          context: createContext(),
          toolName: "read_statute",
        }),
      ),
    ).toMatchObject({
      statute: { documentId: STATUTE_ID, expressionKind: "promulgated" },
    });
    expect(
      parseToolPayload(
        await handleMcpToolCall({
          args: { items: [{ anchor: PROVISION_ANCHOR, eli: STATUTE_ELI }] },
          context: createContext(),
          toolName: "read_statute_provisions",
        }),
      ),
    ).toMatchObject({
      items: [
        {
          documentId: STATUTE_ID,
          expressionKind: "promulgated",
          status: "found",
          windowDisposition: "effective",
        },
      ],
    });
  });

  test("read_statute_provisions answers each entry in input order and resolves each work once", async () => {
    resolveStatuteExpressionMock.mockImplementation(
      async ({ asOf, eli }: { asOf?: string; eli: string }) => {
        if (eli !== STATUTE_ELI) {
          return await Promise.resolve({
            type: "unknown-work",
            basis: missingBasis,
          });
        }
        return await Promise.resolve(
          asOf === undefined
            ? { type: "expression", asOf: "2020-01-01", id: STATUTE_ID }
            : {
                type: "uncovered-date",
                reason: "before_first_wording",
                basis: missingBasis,
              },
        );
      },
    );
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));

    const result = await handleMcpToolCall({
      args: {
        items: [
          { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI },
          { anchor: "par_9999", eli: STATUTE_ELI },
          { anchor: PROVISION_ANCHOR, as_of: "1990-01-01", eli: STATUTE_ELI },
          { anchor: "par_1", eli: "https://www.e-sbirka.cz/eli/cz/sb/9999/1" },
          // The same address as the first entry: it must be answered again
          // without resolving or re-reading the consolidation.
          { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI },
        ],
      },
      context: createContext(),
      toolName: "read_statute_provisions",
    });

    // Five entries, three distinct (eli, language, as_of) addresses, one
    // consolidation: one resolution per address and one AST read in total.
    expect(resolveStatuteExpressionMock).toHaveBeenCalledTimes(3);
    expect(
      readLegislationProvisionVersionsMock.mock.calls.at(0)?.at(0),
    ).toMatchObject({
      documentIds: [STATUTE_ID],
      surface: "search",
    });
    expect(readVersionBlocksMock).toHaveBeenCalledTimes(1);
    expect(readVersionBlocksMock.mock.calls.at(0)?.at(0)).toMatchObject({
      purpose: "derived-ai",
    });

    const payload = parseToolPayload(result);
    expect(payload).toMatchObject({
      items: [
        {
          anchor: PROVISION_ANCHOR,
          // A source list names the reader link by it, not by the host.
          citation: "§ 1729 89/2012 Sb.",
          documentId: STATUTE_ID,
          eli: STATUTE_ELI,
          status: "found",
          documentStatus: "unknown",
          // A provision is bounded far below the document text window, so
          // this fixture's long body is cut here and says so.
          truncated: true,
          versionValidFrom: "2014-01-01",
          versionValidTo: null,
        },
        {
          anchor: "par_9999",
          status: "provision_not_found",
          basis: { asOf: "2020-01-01", completeness: "complete" },
        },
        {
          anchor: PROVISION_ANCHOR,
          reason: "before_first_wording",
          status: "uncovered_date",
          basis: missingBasis,
        },
        { anchor: "par_1", status: "not_found" },
        { anchor: PROVISION_ANCHOR, status: "found" },
      ],
    });
    const items = isRecord(payload) ? payload["items"] : undefined;
    const first = Array.isArray(items) ? items.at(0) : undefined;
    const text = isRecord(first) ? first["text"] : undefined;
    expect(typeof text === "string" ? text.length : null).toBe(
      LIMITS.legislationProvisionTextChars,
    );
  });

  test("read_statute_provisions reads one entry sent at the top level as a batch of that entry", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));

    const result = await handleMcpToolCall({
      args: { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "read_statute_provisions",
        "sends one entry's fields beside items[] instead of inside it",
      ),
    });

    expect(result.isError).not.toBe(true);
    expect(parseToolPayload(result)).toMatchObject({
      items: [{ anchor: PROVISION_ANCHOR, eli: STATUTE_ELI, status: "found" }],
    });
    expect(
      result.content.some(
        (item) =>
          item.type === "text" &&
          item.text.startsWith("Input read:") &&
          item.text.includes("one items[] entry"),
      ),
    ).toBe(true);
  });

  test("read_statute_provisions narrows to a sub-anchor in each publisher's grammar", async () => {
    const slovakEli = "https://www.slov-lex.sk/pravne-predpisy/SK/ZZ/2015/160";
    const slovakId = "00000000-0000-4000-8000-000000021003";
    const paragraph = (anchorId: string, text: string) => ({
      anchorId,
      id: anchorId,
      inlines: [{ type: "text", text }],
      plainText: text,
      type: "paragraph",
    });
    const slovakBlocks = [
      {
        anchorId: "paragraf-36",
        id: "paragraf-36",
        inlines: [{ type: "text", text: "§ 36" }],
        level: 3,
        plainText: "§ 36",
        type: "heading",
      },
      paragraph("paragraf-36.odsek-1", "(1) Návrh obsahuje"),
      paragraph("paragraf-36.pismeno-a", "a) označenie súdu,"),
      paragraph("paragraf-36.pismeno-a.bod-1", "1. sídlo súdu,"),
      paragraph("paragraf-36.pismeno-b", "b) označenie účastníkov."),
    ];
    resolveStatuteExpressionMock.mockImplementation(
      async ({ eli }: { eli: string }) =>
        await Promise.resolve({
          type: "expression",
          asOf: "2020-01-01",
          id: eli === slovakEli ? slovakId : STATUTE_ID,
        }),
    );
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
      createProvisionVersionRow({
        country: "SVK",
        eli: slovakEli,
        id: slovakId,
      }),
    ]);
    readVersionBlocksMock.mockImplementation(
      async ({ row }) =>
        await Promise.resolve(
          structureOf(
            String(row.id) === slovakId ? slovakBlocks : createStatuteBlocks(),
          ),
        ),
    );

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            { anchor: "paragraf-36.pismeno-a", eli: slovakEli },
            { anchor: `${PROVISION_ANCHOR}-odst_1`, eli: STATUTE_ELI },
            // Malformed in the publisher's grammar, or written in another's.
            { anchor: "paragraf-36.", eli: slovakEli },
            { anchor: "paragraf-36-pismeno-a", eli: slovakEli },
            { anchor: `${PROVISION_ANCHOR}.odst_1`, eli: STATUTE_ELI },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );

    expect(payload).toMatchObject({
      items: [
        {
          anchor: "paragraf-36.pismeno-a",
          status: "found",
          text: "a) označenie súdu,\n1. sídlo súdu,",
        },
        { anchor: `${PROVISION_ANCHOR}-odst_1`, status: "found" },
        { anchor: "paragraf-36.", status: "provision_not_found" },
        { anchor: "paragraf-36-pismeno-a", status: "provision_not_found" },
        { anchor: `${PROVISION_ANCHOR}.odst_1`, status: "provision_not_found" },
      ],
    });
  });

  test("read_statute_provisions places each provision in its act's structure", async () => {
    const heading = (anchorId: string, level: number, text: string) => ({
      anchorId,
      id: anchorId,
      inlines: [{ type: "text", text }],
      level,
      plainText: text,
      type: "heading",
    });
    const paragraph = (anchorId: string, text: string) => ({
      anchorId,
      id: anchorId,
      inlines: [{ type: "text", text }],
      plainText: text,
      type: "paragraph",
    });
    // Two titles of one part that each open a division on the general
    // meeting, as a business corporations act does for its two company forms.
    const part = "ČÁST DRUHÁ\nOBCHODNÍ SPOLEČNOSTI";
    const limited = "HLAVA IV\nSPOLEČNOST S RUČENÍM OMEZENÝM";
    const joint = "HLAVA V\nAKCIOVÁ SPOLEČNOST";
    const meeting = "Díl 4\nValná hromada";
    const blocks = [
      heading("cast_2", 1, part),
      heading("hlava_4", 2, limited),
      heading("dil_4", 3, meeting),
      heading("par_190", 4, "§ 190\nPůsobnost"),
      paragraph("par_190-odst_1", "(1) Valná hromada rozhoduje."),
      heading("hlava_5", 2, joint),
      heading("dil_5", 3, meeting),
      heading("par_421", 4, "§ 421\nPůsobnost"),
      paragraph("par_421-odst_1", "(1) Valná hromada rozhoduje."),
      // Nested past the bound: part, title, division, subdivision and four
      // more levels above one section.
      heading("hlava_6", 2, "HLAVA VI"),
      heading("dil_1", 3, "Díl 1"),
      heading("oddil_1", 4, "Oddíl 1"),
      heading("pododdil_1", 5, "Pododdíl 1"),
      heading("skupina_1", 6, "Skupina 1"),
      heading("par_600", 7, "§ 600"),
      paragraph("par_600-odst_1", "(1) Text."),
    ];
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(blocks));

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            { anchor: "par_190", eli: STATUTE_ELI },
            { anchor: "par_421-odst_1", eli: STATUTE_ELI },
            { anchor: "par_600", eli: STATUTE_ELI },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );

    expect(payload).toMatchObject({
      items: [
        {
          status: "found",
          headingPath: [part, limited, meeting, "§ 190\nPůsobnost"],
        },
        // A subdivision is placed by the provision it is filed under.
        {
          status: "found",
          headingPath: [part, joint, meeting, "§ 421\nPůsobnost"],
        },
        {
          status: "found",
          headingPath: [
            part,
            "Díl 1",
            "Oddíl 1",
            "Pododdíl 1",
            "Skupina 1",
            "§ 600",
          ],
          headingPathTruncated: true,
        },
      ],
    });
    const items =
      isRecord(payload) && Array.isArray(payload["items"])
        ? payload["items"]
        : [];
    expect(
      items
        .slice(0, 2)
        .map((item) => isRecord(item) && item["headingPathTruncated"]),
    ).toEqual([undefined, undefined]);
  });

  test("read_statute_provisions names the terms a provision defines and uses", async () => {
    const heading = (anchorId: string, level: number, text: string) => ({
      anchorId,
      id: anchorId,
      inlines: [{ type: "text", text }],
      level,
      plainText: text,
      type: "heading",
    });
    const paragraph = (anchorId: string, text: string) => ({
      anchorId,
      id: anchorId,
      inlines: [{ type: "text", text }],
      plainText: text,
      type: "paragraph",
    });
    const general = "ČÁST PRVNÍ\nOBECNÁ USTANOVENÍ";
    const companies = "ČÁST DRUHÁ\nOBCHODNÍ SPOLEČNOSTI";
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(
      structureOf([
        heading("cast_1", 1, general),
        heading("par_1", 3, "§ 1"),
        paragraph(
          "par_1-odst_1",
          "(1) Tento zákon upravuje poměry obchodních společností a družstva (dále jen „obchodní korporace“).",
        ),
        heading("cast_2", 1, companies),
        heading("par_41", 3, "§ 41"),
        paragraph(
          "par_41-odst_1",
          `(1) Obchodní korporace jedná statutárním orgánem. ${"a".repeat(LIMITS.legislationProvisionTextChars)}`,
        ),
      ]),
    );

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            { anchor: "par_1", eli: STATUTE_ELI },
            { anchor: "par_41", eli: STATUTE_ELI },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );
    expect(payload).toMatchObject({
      items: [
        {
          status: "found",
          definesTerms: [
            {
              term: "obchodní korporace",
              scope: "act",
              usedIn: [{ headingPath: [companies], anchors: ["par_41"] }],
              usedInTotal: 1,
            },
          ],
        },
        {
          status: "found",
          usesTerms: [
            { term: "obchodní korporace", definedIn: "par_1-odst_1" },
          ],
        },
      ],
    });

    // A continuation window carries on the same text without the terms.
    const items =
      isRecord(payload) && Array.isArray(payload["items"])
        ? payload["items"]
        : [];
    const second = items.at(1);
    const cursor = isRecord(second) ? second["nextTextCursor"] : undefined;
    if (typeof cursor !== "string") {
      panic("Expected a continuation cursor on the second item");
    }
    const next = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [{ anchor: "par_41", eli: STATUTE_ELI, text_cursor: cursor }],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );
    const continued =
      isRecord(next) && Array.isArray(next["items"]) ? next["items"].at(0) : {};
    expect(isRecord(continued) && "usesTerms" in continued).toBe(false);
  });

  test.each([
    { type: "unreadable", completeness: "partial" },
    { type: "no-blocks", completeness: "unchecked" },
  ] as const)(
    "read_statute_provisions answers unavailable when the structure is $type",
    async ({ type, completeness }) => {
      resolveStatuteExpressionMock.mockResolvedValue({
        type: "expression",
        asOf: "2020-01-01",
        id: STATUTE_ID,
      });
      readLegislationProvisionVersionsMock.mockResolvedValue([
        createProvisionVersionRow(),
      ]);
      readVersionBlocksMock.mockResolvedValue({ type });

      expect(
        parseToolPayload(
          await handleMcpToolCall({
            args: { items: [{ anchor: "par_9999", eli: STATUTE_ELI }] },
            context: createContext(),
            toolName: "read_statute_provisions",
          }),
        ),
      ).toMatchObject({
        items: [
          {
            anchor: "par_9999",
            eli: STATUTE_ELI,
            status: "unavailable",
            message: expect.stringContaining("was not checked"),
            basis: {
              read: "document",
              scope: STATUTE_ELI,
              sourceDocument: STATUTE_ID,
              completeness,
            },
          },
        ],
      });
    },
  );

  test("read_statute_provisions reads an open-start consolidation by document handle", async () => {
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow({
        id: STATUTE_PRIOR_ID,
        versionValidFrom: null,
      }),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            {
              anchor: PROVISION_ANCHOR,
              consolidation_id: STATUTE_PRIOR_ID,
              eli: STATUTE_ELI,
            },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );

    expect(resolveStatuteExpressionMock).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      items: [
        {
          documentId: STATUTE_PRIOR_ID,
          status: "found",
          versionValidFrom: null,
        },
      ],
    });

    // The handle reads the same consolidation under its deprecated name.
    const legacy = await handleMcpToolCall({
      args: {
        items: [
          {
            anchor: PROVISION_ANCHOR,
            document_id: STATUTE_PRIOR_ID,
            eli: STATUTE_ELI,
          },
        ],
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "read_statute_provisions",
        "sends document_id, the deprecated handle name the item schema no longer declares",
      ),
    });
    expect(legacy.isError).not.toBe(true);
    expect(resolveStatuteExpressionMock).not.toHaveBeenCalled();
    expect(parseToolPayload(legacy)).toEqual(payload);
  });

  test("read_statute_provisions refuses a document handle from another eli", async () => {
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow({ eli: "https://example.test/eli/other" }),
    ]);

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            {
              anchor: PROVISION_ANCHOR,
              consolidation_id: STATUTE_ID,
              eli: STATUTE_ELI,
            },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );

    expect(payload).toMatchObject({
      items: [
        {
          message:
            "This consolidation_id does not belong to the requested eli.",
          status: "not_found",
        },
      ],
    });
    expect(readVersionBlocksMock).not.toHaveBeenCalled();
  });

  test("read_statute_provisions reads a work under another identifier the publisher gives it", async () => {
    const alias = "https://www.e-sbirka.cz/eli/cz/sb/2012/8900";
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));

    const read = async (eli: string) =>
      asTestRaw<{ items: { eli: string; nextTextCursor: string }[] }>(
        parseToolPayload(
          await handleMcpToolCall({
            args: { items: [{ anchor: PROVISION_ANCHOR, eli }] },
            context: createContext(),
            toolName: "read_statute_provisions",
          }),
        ),
      ).items;
    const named = await read(STATUTE_ELI);

    expect(named).toMatchObject([{ status: "found" }]);
    // A cursor continues the identifier it was issued for.
    expect(await read(alias)).toEqual(
      named.map((item) => ({
        ...item,
        eli: alias,
        nextTextCursor: expect.any(String),
      })),
    );
  });

  test("read_statute_provisions does not blame the eli for a consolidation it no longer holds", async () => {
    readLegislationProvisionVersionsMock.mockResolvedValue([]);

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            {
              anchor: PROVISION_ANCHOR,
              consolidation_id: STATUTE_ID,
              eli: STATUTE_ELI,
            },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );

    expect(payload).toMatchObject({
      items: [
        {
          basis: { read: "document", completeness: "unchecked" },
          message: "This wording is unavailable. Retry with read_statute.",
          status: "not_found",
        },
      ],
    });
    expect(readVersionBlocksMock).not.toHaveBeenCalled();
  });

  test("read_statute_provisions refuses a document handle with as_of", async () => {
    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            {
              anchor: PROVISION_ANCHOR,
              as_of: "2014-01-01",
              consolidation_id: STATUTE_ID,
              eli: STATUTE_ELI,
            },
          ],
        },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );
    expect(payload).toMatchObject({ items: [{ status: "invalid" }] });
    expect(resolveStatuteExpressionMock).not.toHaveBeenCalled();
    expect(readLegislationProvisionVersionsMock).not.toHaveBeenCalled();
    expect(readVersionBlocksMock).not.toHaveBeenCalled();
  });

  test("read_statute_provisions pages text to exact reconstruction", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));
    const chunks: string[] = [];
    let textCursor: string | undefined;
    do {
      const payload = parseToolPayload(
        await handleMcpToolCall({
          args: {
            items: [
              {
                anchor: PROVISION_ANCHOR,
                eli: STATUTE_ELI,
                ...(textCursor === undefined
                  ? {}
                  : { text_cursor: textCursor }),
              },
            ],
          },
          context: createContext(),
          toolName: "read_statute_provisions",
        }),
      );
      const item =
        isRecord(payload) && Array.isArray(payload["items"])
          ? payload["items"].at(0)
          : undefined;
      expect(item).toMatchObject({ status: "found" });
      if (!isRecord(item) || typeof item["text"] !== "string") {
        throw new Error("Expected provision text");
      }
      expect(item["text"].length).toBeLessThanOrEqual(
        LIMITS.legislationProvisionTextChars,
      );
      // Structure travels once per read, like the governing wording.
      expect(item["headingPath"]).toEqual(
        textCursor === undefined ? ["§ 1729"] : undefined,
      );
      chunks.push(item["text"]);
      textCursor =
        typeof item["nextTextCursor"] === "string"
          ? item["nextTextCursor"]
          : undefined;
    } while (textCursor !== undefined);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(`§ 1729\n${LONG_PROVISION_BODY}`);
  });

  test("read_statute_provisions keeps an entry's disagreeing names within that entry", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));
    const entry = { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI };
    const result = await handleMcpToolCall({
      args: {
        items: [
          entry,
          {
            ...entry,
            consolidation_id: "00000000-0000-4000-8000-0000000000c1",
            document_id: "00000000-0000-4000-8000-0000000000c2",
          },
        ],
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "read_statute_provisions",
        "sends the deprecated document_id beside consolidation_id",
      ),
    });
    expect(result.isError).not.toBe(true);
    const refusal =
      "document_id is a deprecated alias of consolidation_id and the two disagree; send consolidation_id only.";
    expect(parseToolPayload(result)).toMatchObject({
      items: [
        { status: "found" },
        {
          index: 1,
          issues: [{ message: refusal, path: "items[].document_id" }],
          message: refusal,
          status: "invalid",
        },
      ],
    });
  });

  test("read_statute_provisions keeps cursor failures within their entries on MCP and CLI", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));
    const stale = windowBoundText({
      limit: 3,
      subject: JSON.stringify([STATUTE_ELI, PROVISION_ANCHOR, STATUTE_ID]),
      text: "Previous provision wording",
    });
    if (stale.type !== "window" || stale.nextTextCursor === null) {
      panic("Expected a stale provision continuation");
    }
    const entry = { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI };
    const result = await handleMcpToolCall({
      args: {
        items: [
          entry,
          { ...entry, text_cursor: "ptw1.invalid" },
          { ...entry, text_cursor: stale.nextTextCursor },
        ],
      },
      context: createContext(),
      toolName: "read_statute_provisions",
    });
    expect(result.isError).not.toBe(true);
    const payload = parseToolPayload(result);
    const message =
      "Invalid text_cursor. Retry this entry without text_cursor to read its current wording.";
    expect(payload).toMatchObject({
      items: [
        {
          status: "found",
          text: `§ 1729\n${LONG_PROVISION_BODY}`.slice(
            0,
            LIMITS.legislationProvisionTextChars,
          ),
        },
        {
          index: 1,
          status: "invalid",
          message,
          issues: [
            { path: "items[].text_cursor", message, reason: "foreign_cursor" },
          ],
        },
        {
          index: 2,
          status: "invalid",
          message,
          issues: [
            { path: "items[].text_cursor", message, reason: "foreign_cursor" },
          ],
        },
      ],
    });
    if (!isRecord(payload) || !Array.isArray(payload["items"])) {
      panic("Expected provision batch entries");
    }
    expect(payload["items"]).toHaveLength(3);
    const content = result.content.at(0);
    if (content?.type !== "text") {
      panic("Expected a text MCP response");
    }
    const cliPayload = parseCliPayload({ content: [content] });
    expect(cliPayload).toEqual(payload);
    const annotation = DEFAULT_MCP_CLI_ANNOTATIONS.read_statute_provisions;
    const plan = buildCliRenderPlan({
      payload: cliPayload,
      itemsKey: annotation.itemsKey,
      textPath: undefined,
      singleReadActive: false,
      columns: undefined,
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    renderCliResult({
      plan,
      format: "json",
      writers: {
        stdout: (text) => {
          stdout.push(text);
        },
        stderr: (text) => {
          stderr.push(text);
        },
      },
      allActive: false,
    });
    expect(JSON.parse(stdout.join(""))).toEqual(payload);
    expect(stderr).toEqual([]);
    expect(cliRenderPlanExitCode(plan) ?? 0).toBe(0);
  });

  test("read_statute_provisions withholds one entry's wording without failing the batch", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow({ allowsDerivedAi: false }),
    ]);

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: { items: [{ anchor: PROVISION_ANCHOR, eli: STATUTE_ELI }] },
        context: createContext(),
        toolName: "read_statute_provisions",
      }),
    );

    // A consolidation barred from derived AI use is never read at all: the
    // bytes are not fetched only to be dropped.
    expect(readVersionBlocksMock).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      items: [
        {
          anchor: PROVISION_ANCHOR,
          eli: STATUTE_ELI,
          message:
            "The source licence does not permit AI use of this wording. Read it at the statute's url instead.",
          status: "text_withheld",
        },
      ],
    });
  });

  test("read_statute_provisions answers a malformed entry beside the valid ones", async () => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "expression",
      asOf: "2020-01-01",
      id: STATUTE_ID,
    });
    readLegislationProvisionVersionsMock.mockResolvedValue([
      createProvisionVersionRow(),
    ]);
    readVersionBlocksMock.mockResolvedValue(structureOf(createStatuteBlocks()));

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: {
          items: [
            { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI },
            // Three ways to be refused: an empty anchor, a missing ELI, and a
            // property the entry schema does not declare.
            { anchor: "", eli: STATUTE_ELI },
            { anchor: PROVISION_ANCHOR },
            { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI, section: "1729" },
          ],
        },
        context: createContext(),
        toolName: uncheckedMcpToolName(
          "read_statute_provisions",
          "sends an entry without eli and one with section, which the item schema refuses",
        ),
      }),
    );

    // The valid entry was still resolved and read: one bad entry does not
    // sink the batch, which is the whole point of batching.
    expect(resolveStatuteExpressionMock).toHaveBeenCalledTimes(1);
    expect(readVersionBlocksMock).toHaveBeenCalledTimes(1);
    const items =
      isRecord(payload) && Array.isArray(payload["items"])
        ? payload["items"]
        : [];
    expect(
      items.map((item) => (isRecord(item) ? item["status"] : null)),
    ).toEqual(["found", "invalid", "invalid", "invalid"]);
    const refused = items.at(1);
    expect(refused).toMatchObject({ index: 1, status: "invalid" });
    expect(
      isRecord(refused) && Array.isArray(refused["issues"])
        ? refused["issues"]
        : [],
    ).not.toHaveLength(0);
  });

  const checkHistory = async (documentStatus: LegislationDocumentStatus) => {
    resolveStatuteWorkVersionMock.mockResolvedValue({
      type: "expression",
      asOf: null,
      id: STATUTE_ID,
    });
    readProvisionHistoryHandlerMock.mockResolvedValue({
      items: [
        {
          country: "CZE",
          slug: "89-2012-sb-obcansky-zakonik",
          sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
          allowsDerivedAi: true,
          status: "found",
          wordingChange: "changed",
          documentId: STATUTE_ID,
          text: "\u00a7 1729 as amended",
          governingText: [],
          versionValidFrom: "2014-01-01",
          versionValidTo: null,
          ...EFFECTIVE_LABEL,
          documentStatus,
        },
        {
          country: "CZE",
          slug: "89-2012-sb-obcansky-zakonik",
          sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
          allowsDerivedAi: true,
          status: "found",
          wordingChange: "changed",
          documentId: STATUTE_PRIOR_ID,
          text: "\u00a7 1729 as enacted",
          governingText: [],
          versionValidFrom: "2012-03-22",
          versionValidTo: "2013-12-31",
          ...EFFECTIVE_LABEL,
          documentStatus,
        },
        {
          // A consolidation whose structure could not be read: leaving it out
          // would read as the provision missing from it.
          country: "CZE",
          slug: "89-2012-sb-obcansky-zakonik",
          sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
          allowsDerivedAi: true,
          status: "unavailable",
          documentId: STATUTE_UNREADABLE_ID,
          versionValidFrom: "2010-01-01",
          versionValidTo: "2012-03-21",
          ...EFFECTIVE_LABEL,
          documentStatus,
        },
      ],
      nextCursor: "history_cursor_2",
    });

    const result = await handleMcpToolCall({
      args: { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI },
      context: createContext(),
      toolName: "read_provision_history",
    });

    // The Work resolver, never the as-of one: a repealed, expired or
    // not-yet-effective act has no applicable expression and every one of its
    // consolidations is still readable history.
    expect(resolveStatuteExpressionMock).not.toHaveBeenCalled();
    expect(resolveStatuteWorkVersionMock.mock.calls.at(0)?.at(0)).toEqual({
      eli: STATUTE_ELI,
    });
    expect(
      readProvisionHistoryHandlerMock.mock.calls.at(0)?.at(0),
    ).toMatchObject({
      anchor: PROVISION_ANCHOR,
      documentId: STATUTE_ID,
      query: { limit: LIMITS.legislationProvisionHistoryPageSizeDefault },
    });
    const recorded = {
      anchor: PROVISION_ANCHOR,
      eli: STATUTE_ELI,
      items: [
        {
          url: `${APP_BASE_URL}/law/cze/statutes/89-2012-sb-obcansky-zakonik/v/2014-01-01#${PROVISION_ANCHOR}`,
          source_url: "https://www.e-sbirka.cz/sb/2012/89",
          citation: "§ 1729 89/2012 Sb.",
          documentId: STATUTE_ID,
          resourceName: `stella://resource/legislation_document/id=${STATUTE_ID}`,
          status: "found",
          text: "\u00a7 1729 as amended",
          inlineScriptWarning: LEGACY_SCRIPT_WARNING,
          governingText: [],
          nextTextCursor: null,
          truncated: false,
          versionValidFrom: "2014-01-01",
          versionValidTo: null,
          ...EFFECTIVE_LABEL,
          documentStatus,
        },
        {
          url: `${APP_BASE_URL}/law/cze/statutes/89-2012-sb-obcansky-zakonik/v/2012-03-22#${PROVISION_ANCHOR}`,
          source_url: "https://www.e-sbirka.cz/sb/2012/89",
          citation: "§ 1729 89/2012 Sb.",
          documentId: STATUTE_PRIOR_ID,
          resourceName: `stella://resource/legislation_document/id=${STATUTE_PRIOR_ID}`,
          status: "found",
          text: "\u00a7 1729 as enacted",
          inlineScriptWarning: LEGACY_SCRIPT_WARNING,
          governingText: [],
          truncated: false,
          versionValidFrom: "2012-03-22",
          nextTextCursor: null,
          versionValidTo: "2013-12-31",
          ...EFFECTIVE_LABEL,
          documentStatus,
        },
        {
          url: `${APP_BASE_URL}/law/cze/statutes/89-2012-sb-obcansky-zakonik/v/2010-01-01#${PROVISION_ANCHOR}`,
          source_url: "https://www.e-sbirka.cz/sb/2012/89",
          citation: "§ 1729 89/2012 Sb.",
          documentId: STATUTE_UNREADABLE_ID,
          resourceName: `stella://resource/legislation_document/id=${STATUTE_UNREADABLE_ID}`,
          status: "unavailable",
          message:
            "This version has no readable structure, so it was not checked for the provision. Read its text with read_statute.",
          versionValidFrom: "2010-01-01",
          versionValidTo: "2012-03-21",
          ...EFFECTIVE_LABEL,
          documentStatus,
        },
      ],
      nextCursor: "history_cursor_2",
    };
    const payload = parseToolPayload(result);
    expect(payload).toEqual(recorded);
    const schema = READ_PROVISION_HISTORY_PROJECTION;
    // The previous strict app contract has the same branches without the optional end.
    const previous = v.strictObject({
      ...schema.entries,
      items: v.array(
        v.variant(
          "status",
          schema.entries.items.item.options.map(
            ({ entries: { windowEnd: _end, ...entries } }) =>
              v.strictObject(entries),
          ),
        ),
      ),
    });
    deepStrictEqual(v.parse(previous, result.structuredContent), recorded);
    deepStrictEqual(v.parse(schema, recorded), payload);
    expect(
      projectForChat({
        schema,
        payload,
        refRegistry: createChatRefRegistry(),
        dehydration: {
          args: { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI },
          resolvedMatterParams: {},
          resolvedEntityParams: {},
          dehydratedEntityRefs: new Map(),
          inputTargets: [],
        },
        source: "run-registry-tool",
        toolName: "read_provision_history",
      }),
    ).toEqual(Result.ok(recorded));
  };
  test.each(LEGISLATION_DOCUMENT_STATUSES)(
    "read_provision_history preserves the work and compatible %s answers",
    checkHistory,
  );

  test("read_provision_history withholds one barred version among readable ones", async () => {
    resolveStatuteWorkVersionMock.mockResolvedValue({
      type: "expression",
      asOf: null,
      id: STATUTE_ID,
    });
    readProvisionHistoryHandlerMock.mockResolvedValue({
      items: [
        {
          country: "CZE",
          slug: "89-2012-sb-obcansky-zakonik",
          sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
          allowsDerivedAi: true,
          status: "found",
          wordingChange: "changed",
          documentId: STATUTE_ID,
          text: "\u00a7 1729 as amended",
          governingText: [],
          versionValidFrom: "2014-01-01",
          versionValidTo: null,
          ...PROVISION_LABEL,
        },
        {
          // The Work was re-licensed between consolidations, so the gate is
          // per item: this wording never reaches the model.
          country: "CZE",
          slug: "89-2012-sb-obcansky-zakonik",
          sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
          allowsDerivedAi: false,
          status: "found",
          wordingChange: "changed",
          documentId: STATUTE_PRIOR_ID,
          text: "\u00a7 1729 as enacted",
          governingText: [],
          versionValidFrom: "2012-03-22",
          versionValidTo: "2013-12-31",
          ...PROVISION_LABEL,
        },
      ],
      nextCursor: null,
    });

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI },
        context: createContext(),
        toolName: "read_provision_history",
      }),
    );

    expect(payload).toEqual({
      anchor: PROVISION_ANCHOR,
      eli: STATUTE_ELI,
      items: [
        {
          url: `${APP_BASE_URL}/law/cze/statutes/89-2012-sb-obcansky-zakonik/v/2014-01-01#${PROVISION_ANCHOR}`,
          source_url: "https://www.e-sbirka.cz/sb/2012/89",
          citation: "§ 1729 89/2012 Sb.",
          documentId: STATUTE_ID,
          resourceName: `stella://resource/legislation_document/id=${STATUTE_ID}`,
          status: "found",
          text: "\u00a7 1729 as amended",
          inlineScriptWarning: LEGACY_SCRIPT_WARNING,
          governingText: [],
          truncated: false,
          versionValidFrom: "2014-01-01",
          nextTextCursor: null,
          versionValidTo: null,
          ...PROVISION_LABEL,
        },
        {
          url: `${APP_BASE_URL}/law/cze/statutes/89-2012-sb-obcansky-zakonik/v/2012-03-22#${PROVISION_ANCHOR}`,
          source_url: "https://www.e-sbirka.cz/sb/2012/89",
          citation: "§ 1729 89/2012 Sb.",
          documentId: STATUTE_PRIOR_ID,
          message:
            "The source licence does not permit AI use of this wording. Read it at the statute's url instead.",
          resourceName: `stella://resource/legislation_document/id=${STATUTE_PRIOR_ID}`,
          status: "text_withheld",
          versionValidFrom: "2012-03-22",
          versionValidTo: "2013-12-31",
          ...PROVISION_LABEL,
        },
      ],
      nextCursor: null,
    });
    expect(JSON.stringify(payload)).not.toContain("as enacted");
  });

  test("read_provision_history answers a version it could not read as unavailable whatever its licence", async () => {
    resolveStatuteWorkVersionMock.mockResolvedValue({
      type: "expression",
      asOf: null,
      id: STATUTE_ID,
    });
    readProvisionHistoryHandlerMock.mockResolvedValue({
      items: [true, false].map((allowsDerivedAi) => ({
        country: "CZE",
        slug: "89-2012-sb-obcansky-zakonik",
        sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
        allowsDerivedAi,
        status: "unavailable",
        documentId: STATUTE_UNREADABLE_ID,
        versionValidFrom: "2010-01-01",
        versionValidTo: "2012-03-21",
        ...PROVISION_LABEL,
      })),
      nextCursor: null,
    });

    const payload = parseToolPayload(
      await handleMcpToolCall({
        args: { anchor: PROVISION_ANCHOR, eli: STATUTE_ELI },
        context: createContext(),
        toolName: "read_provision_history",
      }),
    );

    expect(payload).toMatchObject({
      items: [{ status: "unavailable" }, { status: "unavailable" }],
    });
  });

  test("read_provision_history pages one long version to exact reconstruction", async () => {
    resolveStatuteWorkVersionMock.mockResolvedValue({
      type: "expression",
      asOf: null,
      id: STATUTE_ID,
    });
    const text = `§ 1729\n\n${LONG_PROVISION_BODY}`;
    readProvisionHistoryHandlerMock.mockResolvedValue({
      items: [
        {
          country: "CZE",
          slug: "89-2012-sb-obcansky-zakonik",
          sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
          allowsDerivedAi: true,
          status: "found",
          wordingChange: "changed",
          documentId: STATUTE_PRIOR_ID,
          text,
          governingText: [],
          versionValidFrom: null,
          versionValidTo: "2013-12-31",
          ...PROVISION_LABEL,
        },
      ],
      nextCursor: null,
    });
    const chunks: string[] = [];
    let textCursor: string | undefined;
    do {
      const payload = parseToolPayload(
        await handleMcpToolCall({
          args: {
            anchor: PROVISION_ANCHOR,
            eli: STATUTE_ELI,
            ...(textCursor === undefined ? {} : { text_cursor: textCursor }),
          },
          context: createContext(),
          toolName: "read_provision_history",
        }),
      );
      const item =
        isRecord(payload) && Array.isArray(payload["items"])
          ? payload["items"].at(0)
          : undefined;
      if (!isRecord(item) || typeof item["text"] !== "string") {
        throw new Error("Expected history text");
      }
      chunks.push(item["text"]);
      textCursor =
        typeof item["nextTextCursor"] === "string"
          ? item["nextTextCursor"]
          : undefined;
    } while (textCursor !== undefined);
    expect(chunks.join("")).toBe(text);
  });

  test("read_provision_history points at the outline when the anchor is absent", async () => {
    resolveStatuteWorkVersionMock.mockResolvedValue({
      type: "expression",
      asOf: null,
      id: STATUTE_ID,
    });
    readProvisionHistoryHandlerMock.mockResolvedValue({
      code: 404,
      response: provisionMiss(STATUTE_ID, "par_9999", {
        type: "absent",
        gaps: [],
      }),
    });

    expectErrorEnvelope(
      await handleMcpToolCall({
        args: { anchor: "par_9999", eli: STATUTE_ELI },
        context: createContext(),
        toolName: "read_provision_history",
      }),
      {
        code: "not_found",
        message: "Provision not found",
        legalAnswer: {
          reason: "unknown_section",
          basis: {
            read: "provision",
            scope: "par_9999",
            sourceDocument: STATUTE_ID,
            asOf: null,
            completeness: "complete",
          },
        },
        hint: "Call read_statute for this eli and pick an anchorId from its outline.",
      },
    );
  });

  test("search_case_law rejects invalid ISO dates", async () => {
    const result = await handleMcpToolCall({
      args: {
        country: "CZE",
        date_from: "2024-02-30",
        queries: ["shareholder dispute"],
      },
      context: createContext(),
      toolName: "search_case_law",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["message"]).toBe("Unrecognised: `date_from`.");
    expect(error["issues"]).toEqual([
      {
        path: "date_from",
        reason: "unrecognized",
        message: '"2024-02-30" is not a calendar date.',
      },
    ]);
    expect(error["hint"]).toContain("YYYY-MM-DD");
    expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
  });

  test("search_case_law normalizes an unambiguous localized date", async () => {
    searchDecisionsHandlerMock.mockResolvedValue({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: [],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
      queryUsed: "shareholder dispute",
      warnings: [],
    });

    const { observer } = await handleMcpToolCallWithCapturedObserver({
      args: {
        country: "CZE",
        date_from: "1. 10. 2026",
        queries: ["shareholder dispute"],
      },
      context: createContext(),
      toolName: "search_case_law",
    });

    expect(searchDecisionsHandlerMock).toHaveBeenCalledWith({
      body: expect.objectContaining({ dateFrom: "2026-10-01" }),
      caseLawDb: caseLawPublicReadDb,
      observer,
      signal: expect.any(AbortSignal),
      callScope: expect.any(Object),
    });
  });

  test("search_case_law rejects invalid source IDs", async () => {
    const result = await handleMcpToolCall({
      args: {
        country: "CZE",
        queries: ["shareholder dispute"],
        source_id: "not-a-uuid",
      },
      context: createContext(),
      toolName: "search_case_law",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "source_id",
        reason: "unrecognized",
        message: '"not-a-uuid" is not an id.',
      },
    ]);
    expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
  });

  /**
   * Inputs agents actually sent on a full-property client, kept verbatim: a
   * placeholder in every filter, an all-zero id, an open-ended date range and
   * a first-call cursor. Each is read as the absence it stands for, so the
   * search runs unfiltered instead of answering nothing, and the reading is
   * reported beside the result.
   */
  describe("search_case_law keeps the order the search answered in", () => {
    const pageIn = (
      hitOrder: "score" | "all_words_first",
      hits: readonly { id: string; match: "all_terms" | "some_terms" }[],
    ) => ({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: hits.map(({ id, match }) => ({
        ...createCaseLawHit(id, "Holding"),
        match,
      })),
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, hits.length),
      hitOrder,
      relaxedHitCount: hits.filter(({ match }) => match === "some_terms")
        .length,
      termDecisionCounts: null,
      queryUsed: "loajalita jednatel",
      warnings: [],
    });
    const resultIds = async (queries: string[]) => {
      const payload = parseToolPayload(
        await handleMcpToolCall({
          args: { country: "CZE", queries, limit: 10 },
          context: createContext(),
          toolName: "search_case_law",
        }),
      );
      if (!isRecord(payload) || !Array.isArray(payload["results"])) {
        throw new Error("expected a search payload");
      }
      return payload["results"].map((result: unknown) =>
        isRecord(result) ? result["decisionId"] : null,
      );
    };

    test.each([
      [
        "a score-ordered page, a partial match above a full one",
        pageIn("score", [
          { id: "partial-high", match: "some_terms" },
          { id: "full", match: "all_terms" },
          { id: "partial-low", match: "some_terms" },
        ]),
      ],
      [
        "a page whose full matches come first",
        pageIn("all_words_first", [
          { id: "full", match: "all_terms" },
          { id: "partial-high", match: "some_terms" },
          { id: "partial-low", match: "some_terms" },
        ]),
      ],
    ] as const)("%s reads the same through the tool", async (_name, page) => {
      searchDecisionsHandlerMock.mockResolvedValue(page);
      const http = page.hits.map(({ decisionId }) => decisionId);

      expect(await resultIds(["loajalita jednatel"])).toEqual(http);
      // Two phrasings answering the same page merge into that page's order.
      expect(
        await resultIds(["loajalita jednatel", "jednatel loajalita"]),
      ).toEqual(http);
    });

    test.each([
      ["score", "partial_matches_ranked", "partial_matches_appended"],
      ["all_words_first", "partial_matches_appended", "partial_matches_ranked"],
    ] as const)(
      "a %s page tells its partial matches by where it put them",
      async (hitOrder, told, never) => {
        searchDecisionsHandlerMock.mockResolvedValue(
          pageIn(hitOrder, [
            { id: "partial-high", match: "some_terms" },
            { id: "full", match: "all_terms" },
          ]),
        );
        const payload = parseToolPayload(
          await handleMcpToolCall({
            args: {
              country: "CZE",
              queries: ["loajalita jednatel", "jednatel loajalita"],
              limit: 10,
            },
            context: createContext(),
            toolName: "search_case_law",
          }),
        );
        const codes =
          isRecord(payload) && Array.isArray(payload["searches"])
            ? payload["searches"].flatMap((search: unknown) =>
                isRecord(search) && Array.isArray(search["warnings"])
                  ? search["warnings"].flatMap((warning: unknown) =>
                      isRecord(warning) ? [warning["code"]] : [],
                    )
                  : [],
              )
            : [];
        expect(codes).toContain(told);
        expect(codes).not.toContain(never);
      },
    );
  });

  describe("search_case_law warns about a long phrasing that came back short", () => {
    const SIX_TERMS = "promlčení náhrady škody subjektivní lhůta vědomost";
    const FIVE_TERMS = "promlčení náhrady škody subjektivní lhůta";
    const SIX_WORD_PHRASE = `"${SIX_TERMS}"`;

    const searchFor = async ({
      queryUsed,
      hits,
      limit,
      nextCursor = null,
      pageReach = SEARCH_PAGE_REACH.REACHED,
    }: {
      queryUsed: string;
      hits: number;
      limit: number;
      nextCursor?: string | null;
      pageReach?: SearchPageReach;
    }) => {
      searchDecisionsHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach,
        facets: null,
        hits: Array.from({ length: hits }, (_, index) =>
          createCaseLawHit(`decision-${String(index)}`, "Holding"),
        ),
        nextCursor,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, hits),
        queryUsed,
        warnings: [],
      });
      const result = await handleMcpToolCall({
        args: { queries: [queryUsed], country: "CZE", limit },
        context: createContext(),
        toolName: "search_case_law",
      });
      const payload = parseToolPayload(result);
      if (!isRecord(payload) || !Array.isArray(payload["searches"])) {
        throw new Error("expected a search payload");
      }
      return payload["searches"].flatMap((search: unknown) =>
        isRecord(search) && Array.isArray(search["warnings"])
          ? search["warnings"].flatMap((warning: unknown) =>
              isRecord(warning) && warning["code"] === "many_required_terms"
                ? [warning]
                : [],
            )
          : [],
      );
    };

    test("six required terms filling fewer slots than given are named", async () => {
      const warnings = await searchFor({
        queryUsed: SIX_TERMS,
        hits: 2,
        limit: 3,
      });

      expect(warnings).toHaveLength(1);
      expect(warnings.at(0)?.["message"]).toContain(
        SIX_TERMS.split(" ").join(", "),
      );
      // Read from the page already returned: one engine call per phrasing.
      expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(1);
    });

    test("a short page whose scan stopped on a budget is not called exhausted", async () => {
      // No cursor after it, but the scan stopped before the end of the
      // results, so nothing proves the phrasing found only these.
      const warnings = await searchFor({
        queryUsed: SIX_TERMS,
        hits: 2,
        limit: 3,
        pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
      });

      expect(warnings).toEqual([]);
    });

    test("a quoted six-word phrase counts each of its words", async () => {
      const warnings = await searchFor({
        queryUsed: SIX_WORD_PHRASE,
        hits: 2,
        limit: 3,
      });

      expect(warnings).toHaveLength(1);
      expect(warnings.at(0)?.["message"]).toContain("has 6 words");
      expect(warnings.at(0)?.["message"]).toContain(SIX_WORD_PHRASE);
    });

    test.each([
      ["five required terms", { queryUsed: FIVE_TERMS, hits: 2 }],
      ["every slot filled", { queryUsed: SIX_TERMS, hits: 3 }],
      [
        "a short first page that still carries a cursor",
        {
          queryUsed: SIX_TERMS,
          hits: 2,
          nextCursor: "next-page",
        },
      ],
    ] as const)("%s raises no warning", async (_name, options) => {
      expect(await searchFor({ ...options, limit: 3 })).toEqual([]);
      expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("search_case_law reads a full-property client's placeholders", () => {
    const searchedBody = (): Record<string, unknown> => {
      const body = searchDecisionsHandlerMock.mock.calls.at(0)?.at(0)?.body;
      if (!isRecord(body)) {
        throw new Error("expected the search to run");
      }
      return body;
    };

    const inputNotes = (
      result: Awaited<ReturnType<typeof handleMcpToolCall>>,
    ): string =>
      result.content
        .flatMap((item) => (item.type === "text" ? [item.text] : []))
        .filter((text) => text.startsWith("Input read:"))
        .join(" ");

    type SearchWarning = { code: string; message: string; hint: string };

    const searchWarnings = (
      result: Awaited<ReturnType<typeof handleMcpToolCall>>,
    ): SearchWarning[] => {
      const payload = parseToolPayload(result);
      if (!isRecord(payload) || !Array.isArray(payload["searches"])) {
        throw new Error("expected a search payload");
      }
      return payload["searches"].flatMap((search: unknown) => {
        if (!isRecord(search) || !Array.isArray(search["warnings"])) {
          return [];
        }
        const warnings: SearchWarning[] = search["warnings"];
        return warnings;
      });
    };

    const emptyPage = () => ({
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      pageReach: SEARCH_PAGE_REACH.REACHED,
      facets: null,
      hits: [],
      nextCursor: null,
      total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
      queryUsed: "promlčení náhrady škody",
      warnings: [],
    });

    beforeEach(() => {
      searchDecisionsHandlerMock.mockResolvedValue(emptyPage());
    });

    test.each([true, false])(
      "maps an apex court list, category and legal sentence presence (%s)",
      async (hasLegalSentence) => {
        await handleMcpToolCall({
          args: {
            queries: ["promlčení náhrady škody"],
            country: "CZE",
            courts: ["NS", "NSS", "ÚS", "NS"],
            category: "A",
            has_legal_sentence: hasLegalSentence,
            docket_registers: ["Cdo"],
            senate: 21,
          },
          context: createContext(),
          toolName: "search_case_law",
        });
        expect(searchedBody()).toMatchObject({
          courts: ["Nejvyšší soud", "Nejvyšší správní soud", "Ústavní soud"],
          category: "A",
          hasLegalSentence,
          docketRegisters: ["Cdo"],
          senate: 21,
        });
      },
    );

    // The anchor is the seek: the levels named from the section down without
    // a gap. A level named below a gap is matched by column, so the level
    // left out stays a wildcard (`§ 265b písm. g)` also reaches
    // `§ 265b odst. 1 písm. g)`).
    test.each([
      [
        "§ 316 odst. 2 ZP",
        { work: "262/2006 Sb.", anchor: "par_316-odst_2", subsection: "2" },
      ],
      [
        "§ 52 písm. g) zákoníku práce",
        { work: "262/2006 Sb.", anchor: "par_52", letter: "g" },
      ],
      [
        "§ 265b písm. g) trestního řádu",
        { work: "141/1961 Sb.", anchor: "par_265b", letter: "g" },
      ],
      ["§ 2910 OZ", { work: "89/2012 Sb.", anchor: "par_2910" }],
      ["čl. 10 Listiny", { work: "2/1993 Sb.", anchor: "cl_10" }],
      [
        "Article 6(1)(a) GDPR",
        {
          jurisdiction: "EU",
          work: "32016R0679",
          anchor: "art_6-par_1-pt_a",
          subsection: "1",
          letter: "a",
        },
      ],
      [
        "Article 6(a) GDPR",
        {
          jurisdiction: "EU",
          work: "32016R0679",
          anchor: "art_6",
          letter: "a",
        },
      ],
      // A padded paragraph reads in the stored spelling, in the seek anchor
      // as in the compared level.
      [
        "Article 6(01)(a) GDPR",
        {
          jurisdiction: "EU",
          work: "32016R0679",
          anchor: "art_6-par_1-pt_a",
          subsection: "1",
          letter: "a",
        },
      ],
    ])(
      "reads the provision %s onto every phrasing's search",
      async (provision, expected) => {
        const result = await handleMcpToolCall({
          args: {
            queries: ["kamerový systém na pracovišti", "monitorování"],
            country: "CZE",
            provision,
          },
          context: createContext(),
          toolName: "search_case_law",
        });
        expect(result.isError).toBeUndefined();
        expect(searchDecisionsHandlerMock).toHaveBeenCalledTimes(2);
        for (const [{ body }] of searchDecisionsHandlerMock.mock.calls) {
          // Exact: a level the caller left out is absent, so it matches any.
          const searched: { provision?: unknown } = body;
          expect(searched.provision).toEqual(expected);
        }
      },
    );

    test.each([
      [["kamera"], "Article 6(1)(f) GDPR"],
      [undefined, "Article 267 TFEU"],
      [undefined, "§ 2910 OZ"],
    ])(
      "a provision of an act no link names is refused as unknown, never an exact 0 (queries %p, %s)",
      async (queries, provision) => {
        readProvisionWorkLinkedMock.mockResolvedValue(false);
        const result = await handleMcpToolCall({
          args: {
            ...(queries === undefined ? {} : { queries }),
            country: "CZE",
            provision,
          },
          context: createContext(),
          toolName: "search_case_law",
        });
        expect(result.isError).toBe(true);
        expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
        expect(listCaseLawProvisionDecisionsMock).not.toHaveBeenCalled();
        expect(readCaseLawProvisionScopeMock).not.toHaveBeenCalled();
        const payload = parseToolPayload(result);
        expect(payload).toMatchObject({
          error: {
            code: "not_found",
            message: expect.stringContaining("no provision links"),
            hint: expect.stringContaining(JSON.stringify([provision])),
          },
        });
      },
    );

    test.each([
      ["kamerový systém", "names no section"],
      ["§ 316 odst. 2", "names no act"],
      ["§ 10 Listiny", "is not divided into the units"],
      ["§ 316 odst. 2 a 3 ZP", "several provisions or a range"],
      ["§ 316–318 ZP", "several provisions or a range"],
      ["Article 5 and Article 6 GDPR", "several provisions"],
      ["Article 6 GDPR and 7", "several provisions"],
      ["Article 6 GDPR and Article 7 GDPR", "several provisions"],
    ])(
      "refuses the provision %s before any search, naming the fix",
      async (provision, message) => {
        const result = await handleMcpToolCall({
          args: { queries: ["kamera"], country: "CZE", provision },
          context: createContext(),
          toolName: "search_case_law",
        });
        expect(result.isError).toBe(true);
        expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
        const payload = parseToolPayload(result);
        expect(payload).toMatchObject({
          error: { code: "validation_error" },
        });
        expect(JSON.stringify(payload)).toContain(message);
        expect(JSON.stringify(payload)).toContain('"hint"');
      },
    );

    test.each(["Article 5 and Article 6 GDPR", "citing Article 6(1)(a) GDPR"])(
      "the refusal of %s sends the caller to queries, not to another EU filter",
      async (provision) => {
        const result = await handleMcpToolCall({
          args: { queries: ["kamera"], country: "CZE", provision },
          context: createContext(),
          toolName: "search_case_law",
        });
        expect(parseToolPayload(result)).toMatchObject({
          error: {
            code: "validation_error",
            hint: "Omit provision and name the EU provisions in queries.",
          },
        });
      },
    );

    /** An index search with no serving generation, so no key filter. */
    const indexWithoutGeneration = () => {
      readCaseLawServingTargetMock.mockResolvedValue(
        Result.err(
          new CorpusServingGenerationAbsentError({
            message: "No serving corpus generation: case_law",
            family: "case_law",
          }),
        ),
      );
      return createContext({
        testDependencies: { legalSearchProvider: "corpus-index" },
      });
    };

    test("a provision cited too widely for one search says so once per call without counting every citation", async () => {
      readCaseLawProvisionScopeMock.mockResolvedValue({
        type: "broad",
      });
      const result = await handleMcpToolCall({
        args: {
          queries: ["odpovědnost lékaře", "újma na zdraví"],
          country: "CZE",
          provision: "§ 2910 OZ",
        },
        context: indexWithoutGeneration(),
        toolName: "search_case_law",
      });
      expect(result.isError).toBeUndefined();
      // Read once for the call, handed to every phrasing's search.
      expect(readCaseLawProvisionScopeMock).toHaveBeenCalledTimes(1);
      for (const [{ body }] of searchDecisionsHandlerMock.mock.calls) {
        const searched: { provisionScope?: unknown } = body;
        expect(searched.provisionScope).toEqual({
          type: "broad",
        });
      }
      const warnings = searchWarnings(result).filter(
        ({ code }) => code === "provision_cited_widely",
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.message).toContain("citation links");
      expect(warnings[0]?.message).toContain("§ 2910 OZ");
      expect(warnings[0]?.message).toContain("may be missing");
      expect(warnings[0]?.hint).toContain("subsection");
    });

    /** A broad § 2910 search under the corpus-index provider. */
    const searchWidelyCited = async (provision: string) => {
      readCaseLawProvisionScopeMock.mockResolvedValue({ type: "broad" });
      // Each phrasing reads the target through the call scope, as the
      // search does, and answers a failed read in its own outcome; a second
      // read of it would panic.
      const targetsSeen: unknown[] = [];
      searchDecisionsHandlerMock.mockImplementation(async ({ callScope }) => {
        const scope =
          callScope ?? panic("The MCP search passes its call scope");
        targetsSeen.push(
          await Result.tryPromise(
            async () =>
              await scope.servingTarget("CZE", async () =>
                panic("The serving target is read once per call"),
              ),
          ),
        );
        return emptyPage();
      });
      const result = await handleMcpToolCall({
        args: {
          queries: ["odpovědnost lékaře", "újma na zdraví"],
          country: "CZE",
          provision,
        },
        context: createContext({
          testDependencies: { legalSearchProvider: "corpus-index" },
        }),
        toolName: "search_case_law",
      });
      expect(result.isError).toBeUndefined();
      return {
        targetsSeen,
        warned: searchWarnings(result).some(
          ({ code }) => code === "provision_cited_widely",
        ),
      };
    };

    test.each([
      { provision: "§ 2910 OZ", warned: false },
      { provision: "§ 2910 odst. 1 OZ", warned: true },
    ])(
      "the served Czech index decides $provision by its key or leaves it to the links, warned: $warned, reading the call's one serving target",
      async ({ provision, warned }) => {
        const target = Result.ok(czeServingTarget());
        readCaseLawServingTargetMock.mockResolvedValue(target);
        const { targetsSeen, warned: seen } =
          await searchWidelyCited(provision);
        expect(seen).toBe(warned);
        // Read once for the provision and both phrasings.
        expect(readCaseLawServingTargetMock).toHaveBeenCalledTimes(1);
        expect(readCaseLawServingTargetMock).toHaveBeenCalledWith("CZE");
        expect(targetsSeen).toEqual([Result.ok(target), Result.ok(target)]);
      },
    );

    test.each([
      {
        name: "throws",
        read: async () => panic("The serving target read failed"),
      },
      {
        name: "finds no serving generation",
        read: async () =>
          Result.err(
            new CorpusServingGenerationAbsentError({
              message: "No serving corpus generation: case_law",
              family: "case_law",
            }),
          ),
      },
    ])(
      "a serving target read that $name keeps the widely cited warning",
      async ({ read }) => {
        readCaseLawServingTargetMock.mockImplementation(read);
        const { warned } = await searchWidelyCited("§ 2910 OZ");
        expect(warned).toBe(true);
        expect(readCaseLawServingTargetMock).toHaveBeenCalledTimes(1);
      },
    );

    test.each([{ type: "broad" }, { type: "unread" }] as const)(
      "under the database search, which checks every match against the links, a $type scope warns of no scan and reads no serving target",
      async (scope) => {
        readCaseLawProvisionScopeMock.mockResolvedValue(scope);
        const result = await handleMcpToolCall({
          args: {
            queries: ["odpovědnost lékaře"],
            country: "CZE",
            provision: "§ 2910 OZ",
          },
          context: createContext({
            testDependencies: { legalSearchProvider: "pg-fts" },
          }),
          toolName: "search_case_law",
        });
        expect(result.isError).toBeUndefined();
        expect(readCaseLawServingTargetMock).not.toHaveBeenCalled();
        const codes = searchWarnings(result).map(({ code }) => code);
        expect(codes).not.toContain("provision_cited_widely");
        expect(codes).not.toContain("provision_scope_unread");
      },
    );

    test("a scope read that ran out of budget does not claim the provision is widely cited", async () => {
      readCaseLawProvisionScopeMock.mockResolvedValue({ type: "unread" });
      const result = await handleMcpToolCall({
        args: {
          queries: ["odpovědnost lékaře"],
          country: "CZE",
          provision: "§ 2910 OZ",
        },
        context: indexWithoutGeneration(),
        toolName: "search_case_law",
      });
      expect(result.isError).toBeUndefined();
      const codes = searchWarnings(result).map(({ code }) => code);
      expect(codes).toContain("provision_scope_unread");
      expect(codes).not.toContain("provision_cited_widely");
    });

    test("a provision whose citing set fits raises no breadth warning", async () => {
      const result = await handleMcpToolCall({
        args: {
          queries: ["kamera"],
          country: "CZE",
          provision: "§ 316 odst. 2 ZP",
        },
        context: createContext(),
        toolName: "search_case_law",
      });
      expect(
        searchWarnings(result).some(
          ({ code }) => code === "provision_cited_widely",
        ),
      ).toBe(false);
    });

    test("a provision without queries lists its citing decisions without an exact total", async () => {
      const listCursor = encodePaginationCursor(["list", 21, "next"]);
      listCaseLawProvisionDecisionsMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        facets: null,
        hits: [],
        nextCursor: "next-page",
        total: { type: "not_counted" },
        queryUsed: "",
        warnings: [],
      });
      const result = await handleMcpToolCall({
        args: {
          country: "CZE",
          provision: "§ 316 odst. 2 ZP",
          courts: ["NS"],
          sort: "newest",
          cursor: listCursor,
        },
        context: createContext(),
        toolName: "search_case_law",
      });
      expect(result.isError).toBeUndefined();
      expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
      expect(readCaseLawProvisionScopeMock).not.toHaveBeenCalled();
      expect(listCaseLawProvisionDecisionsMock).toHaveBeenCalledTimes(1);
      const [{ body }] = listCaseLawProvisionDecisionsMock.mock.calls[0] ?? [];
      expect(body).toMatchObject({
        country: "CZE",
        courts: ["Nejvyšší soud"],
        sort: "newest",
        // The list's own cursor is passed through, not split per phrasing.
        cursor: listCursor,
        provision: {
          work: "262/2006 Sb.",
          anchor: "par_316-odst_2",
          subsection: "2",
        },
      });
      expect(parseToolPayload(result)).toMatchObject({
        total: { type: "not_counted" },
        nextCursor: "next-page",
        searches: [{ query: "§ 316 odst. 2 ZP" }],
      });
    });

    test("neither queries nor a provision is refused with the fix", async () => {
      const result = await handleMcpToolCall({
        args: { country: "CZE" },
        context: createContext(),
        toolName: "search_case_law",
      });
      expect(result.isError).toBe(true);
      expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
      expect(listCaseLawProvisionDecisionsMock).not.toHaveBeenCalled();
      expect(parseToolPayload(result)).toMatchObject({
        error: {
          code: "validation_error",
          message: "Pass queries, a provision, or both",
          hint: expect.stringContaining("provision"),
        },
      });
    });

    test("placeholder filters, a zero id and open bounds narrow nothing", async () => {
      const result = await handleMcpToolCall({
        args: {
          queries: ["promlčení náhrady škody"],
          limit: 10,
          cursor: "",
          court: " ",
          country: "CZE",
          language: "-",
          decision_type: "all",
          source_id: "00000000-0000-0000-0000-000000000000",
          date_from: "0001-01-01",
          date_to: "9999-12-31",
          sort: "relevance",
          strict: false,
        },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(result.isError).toBeUndefined();
      const body = searchedBody();
      for (const filter of [
        "court",
        "language",
        "decisionType",
        "sourceId",
        "dateFrom",
        "dateTo",
        "cursor",
      ]) {
        expect(body[filter]).toBeUndefined();
      }
      expect(inputNotes(result)).toContain(
        '"00000000-0000-0000-0000-000000000000"',
      );
    });

    test("a documentation example id is a placeholder too", async () => {
      await handleMcpToolCall({
        args: {
          queries: ["hospodářská soutěž"],
          country: "CZE",
          source_id: "123e4567-e89b-12d3-a456-426614174000",
        },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(searchedBody()["sourceId"]).toBeUndefined();
    });

    test.each([
      ["Constitutional Court", "Ústavní soud"],
      ["Ústavní soud České republiky", "Ústavní soud"],
      ["nejvyssi spravni soud", "Nejvyšší správní soud"],
      ["Supreme Administrative Court", "Nejvyšší správní soud"],
    ])("court %p is read as the stored %p", async (court, stored) => {
      const result = await handleMcpToolCall({
        args: { queries: ["spravedlivý proces"], country: "CZE", court },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(searchedBody()["court"]).toBe(stored);
      expect(searchWarnings(result)).toContainEqual(
        expect.objectContaining({ code: "filter_read" }),
      );
    });

    test("documented court abbreviations are accepted without warnings", async () => {
      const result = await handleMcpToolCall({
        args: {
          queries: ["spravedlivý proces"],
          country: "CZE",
          courts: ["NS", "NSS", "ÚS"],
        },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(searchedBody()["courts"]).toEqual([
        "Nejvyšší soud",
        "Nejvyšší správní soud",
        "Ústavní soud",
      ]);
      expect(searchWarnings(result)).toEqual([]);
    });

    test("an ambiguous court value warns once per call", async () => {
      const result = await handleMcpToolCall({
        args: {
          queries: ["smluvní pokuta", "náhrada škody"],
          country: "CZE",
          courts: ["Krajský soud", "Krajský soud"],
        },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(
        searchWarnings(result).filter(({ code }) => code === "filter_dropped"),
      ).toHaveLength(1);
    });

    test("a court list that misses the search's budget runs the filter as sent and says so", async () => {
      const baseContext = createContext();
      // The list read has its own sub-budget, so a list that never arrives
      // costs the search that sub-budget and nothing more.
      const result = await handleMcpToolCall({
        args: { queries: ["náhrada škody"], country: "CZE", court: "NS" },
        context: {
          ...baseContext,
          testDependencies: {
            ...baseContext.testDependencies,
            readCaseLawCourtNames: async () =>
              await Promise.withResolvers<readonly string[]>().promise,
          },
        },
        toolName: "search_case_law",
      });

      expect(searchedBody()["court"]).toBe("NS");
      expect(searchWarnings(result)).toContainEqual(
        expect.objectContaining({ code: "filter_unread" }),
      );
    });

    test("a court stored under two spellings filters by both", async () => {
      const baseContext = createContext();
      const result = await handleMcpToolCall({
        args: { queries: ["náhrada škody"], country: "CZE", court: "NS" },
        context: {
          ...baseContext,
          testDependencies: {
            ...baseContext.testDependencies,
            readCaseLawCourtNames: async () => [
              "Krajský soud v Brně",
              "Nejvyšší soud",
              "Nejvyšší soud České republiky",
              "Ústavní soud",
            ],
          },
        },
        toolName: "search_case_law",
      });

      expect(searchedBody()["court"]).toBeUndefined();
      expect(searchedBody()["courts"]).toEqual([
        "Nejvyšší soud",
        "Nejvyšší soud České republiky",
      ]);
      const warnings = searchWarnings(result);
      expect(warnings).not.toContainEqual(
        expect.objectContaining({ code: "filter_read" }),
      );
      expect(warnings).not.toContainEqual(
        expect.objectContaining({ code: "filter_dropped" }),
      );
    });

    test.each([
      [
        [
          "Krajský soud v Plzni",
          "Krajský soud v Plzni – pobočka v Karlových Varech",
        ],
        { court: "Krajský soud v Plzni – pobočka v Karlových Varech" },
      ],
      [["Krajský soud v Plzni"], {}],
    ] as const)(
      "a branch filter with stored courts %p filters the branch or nothing, never its main court",
      async (stored, sent) => {
        const baseContext = createContext();
        const result = await handleMcpToolCall({
          args: {
            queries: ["náhrada škody"],
            country: "CZE",
            courts: ["KS Plzeň pobočka Karlovy Vary"],
          },
          context: {
            ...baseContext,
            testDependencies: {
              ...baseContext.testDependencies,
              readCaseLawCourtNames: async () => stored,
            },
          },
          toolName: "search_case_law",
        });

        const body = searchedBody();
        expect(body["court"]).toBeUndefined();
        expect(body["courts"]).toEqual(
          "court" in sent ? [sent.court] : undefined,
        );
        if (!("court" in sent)) {
          expect(searchWarnings(result)).toContainEqual(
            expect.objectContaining({
              code: "filter_dropped",
              message: expect.stringContaining("no stored decision"),
            }),
          );
        }
      },
    );

    test("a several-spelling court the court list excludes notes only the spelling sent", async () => {
      const baseContext = createContext();
      const result = await handleMcpToolCall({
        args: {
          queries: ["náhrada škody"],
          country: "CZE",
          court: "Supreme Court",
          courts: ["Ústavní soud"],
        },
        context: {
          ...baseContext,
          testDependencies: {
            ...baseContext.testDependencies,
            readCaseLawCourtNames: async () => [
              "Nejvyšší soud",
              "Nejvyšší soud České republiky",
              "Ústavní soud",
            ],
          },
        },
        toolName: "search_case_law",
      });

      // The filters contradict, so they are sent as written: `court` carries
      // one spelling, and the note names that one rather than both.
      expect(searchedBody()["court"]).toBe("Nejvyšší soud");
      expect(searchedBody()["courts"]).toEqual(["Ústavní soud"]);
      expect(
        searchWarnings(result).filter(({ code }) => code === "filter_read"),
      ).toEqual([
        expect.objectContaining({
          message: 'Read court "Supreme Court" as "Nejvyšší soud".',
        }),
      ]);
    });

    test.each([
      ["Česká republika", "Ústavní soud"],
      ["Krajský soud", "Krajský soud v Brně"],
    ])(
      "court %p names no single court, so it is dropped and the courts are named",
      async (court, named) => {
        const result = await handleMcpToolCall({
          args: { queries: ["smluvní pokuta"], country: "CZE", court },
          context: createContext(),
          toolName: "search_case_law",
        });

        expect(result.isError).toBeUndefined();
        expect(searchedBody()["court"]).toBeUndefined();
        const dropped = searchWarnings(result).find(
          (warning) => warning.code === "filter_dropped",
        );
        expect(dropped?.hint).toContain(named);
      },
    );

    test("a stored court with no hits keeps its filter and names the courts that have them", async () => {
      searchDecisionsHandlerMock.mockResolvedValue({
        paginationOutcome: SEARCH_PAGINATION_COMPLETE,
        pageReach: SEARCH_PAGE_REACH.REACHED,
        facets: {
          courtYear: null,
          court: [
            {
              tierLabel: "supreme",
              courts: [{ count: 3, label: null, value: "Nejvyšší soud" }],
            },
          ],
          year: [],
          decisionType: [],
          source: [],
          language: [],
        },
        hits: [],
        nextCursor: null,
        total: countedSearchTotal(SEARCH_TOTAL_TYPE.EXACT, 0),
        queryUsed: "smluvní pokuta",
        warnings: [
          {
            code: "no_hits_filtered",
            message:
              "Nothing matched under the filters this search narrowed with: court.",
            hint: "Drop or widen that filter and search again; the same words may match outside it.",
          },
        ],
      });

      const result = await handleMcpToolCall({
        args: {
          queries: ["smluvní pokuta"],
          country: "CZE",
          court: "Ústavní soud",
        },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(searchedBody()["court"]).toBe("Ústavní soud");
      const empty = searchWarnings(result).find(
        (warning) => warning.code === "no_hits_filtered",
      );
      expect(empty?.hint).toContain('"Nejvyšší soud"');
    });

    test("a page size past the maximum is clamped, with a note", async () => {
      const result = await handleMcpToolCall({
        args: { queries: ["smluvní pokuta"], country: "CZE", limit: "500" },
        context: createContext(),
        toolName: uncheckedMcpToolName(
          "search_case_law",
          "sends limit as a string, which the schema types as a number",
        ),
      });

      expect(searchedBody()["limit"]).toBe(LIMITS.mcpSearchPageSizeMax);
      expect(inputNotes(result)).toContain(String(LIMITS.mcpSearchPageSizeMax));
    });

    test("a bare year or month bounds the range to its first and last day", async () => {
      await handleMcpToolCall({
        args: {
          queries: ["smluvní pokuta"],
          country: "CZE",
          date_from: "2020",
          date_to: "2021-02",
        },
        context: createContext(),
        toolName: "search_case_law",
      });

      expect(searchedBody()["dateFrom"]).toBe("2020-01-01");
      expect(searchedBody()["dateTo"]).toBe("2021-02-28");
    });

    test("one phrasing sent as a string is a one-phrasing call", async () => {
      await handleMcpToolCall({
        args: { queries: "smluvní pokuta, moderace", country: "CZE" },
        context: createContext(),
        toolName: uncheckedMcpToolName(
          "search_case_law",
          "sends queries as one string, which the schema types as an array",
        ),
      });

      // Free text is never split on its commas.
      expect(searchedBody()["query"]).toBe("smluvní pokuta, moderace");
    });

    test("an invented cursor on a later call asks for a restart instead of restarting", async () => {
      const result = await handleMcpToolCall({
        args: {
          queries: ["smluvní pokuta", "moderace smluvní pokuty"],
          country: "CZE",
          cursor: "W251bNull",
        },
        context: createContext(),
        toolName: "search_case_law",
      });

      const error = validationEnvelope(result);
      expect(error["code"]).toBe("validation_error");
      expect(error["hint"]).toContain(
        "Call search_case_law again without cursor",
      );
      expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
    });
  });

  test.each([
    ["/eli/cz/sb/2012/89"],
    ["eli/cz/sb/2012/89"],
    ["https://e-sbirka.cz/eli/cz/sb/2012/89/"],
    ["/eli/cz/sb/89/2012"],
    ["89/2012 Sb."],
  ])("read_statute reads the ELI %p as the canonical one", async (eli) => {
    resolveStatuteExpressionMock.mockResolvedValue({
      type: "unknown-work",
      basis: missingBasis,
    });

    await handleMcpToolCall({
      args: { eli },
      context: createContext(),
      toolName: "read_statute",
    });

    expect(resolveStatuteExpressionMock.mock.calls.at(0)?.at(0)).toMatchObject({
      eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
    });
  });

  test.each([
    ["/eli/sk/zz/2005/300", "https://www.slov-lex.sk/eli/sk/zz/2005/300"],
    [
      "urn:hu:magyar-kozlony:2013-evi-v-torveny",
      "urn:hu:magyar-kozlony:2013-evi-v-torveny",
    ],
    [
      "URN:HU:MAGYAR-KOZLONY:2013-EVI-V-TORVENY",
      "urn:hu:magyar-kozlony:2013-evi-v-torveny",
    ],
    ["2013. évi V. törvény", "urn:hu:magyar-kozlony:2013-evi-v-torveny"],
    [
      "123/2020. (IV. 30.) Korm. rendelet",
      "urn:hu:magyar-kozlony:123-2020-iv-30-korm-rendelet",
    ],
    ["/us/usc/t42/s1983", "/us/usc/t42/s1983"],
    ["42 U.S.C. § 1983", "/us/usc/t42/s1983"],
    [
      "ecfr.gov/current/title-31/appendix-Appendix A to Chapter V/",
      "https://www.ecfr.gov/current/title-31/appendix-Appendix%20A%20to%20Chapter%20V",
    ],
    [
      "ecfr.gov/current/title-41/section-101-26.506/",
      "https://www.ecfr.gov/current/title-41/section-101-26.506",
    ],
  ])(
    "read_statute reads the work identifier %p in its publisher's form",
    async (eli, canonical) => {
      resolveStatuteExpressionMock.mockResolvedValue({
        type: "unknown-work",
        basis: missingBasis,
      });

      await handleMcpToolCall({
        args: { eli },
        context: createContext(),
        toolName: "read_statute",
      });

      expect(
        resolveStatuteExpressionMock.mock.calls.at(0)?.at(0),
      ).toMatchObject({
        eli: canonical,
      });
    },
  );

  test.each([
    ["CZE", "https://www.e-sbirka.cz/eli/cz/sb/9999/1"],
    ["HUN", "urn:hu:magyar-kozlony:2013-evi-v-torveny"],
    ["USA", "/us/usc/t42/s1983"],
    ["USA", "https://www.ecfr.gov/current/title-12/section-1026.18"],
    [
      "USA",
      "https://www.ecfr.gov/current/title-48/appendix-List%20of%20IAAR%20Forms",
    ],
  ])(
    "statute tools answer an unresolved %s identifier %p with the country's admission",
    async (country, eli) => {
      const basis = { ...missingBasis, scope: eli };
      resolveStatuteExpressionMock.mockResolvedValue({
        type: "unknown-work",
        basis,
      });
      resolveStatuteWorkVersionMock.mockResolvedValue({
        type: "unknown-work",
        basis,
      });
      readLegislationProvisionVersionsMock.mockResolvedValue([]);
      const closed = publicCountryUnavailable(country, {
        domain: "legislation",
        surface: "search",
      });
      const requested = {
        read: "request",
        scope: eli,
        asOf: null,
        completeness: "unchecked",
      } as const;

      const unresolved = [
        await handleMcpToolCall({
          args: { eli },
          context: createContext(),
          toolName: "read_statute",
        }),
        await handleMcpToolCall({
          args: { anchor: PROVISION_ANCHOR, eli },
          context: createContext(),
          toolName: "read_provision_history",
        }),
      ];
      for (const result of unresolved) {
        expectErrorEnvelope(
          result,
          closed === null
            ? {
                code: "not_found",
                message: "Legislation document not found",
                legalAnswer: { reason: "unknown_document", basis },
                hint: "Find the ELI with search_legislation and pass it as eli.",
              }
            : {
                code: "not_found",
                message: closed.message,
                legalAnswer: { reason: closed.code, basis: requested },
                hint: closed.hint,
              },
        );
      }

      expect(
        parseToolPayload(
          await handleMcpToolCall({
            args: { items: [{ anchor: PROVISION_ANCHOR, eli }] },
            context: createContext(),
            toolName: "read_statute_provisions",
          }),
        ),
      ).toMatchObject({
        items: [
          {
            basis: closed === null ? basis : requested,
            ...(closed === null ? {} : { reason: closed.code }),
            message:
              closed === null
                ? "No stored work matched this ELI. Find the ELI with search_legislation and pass it as eli."
                : `${closed.message} ${closed.hint}`,
            status: "not_found",
          },
        ],
      });
    },
  );

  describe("case_law_coverage", () => {
    const readCoverage = mock(async () => CASE_LAW_COVERAGE_FIXTURE);
    const call = async (
      args: McpToolCallInput<"case_law_coverage">,
      readCaseLawCoverageHandler: NonNullable<
        AuthorizedMcpRequestContext["testDependencies"]
      >["readCaseLawCoverageHandler"] = readCoverage,
    ) =>
      await handleMcpToolCall({
        args,
        context: createContext({
          testDependencies: { readCaseLawCoverageHandler },
        }),
        toolName: "case_law_coverage",
      });

    const expectChatCoverage = (payload: unknown) => {
      expect(
        projectForChat({
          schema: CASE_LAW_COVERAGE_PROJECTION,
          payload,
          refRegistry: createChatRefRegistry(),
          dehydration: {
            args: { country: "CZ" },
            resolvedMatterParams: {},
            resolvedEntityParams: {},
            dehydratedEntityRefs: new Map(),
            inputTargets: [],
          },
          source: "run-registry-tool",
          toolName: "case_law_coverage",
        }),
      ).toEqual(Result.ok(payload));
    };

    test("reports every jurisdiction with only public coverage facts and the data timestamp", async () => {
      expect(v.is(coverageResponseSchema, CASE_LAW_COVERAGE_FIXTURE)).toBe(
        true,
      );
      const result = await call({});
      expectChatCoverage(result.structuredContent);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual(CASE_LAW_COVERAGE_EXPECTED);
      expect(result.structuredContent).toHaveProperty(
        "asOf",
        CASE_LAW_COVERAGE_FIXTURE.generatedAt,
      );
      const uuid =
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
      expect(JSON.stringify(CASE_LAW_COVERAGE_FIXTURE)).toMatch(uuid);
      const walk = (value: unknown): void => {
        if (typeof value === "string") {
          expect(value).not.toMatch(uuid);
          return;
        }
        if (value === null || typeof value !== "object") {
          return;
        }
        for (const [key, entry] of Object.entries(value)) {
          expect(key).not.toMatch(uuid);
          walk(entry);
        }
      };
      walk(result.structuredContent);
    });

    test("a current sync reports an out-of-date stored count without a publisher total", async () => {
      const [country] = CASE_LAW_COVERAGE_FIXTURE.countries;
      const [source] = country.sources;
      const lastSyncAt = CASE_LAW_COVERAGE_FIXTURE.generatedAt;
      const result = await call({ country: "CZ" }, async () => ({
        ...CASE_LAW_COVERAGE_FIXTURE,
        totals: {
          ...CASE_LAW_COVERAGE_FIXTURE.totals,
          stored: { decisions: 150, asOf: "2026-09-20T12:00:00.000Z" },
        },
        countries: [
          {
            ...country,
            stored: { decisions: 150, asOf: "2026-09-20T12:00:00.000Z" },
            health: "current",
            latestSourceSyncAt: lastSyncAt,
            sources: [
              {
                ...source,
                edition: { type: "live" },
                lastSyncAt,
                storedAsOf: "2026-09-20T12:00:00.000Z",
                health: { state: "current", lastSyncAt, storedCount: "stale" },
              },
            ],
          },
        ],
      }));
      expectChatCoverage(result.structuredContent);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        totals: {
          stored: { decisions: 150, asOf: "2026-09-20T12:00:00.000Z" },
        },
        countries: [
          {
            decisions: 100,
            stored: { decisions: 150, asOf: "2026-09-20T12:00:00.000Z" },
            sources: [
              {
                storedAsOf: "2026-09-20T12:00:00.000Z",
                health: { state: "current", storedCount: "stale" },
                healthSentence:
                  "Checked recently. The stored count from 2026-09-20 is out of date.",
                completeness: { state: "not-measured-yet" },
              },
            ],
          },
        ],
      });
    });

    test("states each typed state with its English sentence beside it", async () => {
      const [czechia] = CASE_LAW_COVERAGE_FIXTURE.countries;
      const [source] = czechia.sources;
      const result = await call({ country: "CZ" }, async () => ({
        ...CASE_LAW_COVERAGE_FIXTURE,
        ingestionRun: {
          state: "not-running",
          lastEventAt: "2026-09-28T06:00:00.000Z",
        },
        countries: [
          {
            ...czechia,
            sources: [
              {
                ...source,
                storedAsOf: "2026-09-20T12:00:00.000Z",
                health: {
                  storedCount: "stale",
                  state: "failing",
                  since: "2026-09-29T06:00:00.000Z",
                  failedAttempts: 3,
                  lastSyncAt: "2026-09-28T06:00:00.000Z",
                },
                completeness: {
                  state: "unverified",
                  reasons: [
                    {
                      type: "held-count-stale",
                      asOf: "2026-09-20T12:00:00.000Z",
                    },
                    { type: "operator-stated" },
                    {
                      type: "published-count-unreadable",
                      since: "2026-09-29T06:00:00.000Z",
                    },
                  ],
                  stored: 150,
                  storedAsOf: "2026-09-20T12:00:00.000Z",
                  reported: 200,
                  reportedAsOf: "2026-09-01T00:00:00.000Z",
                  reportedBy: "operator",
                  publisherStatement: null,
                },
              },
            ],
          },
        ],
      }));
      expectChatCoverage(result.structuredContent);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        ingestionRun: {
          state: "not-running",
          lastEventAt: "2026-09-28T06:00:00.000Z",
        },
        ingestionRunSentence:
          "Scheduled updates have not run since 2026-09-28.",
        countries: [
          {
            sources: [
              {
                health: { state: "failing", failedAttempts: 3 },
                healthSentence: "Updates failing since 2026-09-29",
                completeness: {
                  state: "unverified",
                  reasons: [
                    {
                      type: "held-count-stale",
                      asOf: "2026-09-20T12:00:00.000Z",
                    },
                    { type: "operator-stated" },
                    { type: "published-count-unreadable" },
                  ],
                },
                completenessSentences: [
                  "Not verified",
                  "The stored count from 2026-09-20 is out of date.",
                  "Total recorded by hand",
                  "The publisher's total has not been readable since 2026-09-29",
                ],
              },
            ],
          },
        ],
      });
    });

    test("MCP and chat preserve on-request dates and failures without claiming freshness", async () => {
      const [country] = CASE_LAW_COVERAGE_FIXTURE.countries;
      const [source] = country.sources;
      const lastSyncAt = "2026-09-01T06:00:00.000Z";
      const failure = { since: "2026-09-02T06:00:00.000Z", failedAttempts: 3 };
      const result = await call({ country: "CZ" }, async () => ({
        ...CASE_LAW_COVERAGE_FIXTURE,
        countries: [
          {
            ...country,
            health: "unknown",
            sources: [
              {
                ...source,
                edition: { type: "live" },
                lastSyncAt,
                health: { state: "on-request", lastSyncAt, failure },
              },
              {
                ...source,
                adapterKey: "synthetic-source-never-requested",
                edition: { type: "live" },
                lastSyncAt: null,
                health: {
                  state: "on-request",
                  lastSyncAt: null,
                  failure: null,
                },
              },
            ],
          },
        ],
      }));
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        countries: [
          {
            sources: [
              {
                lastSyncAt,
                health: { state: "on-request", lastSyncAt, failure },
                healthSentence:
                  "Checked on request. Last sync 2026-09-01. Updates failing since 2026-09-02",
              },
              {
                lastSyncAt: null,
                health: {
                  state: "on-request",
                  lastSyncAt: null,
                  failure: null,
                },
                healthSentence: "Checked on request",
              },
            ],
          },
        ],
      });
      expectChatCoverage(result.structuredContent);
    });

    test("states a source nothing asks, with its last attempt or none", async () => {
      const [czechia] = CASE_LAW_COVERAGE_FIXTURE.countries;
      const [source] = czechia.sources;
      const result = await call({ country: "CZ" }, async () => ({
        ...CASE_LAW_COVERAGE_FIXTURE,
        countries: [
          {
            ...czechia,
            sources: [
              {
                ...source,
                health: {
                  state: "not-run",
                  lastAttemptAt: "2026-09-01T06:00:00.000Z",
                  lastSyncAt: "2026-08-31T06:00:00.000Z",
                },
              },
              {
                ...source,
                adapterKey: "synthetic-source-never-asked",
                health: {
                  state: "not-run",
                  lastAttemptAt: null,
                  lastSyncAt: null,
                },
              },
            ],
          },
        ],
      }));
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        countries: [
          {
            sources: [
              {
                health: {
                  state: "not-run",
                  lastAttemptAt: "2026-09-01T06:00:00.000Z",
                },
                healthSentence: "Not run since 2026-09-01",
              },
              {
                health: { state: "not-run", lastAttemptAt: null },
                healthSentence: "Not run yet",
              },
            ],
          },
        ],
      });
    });

    test("states how the publisher's total was obtained, typed and in English", async () => {
      const [czechia] = CASE_LAW_COVERAGE_FIXTURE.countries;
      const [source] = czechia.sources;
      const measured = {
        stored: 1000,
        storedAsOf: "2026-09-30T12:00:00.000Z",
        reported: 1000,
        reportedAsOf: "2026-09-29T06:00:00.000Z",
        reportedBy: "publisher",
      } as const;
      const result = await call({ country: "CZ" }, async () => ({
        ...CASE_LAW_COVERAGE_FIXTURE,
        countries: [
          {
            ...czechia,
            sources: [
              {
                ...source,
                completeness: {
                  state: "complete",
                  ...measured,
                  publisherStatement: {
                    type: "derived",
                    arithmetic: "difference",
                  },
                },
              },
              {
                ...source,
                adapterKey: "synthetic-source-searched",
                completeness: {
                  state: "unverified",
                  reasons: [
                    { type: "window-suspect" },
                    { type: "published-count-read-not-recorded" },
                    { type: "updates-not-current" },
                  ],
                  ...measured,
                  publisherStatement: { type: "search-results" },
                },
              },
              {
                ...source,
                adapterKey: "synthetic-source-stated",
                completeness: {
                  state: "complete",
                  ...measured,
                  publisherStatement: { type: "stated-total" },
                },
              },
            ],
          },
        ],
      }));
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        countries: [
          {
            sources: [
              {
                completeness: {
                  publisherStatement: {
                    type: "derived",
                    arithmetic: "difference",
                  },
                },
                completenessSentences: [
                  "Our count from 2026-09-30 matches the publisher's total from 2026-09-29",
                  "The total is our difference of counts the publisher states",
                ],
              },
              {
                completeness: {
                  publisherStatement: { type: "search-results" },
                },
                completenessSentences: [
                  "Not verified",
                  "The total is a round figure and may be capped",
                  "No successful read of the publisher's total has been recorded",
                  "We can’t confirm that the source is up to date",
                  "The total is the hit count of the publisher's search",
                ],
              },
              {
                completeness: {
                  publisherStatement: { type: "stated-total" },
                },
                completenessSentences: [
                  "Our count from 2026-09-30 matches the publisher's total from 2026-09-29",
                ],
              },
            ],
          },
        ],
      });
    });

    test("states a failed publisher read for a source with nothing to compare yet", async () => {
      const [czechia] = CASE_LAW_COVERAGE_FIXTURE.countries;
      const [source] = czechia.sources;
      const unreadable = [
        {
          type: "published-count-unreadable",
          since: "2026-09-29T06:00:00.000Z",
        },
      ] as const;
      const result = await call({ country: "CZ" }, async () => ({
        ...CASE_LAW_COVERAGE_FIXTURE,
        countries: [
          {
            ...czechia,
            sources: [
              {
                ...source,
                completeness: {
                  state: "not-measured-yet",
                  reasons: unreadable,
                },
              },
              {
                ...source,
                adapterKey: "synthetic-source-counted",
                completeness: { state: "not-counted-yet", reasons: unreadable },
              },
            ],
          },
        ],
      }));
      expect(result.isError).not.toBe(true);
      const sentence =
        "The publisher's total has not been readable since 2026-09-29";
      expect(result.structuredContent).toMatchObject({
        countries: [
          {
            sources: [
              {
                completeness: {
                  state: "not-measured-yet",
                  reasons: [{ type: "published-count-unreadable" }],
                },
                completenessSentences: ["Not measured yet", sentence],
              },
              {
                completeness: {
                  state: "not-counted-yet",
                  reasons: [{ type: "published-count-unreadable" }],
                },
                completenessSentences: ["Not counted yet", sentence],
              },
            ],
          },
        ],
      });
    });

    test("reads a localized country through the shared convention and filters to it", async () => {
      const result = await call({ country: "Česká republika" });
      expect(result.structuredContent).toMatchObject({
        asOf: CASE_LAW_COVERAGE_EXPECTED.asOf,
        countries: [CASE_LAW_COVERAGE_EXPECTED.countries.at(0)],
      });
    });

    test("reports held counts for a jurisdiction in preparation without invented dates or courts", async () => {
      const result = await call({ country: "SK" });
      expect(result.structuredContent).toMatchObject({
        countries: [CASE_LAW_COVERAGE_EXPECTED.countries.at(1)],
      });
    });

    test("preserves unknown ranges and court breakdowns for an empty searchable jurisdiction", async () => {
      const result = await call({ country: "EU" });
      expect(result.structuredContent).toMatchObject({
        countries: [CASE_LAW_COVERAGE_EXPECTED.countries.at(2)],
      });
    });

    test("returns a typed admission miss for a recognized country without coverage", async () => {
      expectErrorEnvelope(await call({ country: "Germany" }), {
        code: "not_found",
        message: "Case-law country not found",
        hint: "Pass one of the coverage country codes: CZE, SVK, EU, or omit country for all jurisdictions.",
      });
    });

    // The input advertises every public country, including those not yet
    // open; each one the corpus records nothing for must still be answerable.
    test("answers an advertised country without coverage with its admission state", async () => {
      const covered = new Set<string>(
        CASE_LAW_COVERAGE_FIXTURE.countries.map(({ country }) => country),
      );
      const uncovered = CASE_LAW_JURISDICTIONS.filter(
        (country) =>
          !covered.has(country) &&
          PUBLIC_COUNTRY_CAPABILITIES[country].caseLaw !== "admitted",
      );
      expect(uncovered).toContain("AUT");
      expect(uncovered).toContain("COE");
      for (const country of uncovered) {
        const result = await call({ country });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          code: "public_country_unavailable",
          status: "unavailable",
          domain: "caseLaw",
          country,
          reason: PUBLIC_COUNTRY_CAPABILITIES[country].caseLaw,
          hint: "Pass one of the coverage country codes: CZE, SVK, EU, or omit country for all jurisdictions.",
        });
      }
    });

    test("asks for clarification when no country matches the spelling", async () => {
      const result = await call({ country: "XAA" });
      expect(validationEnvelope(result)["code"]).toBe("validation_error");
      expect(validationEnvelope(result)["issues"]).toEqual([
        {
          path: "country",
          reason: "unrecognized",
          message: `"XAA" is not a country code or EU, one of ${CASE_LAW_JURISDICTIONS.join(", ")}.`,
        },
      ]);
    });

    test("surfaces unavailable coverage as a retryable typed failure", async () => {
      expectErrorEnvelope(
        await call({}, async () => ({ message: "Coverage is unavailable" })),
        {
          code: "upstream_unavailable",
          message: "Coverage is unavailable",
          hint: "Retry case_law_coverage later.",
          retryable: true,
        },
      );
    });

    test("keeps MCP and chat output byte-for-byte identical when sources carry full court lists", async () => {
      const manyCourts = Array.from({ length: 500 }, (_, index) => ({
        court: `Court ${String(index + 1).padStart(4, "0")}`,
        decisions: 1,
      }));
      const expandedFixture = {
        ...CASE_LAW_COVERAGE_FIXTURE,
        countries: CASE_LAW_COVERAGE_FIXTURE.countries.map((country) => ({
          ...country,
          sources: country.sources.map((source) => ({
            ...source,
            publishedDecisions: 507,
            courts: manyCourts,
            courtNotStatedDecisions: 2,
            courtsOmitted: { courts: 5, decisions: 5 },
          })),
        })),
      };
      for (const args of [{}, { country: "CZ" }] as const) {
        const baseline = await call(args);
        const expanded = await call(args, async () => expandedFixture);
        expect(JSON.stringify(expanded)).toBe(JSON.stringify(baseline));
        expectChatCoverage(expanded.structuredContent);
      }
    });
  });

  // Recognising a country and admitting it are two answers. A country the
  // reader resolves but the corpus does not hold is an admission miss, which
  // the model fixes by choosing another jurisdiction.
  test("search_case_law rejects a country outside the public list", async () => {
    const result = await handleMcpToolCall({
      args: { country: "Germany", queries: ["synthetic"] },
      context: createContext(),
      toolName: "search_case_law",
    });

    expectErrorEnvelope(result, {
      code: "not_found",
      message: "Case-law country not found",
      hint: `Pass one of the admitted country codes: ${PUBLIC_CASE_LAW_COUNTRIES.join(", ")}.`,
    });
    expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
  });

  // A token that names no country is a spelling the reader could not read, so
  // it is answered at the boundary with the forms that are accepted rather
  // than as a corpus that is missing.
  test("search_case_law asks about a country nothing spells", async () => {
    const result = await handleMcpToolCall({
      args: { country: "XAA", queries: ["synthetic"] },
      context: createContext(),
      toolName: "search_case_law",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "country",
        reason: "unrecognized",
        message: `"XAA" is not a country code or EU, one of ${PUBLIC_CASE_LAW_COUNTRIES.join(", ")}.`,
      },
    ]);
    expect(searchDecisionsHandlerMock).not.toHaveBeenCalled();
  });

  // --- read_case_law_decision ---------------------------------------------

  type ReadDecisionEntry = {
    decision?: {
      caseNumber: string;
      charCount?: number;
      citations?: unknown;
      citationBasis?: unknown;
      matches?: {
        hitCount: number;
        numbering: "court" | "none";
        paragraphs: {
          hit?: true;
          otherEdition?: string;
          url?: string;
          position: number;
          headingPath: string[];
          label: string | null;
          text: string;
        }[];
        truncated?: true;
        nextMatchesCursor?: string;
        section?: unknown;
        warnings?: { code: string; message: string; hint: string }[];
      };
      requestedDecisionId?: string;
      outline?: { page: number; title: string; url?: string }[];
      page?: number;
      pageCount?: number;
      text?: string;
      textUnavailableReason?: string;
      textVersion?: string;
      textWithheldReason?: string;
      versionChanged?: true;
    } & Record<string, unknown>;
    decisionId: string;
    message?: string;
    status: string;
  };

  type ReadDecisionArgs = McpToolCallInput<"read_case_law_decision">;

  const readDecisions = async (
    args: ReadDecisionArgs,
    context: AuthorizedMcpRequestContext = createContext(),
  ) =>
    asTestRaw<{ items: ReadDecisionEntry[] }>(
      parseToolPayload(
        await handleMcpToolCall({
          args,
          context,
          toolName: "read_case_law_decision",
        }),
      ),
    );

  const readOne = async (args: Omit<ReadDecisionArgs, "decision_ids">) =>
    (await readDecisions({ decision_ids: [DECISION_ID], ...args })).items.at(
      0,
    ) ?? panic("Missing decision entry");

  // A string `include` the tool tolerates and the deprecated `resume_after`
  // are sent as they are, outside the advertised input.
  const readOneAsSent = async (args: Record<string, unknown>) =>
    asTestRaw<{ items: ReadDecisionEntry[] }>(
      parseToolPayload(
        await handleMcpToolCall({
          args: { decision_ids: [DECISION_ID], ...args },
          context: createContext(),
          toolName: uncheckedMcpToolName(
            "read_case_law_decision",
            "sends a string include the tool tolerates, and resume_after, the deprecated name of matches_cursor",
          ),
        }),
      ),
    ).items.at(0) ?? panic("Missing decision entry");

  const refusal = async (args: Record<string, unknown>) =>
    validationEnvelope(
      await handleMcpToolCall({
        args,
        context: createContext(),
        toolName: uncheckedMcpToolName(
          "read_case_law_decision",
          "each refusal case sends a key or value the schema refuses",
        ),
      }),
    );

  const serveFulltext = (fulltext: string) => {
    readDecisionHandlerMock.mockResolvedValue({
      ...createReadDecisionResult(),
      documentAst: null,
      fulltext,
    });
  };

  const DECISION_APP_URL = `${APP_BASE_URL}/law/cze/cases/nejvyssi-soud/stable-official-slug`;

  test("read_case_law_decision preserves bounded ranking beside exact counts", async () => {
    readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());
    const digest = createCitationDigest();
    readGatedDecisionCitationDigestMock.mockResolvedValue({
      ...digest,
      summary: { ...digest.summary, precision: { status: "exact" } },
      topCiting: {
        precision: "bounded",
        candidateWindow: CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
        items: digest.topCiting.items,
      },
    });
    const payload = await readDecisions({ decision_ids: [DECISION_ID] });
    expect(payload.items.at(0)?.decision?.citations).toMatchObject({
      citedBy: {
        count: 1,
        top: {
          precision: "bounded",
          candidateWindow: CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
        },
      },
    });
  });

  test("v0.9.136 accepts recorded citations and the decision without its additive basis", async () => {
    const empty = { distinguishes: 0, limits: 0, not_stated: 0, unread: 0 };
    for (const count of [0, 1]) {
      readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());
      const digest = createCitationDigest();
      readGatedDecisionCitationDigestMock.mockResolvedValue({
        ...digest,
        summary: {
          ...digest.summary,
          incoming: { ...noCitations(), positive: count },
          outgoing: noCitations(),
        },
        topCiting: { precision: "exact", items: [] },
        cites: [],
        doctrineSummary: {
          status: "available",
          counts: {
            incoming: { ...empty, distinguishes: count },
            outgoing: empty,
          },
          capped: { incoming: false, outgoing: false },
          candidateWindow: CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT,
        },
      });
      const { decision } = await readOne({});
      const { citationBasis, ...released } =
        decision ?? panic("Missing decision");
      const citations = v.parse(
        RELEASED_DECISION_PROJECTION.entries.citations,
        released.citations,
      );
      expect(citations).toMatchObject({
        citedBy: {
          count,
          doctrineCounts: {
            status: "available",
            counts: { ...empty, distinguishes: count },
          },
        },
        cites: {
          count: 0,
          doctrineCounts: { status: "available", counts: empty },
        },
      });
      deepStrictEqual(
        v.parse(RELEASED_DECISION_PROJECTION, released),
        released,
      );
      expect(citationBasis).toEqual({
        citedBy: {
          tracking: "partly_tracked",
          doctrine: count === 0 ? "not_read" : "read",
        },
        cites: { tracking: "partly_tracked", doctrine: "not_read" },
      });
    }
  });

  test("read_case_law_decision answers one compact decision", async () => {
    readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());

    const payload = await readDecisions({ decision_ids: [DECISION_ID] });

    // The raw citation pages are not read: the summary has its own read.
    expect(readGatedDecisionMock).toHaveBeenCalledWith({
      provisionDemand: "mcp-metadata",
      locator: { kind: "id", id: DECISION_ID },
      caseLawDb: caseLawPublicReadDb,
      caller: "attributed",
      citationsCursor: null,
      surface: "identity",
    });
    expect(readGatedDecisionCitationDigestMock).toHaveBeenCalledWith({
      caseLawDb: caseLawPublicReadDb,
      decisionId: DECISION_ID,
      surface: "search",
    });
    const text = "29 Cdo 123/2024\n\nThe court dismissed the appeal.";
    expect(payload).toEqual({
      items: [
        {
          decisionId: DECISION_ID,
          status: "found",
          decision: {
            extractionWarnings: [],
            decisionId: DECISION_ID,
            caseNumber: "29 Cdo 123/2024",
            // The shared link contract: the reader's page, and beside it the
            // one publisher page.
            url: DECISION_APP_URL,
            source_url: "https://example.test/decision",
            court: "Nejvyšší soud",
            courtAbbreviation: "NS",
            country: "CZE",
            language: "cs",
            decisionDate: "2024-02-01",
            decisionType: "judgment",
            // `ecli` is null and so absent, every text field is unpublished
            // and so absent, and the publisher's name is the court's, so
            // `source` would restate it.
            metadata: { panel: "29 Cdo" },
            appealReviews: noDecisionReviewFound(),
            citationBasis: {
              citedBy: {
                tracking: "partly_tracked",
                doctrine: "unavailable",
              },
              cites: {
                tracking: "partly_tracked",
                doctrine: "unavailable",
              },
            },
            citations: {
              citedBy: {
                doctrineCounts: { status: "unavailable" },
                count: 1,
                polarity: { positive: 1 },
                top: {
                  precision: "exact",
                  items: [
                    {
                      caseNumber: "31 Cdo 2/2025",
                      court: "Nejvyšší soud",
                      date: "2025-01-15",
                      decisionId: CITING_DECISION_ID,
                      url: `${APP_BASE_URL}/law/cze/cases/nejvyssi-soud/ns-31-cdo-2-2025`,
                    },
                  ],
                },
              },
              cites: {
                doctrineCounts: { status: "unavailable" },
                count: 1,
                decisions: [
                  { citation: "29 Odo 1/2001", textWithheldReason: null },
                ],
              },
            },
            text,
            textSource: "ast",
            page: 1,
            pageCount: 1,
            charCount: text.length,
            textVersion: decisionTextVersion(text),
            outline: [
              {
                title: "29 Cdo 123/2024",
                page: 1,
                url: `${DECISION_APP_URL}#a-1`,
              },
            ],
          },
        },
      ],
    });
  });

  describe("the CLI prints what read_case_law_decision returns", () => {
    // `stella case-law read` calls this same tool, so the two surfaces share
    // one read. What can still differ is the CLI's rendering of the payload:
    // these run the tool's real output through the CLI's own parse and render
    // steps under the annotation the CLI is generated from.
    const annotation = DEFAULT_MCP_CLI_ANNOTATIONS.read_case_law_decision;

    const renderThroughCli = (
      result: Awaited<ReturnType<typeof handleMcpToolCall>>,
      textPath: string | undefined,
    ) => {
      const content = result.content.at(0);
      if (content?.type !== "text") {
        return panic("Expected a text MCP response");
      }
      const out: string[] = [];
      const err: string[] = [];
      const plan = buildCliRenderPlan({
        payload: parseCliPayload({ content: [content] }),
        itemsKey: "itemsKey" in annotation ? annotation.itemsKey : undefined,
        textPath,
        singleReadActive: false,
        columns: undefined,
      });
      renderCliResult({
        plan,
        format: "json",
        writers: {
          stdout: (text) => {
            out.push(text);
          },
          stderr: (text) => {
            err.push(text);
          },
        },
        allActive: false,
      });
      return {
        printed: JSON.parse(out.join("")) as unknown,
        stderr: err.join(""),
        exitCode: cliRenderPlanExitCode(plan) ?? 0,
      };
    };

    const callRead = async () =>
      await handleMcpToolCall({
        args: { decision_ids: [DECISION_ID] },
        context: createContext(),
        toolName: "read_case_law_decision",
      });

    test("a call whose input was read and then refused keeps one envelope and logs the refusal", async () => {
      const records: LogRecord[] = [];
      setLogSinkForTesting((record) => {
        records.push(record);
      });
      const result = await handleMcpToolCall({
        // The spelling is read as court_reasoning (a note), then the handler
        // refuses a section without a query.
        args: { decision_ids: [DECISION_ID], section: "court reasoning" },
        context: createContext(),
        toolName: uncheckedMcpToolName(
          "read_case_law_decision",
          "sends a section spelled with a space and no query",
        ),
      });
      resetLogSinkForTesting();
      expect(result.isError).toBe(true);
      expect(result.content).toHaveLength(1);
      expect(
        records.find(({ message }) => message === "mcp.tool_call.completed")
          ?.attributes,
      ).toMatchObject({
        "error.code": "validation_error",
        refused_fields: "section",
        refused_reasons: "section/conflict",
      });
    });

    test("extraction warnings survive full and passage reads through the CLI", async () => {
      const extractionWarnings = [
        { rule: "rtf-control", count: 4, firstOffsets: [0, 12, 24] },
      ];
      readDecisionHandlerMock.mockResolvedValue({
        ...createReadDecisionResult(),
        extractionWarnings,
      });
      for (const mode of [{ full: true }, { query: "court" }]) {
        const result = await handleMcpToolCall({
          args: { decision_ids: [DECISION_ID], ...mode },
          context: createContext(),
          toolName: "read_case_law_decision",
        });
        expect(parseToolPayload(result)).toMatchObject({
          items: [{ decision: { extractionWarnings } }],
        });
        expect(renderThroughCli(result, undefined).printed).toMatchObject({
          items: [{ decision: { extractionWarnings } }],
        });
      }
    });

    test.each([null, createCitationDigest()])(
      "unlaunched countries report unavailable citations on MCP and CLI (%#)",
      async (digest) => {
        const base = createReadDecisionResult();
        readGatedDecisionMock.mockResolvedValue({
          ...base,
          id: toSafeId<"caseLawDecision">(DECISION_ID),
          country: "AUT",
          decisionDate: "2024-02-01",
          documentAst: null,
          fulltext: "Synthetic Austrian decision.",
          identifiers: [
            {
              type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
              value: base.caseNumber,
            },
          ],
          documentPending: false,
          hasDocument: true,
          documentReadFailed: false,
          documentUnavailable: false,
          courtId: null,
          courtTier: "other",
          languageGroupKey: null,
          projectionDigest: null,
          documentAstSource: null,
          sections: null,
          headnote: base.textFields.headnote,
          createdAt: new Date("2024-02-01T00:00:00.000Z"),
          updatedAt: new Date("2024-02-01T00:00:00.000Z"),
          source: { ...base.source, id: toSafeId<"caseLawSource">("src_1") },
          sourceLanguages: null,
          judges: [],
          languageAlternates: [],
          citationsFrom: [],
          citationsTo: [],
          citationCount: 0,
        } satisfies ReadCaseLawDecisionSuccess);
        readGatedDecisionCitationDigestMock.mockResolvedValue(digest);
        const result = await handleMcpToolCall({
          args: { decision_ids: [DECISION_ID], include: ["citations"] },
          context: createContext(),
          toolName: "read_case_law_decision",
        });
        const mcp = parseToolPayload(result);
        expect(mcp).toMatchObject({
          items: [
            {
              status: "found",
              decision: {
                citations: {
                  status: "unavailable",
                  reason: "country_not_search_admitted",
                  country: "AUT",
                },
              },
            },
          ],
        });
        const cli = renderThroughCli(result, undefined);
        expect(cli.printed).toEqual(mcp);
        expect(cli.exitCode).toBe(0);
        expect(readGatedDecisionCitationDigestMock).not.toHaveBeenCalled();
      },
    );

    test("query passage identity and enclosing headings survive the MCP to CLI contract", async () => {
      const base = createReadDecisionResult();
      const blocks = [
        {
          type: "heading",
          anchorId: "h-1",
          id: "h-1",
          inlines: [],
          plainText: "II. Posouzení věci",
          level: 1,
        },
        {
          type: "paragraph",
          anchorId: "p-1",
          id: "p-1",
          inlines: [],
          plainText: "Majority",
          number: 23,
        },
        {
          type: "heading",
          anchorId: "h-2",
          id: "h-2",
          inlines: [],
          plainText: "Odlišné stanovisko soudce X",
          level: 2,
        },
        {
          type: "paragraph",
          anchorId: "p-2",
          id: "p-2",
          inlines: [],
          plainText: "[42] dissent match",
          number: 99,
          role: "dissent",
        },
        {
          type: "paragraph",
          anchorId: "p-3",
          id: "p-3",
          inlines: [],
          plainText: "43. Context",
        },
      ] satisfies Block[];
      const fulltext = blocks.map(({ plainText }) => plainText).join("\n");
      const astText = blocks.map(({ plainText }) => plainText).join("\n\n");
      expect(fulltext).not.toBe(astText);
      readDecisionHandlerMock.mockResolvedValue({
        ...base,
        fulltext,
        documentAst: { ...base.documentAst, blocks },
      });
      const result = await handleMcpToolCall({
        args: {
          decision_ids: [DECISION_ID],
          query: "match",
          include: ["outline"],
        },
        context: createContext(),
        toolName: "read_case_law_decision",
      });
      const mcp = parseToolPayload(result);
      expect(mcp).toMatchObject({
        items: [
          {
            decision: {
              textSource: "ast",
              matches: {
                hitCount: 1,
                numbering: "court",
                paragraphs: [
                  {
                    position: 3,
                    label: null,
                    headingPath: ["II. Posouzení věci"],
                    text: "Odlišné stanovisko soudce X",
                    url: `${DECISION_APP_URL}#h-2`,
                  },
                  {
                    position: 4,
                    label: "99",
                    headingPath: [
                      "II. Posouzení věci",
                      "Odlišné stanovisko soudce X",
                    ],
                    text: "[42] dissent match",
                    hit: true,
                    url: `${DECISION_APP_URL}#par=99`,
                  },
                  {
                    position: 5,
                    label: "43",
                    headingPath: [
                      "II. Posouzení věci",
                      "Odlišné stanovisko soudce X",
                    ],
                    text: "43. Context",
                    url: `${DECISION_APP_URL}#p-3`,
                  },
                ],
              },
              // The decision numbers its paragraphs as structure, so the
              // outline's numbered entries are those paragraphs; a line that
              // only prints a figure (`43. Context`) is not one.
              outline: [
                {
                  title: "II. Posouzení věci",
                  page: 1,
                  url: `${DECISION_APP_URL}#h-1`,
                },
                {
                  title: "Majority",
                  page: 1,
                  url: `${DECISION_APP_URL}#par=23`,
                },
                {
                  title: "Odlišné stanovisko soudce X",
                  page: 1,
                  url: `${DECISION_APP_URL}#h-2`,
                },
                {
                  title: "[42] dissent match",
                  page: 1,
                  url: `${DECISION_APP_URL}#par=99`,
                },
              ],
            },
          },
        ],
      });
      const cli = renderThroughCli(result, undefined);
      expect(cli.printed).toEqual(mcp);
      expect(cli.exitCode).toBe(0);
      const decision = asTestRaw<{ items: ReadDecisionEntry[] }>(mcp).items.at(
        0,
      )?.decision;
      expect(decision).not.toHaveProperty("text");
      expect(
        decision?.matches?.paragraphs.every(
          (passage) => !("paragraph" in passage),
        ),
      ).toBe(true);
      const whole = await readOne({ full: true });
      // The AST's text, each court-numbered paragraph behind its number.
      expect(whole.decision).toMatchObject({
        text: [
          "II. Posouzení věci",
          "¶ 23 Majority",
          "Odlišné stanovisko soudce X",
          "¶ 99 [42] dissent match",
          "43. Context",
        ].join("\n\n"),
        textSource: "ast",
      });
      for (const publishedParagraph of fulltext.split("\n")) {
        expect(whole.decision?.text).toContain(publishedParagraph);
      }
    });

    test("MCP and CLI distinguish another edition on whole and passage reads", async () => {
      const base = createReadDecisionResult();
      const blocks = [
        {
          type: "heading",
          level: 1,
          anchorId: "reporter",
          id: "reporter",
          plainText: "Reporter",
          inlines: [],
        },
        {
          type: "paragraph",
          anchorId: "additional",
          id: "additional",
          plainText: "Rehearing was denied.",
          inlines: [],
          number: 12,
        },
      ] satisfies Block[];
      readDecisionHandlerMock.mockResolvedValue({
        ...base,
        documentAst: {
          ...base.documentAst,
          furtherEditions: [{ sourceRowId: "19", blocks }],
        },
      });
      const result = await callRead();
      const expected = {
        items: [
          {
            decision: {
              text: "29 Cdo 123/2024\n\nThe court dismissed the appeal.\n\n[Further text of this decision from the source]\n\nReporter\n\n¶ 12 Rehearing was denied.",
            },
          },
        ],
      };
      expect(parseToolPayload(result)).toMatchObject(expected);
      expect(renderThroughCli(result, undefined).printed).toMatchObject(
        expected,
      );
      const startNote =
        "This page starts in further text of this decision from the source.";
      const lead = "29 Cdo 123/2024\n\nThe court dismissed the appeal.";
      // The second page opens with the label itself; only the third needs a note.
      for (const [page, noted] of [
        [1, false],
        [2, false],
        [3, true],
      ] as const) {
        const read = await readDecisions({
          decision_ids: [DECISION_ID],
          max_chars: lead.length,
          page,
        });
        expect(JSON.stringify(read).includes(startNote)).toBe(noted);
      }
      const entry = await readOne({ query: "Rehearing", include: ["outline"] });
      expect(
        entry.decision?.matches?.paragraphs.map(
          ({ otherEdition }) => otherEdition,
        ),
      ).toEqual(["19", "19"]);
      expect(entry.decision?.outline?.map(({ title }) => title)).toEqual([
        "29 Cdo 123/2024",
      ]);
      expect(
        entry.decision?.matches?.paragraphs.find(({ hit }) => hit),
      ).toMatchObject({
        text: "Rehearing was denied.",
        otherEdition: "19",
        headingPath: ["Reporter"],
        url: `${DECISION_APP_URL}#additional`,
      });
      const primary = await readOne({ query: "dismissed" });
      expect(
        primary.decision?.matches?.paragraphs.map(({ text }) => text),
      ).toEqual(["29 Cdo 123/2024", "The court dismissed the appeal."]);
    });

    test("promoted section headings match the web outline and passage path", async () => {
      const base = createReadDecisionResult();
      const promotedTitle = "III. P r á v n í p o s o u z e n í";
      const blocks = [
        {
          type: "heading",
          anchorId: "reasoning",
          id: "reasoning",
          inlines: [],
          plainText: "Odůvodnění",
          level: 1,
        },
        {
          type: "paragraph",
          anchorId: "promoted",
          id: "promoted",
          inlines: [{ type: "text", text: promotedTitle }],
          plainText: promotedTitle,
        },
        {
          type: "paragraph",
          anchorId: "answer",
          id: "answer",
          inlines: [{ type: "text", text: "Rozhodná odpověď soudu." }],
          plainText: "Rozhodná odpověď soudu.",
        },
      ] satisfies Block[];
      readDecisionHandlerMock.mockResolvedValue({
        ...base,
        documentAst: { ...base.documentAst, blocks },
      });

      const entry = await readOne({ query: "odpověď", include: ["outline"] });
      const passage = entry.decision?.matches?.paragraphs.find(
        ({ text }) => text === "Rozhodná odpověď soudu.",
      );

      expect(passage?.headingPath).toEqual(["Odůvodnění", promotedTitle]);
      expect(entry.decision?.outline?.map(({ title }) => title)).toContain(
        promotedTitle,
      );
    });

    test("a decision whose text is not in the row's text column prints the same text on both surfaces", async () => {
      // No AST and no column text: what the read returns once the text came
      // from the corpus store rather than from `fulltext`.
      const storedText = "I. Facts.\n\nII. The court dismissed the appeal.";
      readDecisionHandlerMock.mockResolvedValue({
        ...createReadDecisionResult(),
        documentAst: null,
        fulltext: storedText,
      });
      const result = await callRead();
      const mcp = parseToolPayload(result);
      const cli = renderThroughCli(result, undefined);

      expect(mcp).toMatchObject({
        items: [{ decision: { text: storedText, textSource: "fulltext" } }],
      });
      expect(cli.printed).toEqual(mcp);
      expect(cli.exitCode).toBe(0);
    });

    test("empty rendered AST blocks retain fulltext pages and query passages on MCP and CLI", async () => {
      const base = createReadDecisionResult();
      const blocks = [
        {
          type: "heading",
          id: "empty-heading",
          anchorId: "empty-heading",
          inlines: [],
          plainText: "",
          level: 1,
        },
        {
          type: "paragraph",
          id: "empty-paragraph",
          anchorId: "empty-paragraph",
          inlines: [],
          plainText: "",
        },
      ] satisfies Block[];
      const documentAst = { ...base.documentAst, blocks };
      expect(parseCaseLawDecisionAst(documentAst)?.blocks).toHaveLength(2);
      const fulltext = "[23] matching published paragraph";
      readDecisionHandlerMock.mockResolvedValue({
        ...base,
        documentAst,
        fulltext,
      });
      const pageResult = await callRead();
      const page = parseToolPayload(pageResult);
      expect(page).toMatchObject({
        items: [
          {
            decision: {
              text: fulltext,
              textSource: "fulltext",
              charCount: fulltext.length,
              outline: [{ title: fulltext, page: 1 }],
            },
          },
        ],
      });
      expect(renderThroughCli(pageResult, undefined).printed).toEqual(page);
      expect(
        asTestRaw<{ items: ReadDecisionEntry[] }>(page)
          .items.at(0)
          ?.decision?.outline?.at(0),
      ).not.toHaveProperty("url");

      const queryResult = await handleMcpToolCall({
        args: { decision_ids: [DECISION_ID], query: "matching" },
        context: createContext(),
        toolName: "read_case_law_decision",
      });
      const query = parseToolPayload(queryResult);
      expect(query).toMatchObject({
        items: [
          {
            decision: {
              textSource: "fulltext",
              matches: {
                hitCount: 1,
                // A printed "23." is a label, but no structure numbers it.
                numbering: "none",
                paragraphs: [
                  {
                    position: 1,
                    label: "23",
                    headingPath: [],
                    text: fulltext,
                    hit: true,
                  },
                ],
              },
            },
          },
        ],
      });
      const decision = asTestRaw<{ items: ReadDecisionEntry[] }>(
        query,
      ).items.at(0)?.decision;
      expect(decision?.matches?.paragraphs.at(0)).not.toHaveProperty("url");
      expect(renderThroughCli(queryResult, undefined).printed).toEqual(query);
    });

    test("a decision without readable text is typed on both surfaces, never an empty string", async () => {
      readDecisionHandlerMock.mockResolvedValue({
        ...createReadDecisionResult(),
        aiUse: { text: false, publisherFields: false },
      });
      const result = await callRead();
      const mcp = parseToolPayload(result);
      const cli = renderThroughCli(result, undefined);

      expect(mcp).toMatchObject({
        items: [{ decision: { textWithheldReason: expect.any(String) } }],
      });
      // No text is no `text` field, never an empty string.
      expect(
        asTestRaw<{ items: { decision: Record<string, unknown> }[] }>(
          mcp,
        ).items.at(0)?.decision,
      ).not.toHaveProperty("text");
      expect(cli.printed).toEqual(mcp);
      expect(
        asTestRaw<{ items: ReadDecisionEntry[] }>(mcp).items.at(0)?.decision,
      ).not.toHaveProperty("textSource");
    });

    test("a text that is not there is never answered as one its licence keeps back", async () => {
      const base = createReadDecisionResult();
      readDecisionHandlerMock.mockResolvedValue({
        ...base,
        documentAst: null,
        fulltext: null,
        documentUnavailable: true,
        aiUse: { text: false, publisherFields: false },
      });
      const { items } = asTestRaw<{ items: ReadDecisionEntry[] }>(
        parseToolPayload(await callRead()),
      );
      expect(items.at(0)?.decision).toMatchObject({
        textUnavailableReason: expect.any(String),
      });
      expect(items.at(0)?.decision).not.toHaveProperty("textWithheldReason");
    });

    // Total over the reasons: a new one fails to compile until it has an
    // answer.
    const HELD_TEXT_ANSWERS = {
      not_served: {
        textUnavailableReason: expect.stringContaining(
          "not available from this corpus",
        ),
      },
      redistribution_withheld: {
        textWithheldReason:
          "The source licence does not permit AI use of the full text.",
      },
      text_changed: {
        textUnavailableReason: expect.stringContaining("Read it again"),
      },
      gate_failed: {
        textUnavailableReason: expect.stringContaining("Retry this decision"),
      },
    } satisfies Record<DecisionTextIncompleteReason, Record<string, unknown>>;

    test.each(DECISION_TEXT_INCOMPLETE_REASONS)(
      "a text the completion check held back for %s answers that reason, not the body state",
      async (reason) => {
        const base = createReadDecisionResult();
        readDecisionHandlerMock.mockResolvedValue({
          ...base,
          ...heldDecisionReadState(reason),
        });
        const { items } = asTestRaw<{ items: ReadDecisionEntry[] }>(
          parseToolPayload(await callRead()),
        );
        const decision = items.at(0)?.decision;
        expect(decision).toMatchObject(HELD_TEXT_ANSWERS[reason]);
        expect(decision).not.toHaveProperty("bodyUnavailableReason");
      },
    );

    test("a CLI built for a single-text response does not print this batch as empty text", async () => {
      // An older CLI rendered this tool as one text at `decision.text`; the
      // batch payload has none there. It must say so, not print "".
      readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());
      const result = await callRead();
      const cli = renderThroughCli(result, "decision.text");

      expect(cli.printed).toMatchObject({
        text: null,
        textUnavailable: {
          reason: "not_in_response",
          textPath: "decision.text",
        },
        response: parseToolPayload(result),
      });
      expect(cli.exitCode).not.toBe(0);
    });
  });

  const UUID_SHAPE =
    /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

  /** Every key whose value is a bare UUID, anywhere in `value`. */
  const uuidKeys = (value: unknown, key = "$"): string[] => {
    if (typeof value === "string") {
      return UUID_SHAPE.test(value) ? [key] : [];
    }
    if (Array.isArray(value)) {
      return value.flatMap((item) => uuidKeys(item, key));
    }
    if (isRecord(value)) {
      return Object.entries(value).flatMap(([child, item]) =>
        uuidKeys(item, child),
      );
    }
    return [];
  };

  test("read_case_law_decision carries no id but the decision ids a call takes", async () => {
    readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());
    const heldId = "00000000-0000-4000-8000-0000000d0099";
    readGatedDecisionCitationDigestMock.mockResolvedValue(
      createCitationDigest({
        topCiting: {
          precision: "exact",
          items: Array.from({ length: 5 }, (_, index) =>
            createRelatedDecision(
              `00000000-0000-4000-8000-0000000d01${String(index).padStart(2, "0")}`,
              `${String(index)} Cdo 1/2020`,
            ),
          ),
        },
        cites: [
          createCitationRow("29 Odo 1/2001", null),
          createCitationRow(
            "21 Cdo 5/2019",
            createRelatedDecision(heldId, "21 Cdo 5/2019"),
          ),
        ],
      }),
    );

    const payload = await readDecisions({ decision_ids: [DECISION_ID] });

    expect(new Set(uuidKeys(payload))).toEqual(new Set(["decisionId"]));
    // Every id in the summary names a decision the corpus holds: the five
    // citing ones and the held cited one, never the unresolved citation.
    const summaryIds = uuidKeys(payload.items.at(0)?.decision?.citations);
    expect(summaryIds).toHaveLength(6);
    expect(JSON.stringify(payload.items.at(0)?.decision?.citations)).toContain(
      heldId,
    );
    const serialized = JSON.stringify(payload);
    for (const plumbing of [
      "resourceName",
      "adapterKey",
      "allowsDerivedAi",
      "aiUse",
      "citationsTo",
      "citationsFrom",
      "documentUrl",
      "sourceAttributionUrl",
      "truncated",
      '"absent"',
    ]) {
      expect(serialized).not.toContain(plumbing);
    }
  });

  test("read_case_law_decision omits the reserved date observation while keeping publisher metadata", async () => {
    readDecisionHandlerMock.mockResolvedValue({
      ...createReadDecisionResult(),
      ...readDecisionTextMetadata({
        panel: "29 Cdo",
        [DECISION_DATE_OBSERVATION_METADATA_KEY]: {
          type: "stored-date-disagrees",
          candidateDate: "2024-02-02",
        },
        _stellaPartialObservation: { listingOnly: false },
      }),
    });
    const entry = await readOne({ include: ["metadata"] });
    expect(entry.decision?.["metadata"]).toEqual({
      panel: "29 Cdo",
      _stellaPartialObservation: { listingOnly: false },
    });
    expect(JSON.stringify(entry)).not.toContain(
      DECISION_DATE_OBSERVATION_METADATA_KEY,
    );
  });

  test("read_case_law_decision serves typed publisher conflicts where AI metadata is allowed", async () => {
    const base = {
      ...createReadDecisionResult(),
      publisherMetadataConflicts: [
        {
          kind: "issuing-court-conflict",
          field: "court",
          evidence: [
            { surface: "detail", value: "Krajský soud v Plzni" },
            { surface: "body-opening", value: "Krajský soud v Brně" },
          ],
          openingDate: {
            kind: "sitting",
            surface: "body-opening",
            value: "2024-02-29",
          },
        },
      ] satisfies PublisherMetadataConflict[],
    };
    readDecisionHandlerMock.mockResolvedValue(base);

    const shown = await readOne({ include: ["metadata"] });
    expect(shown.decision?.["publisherMetadataConflicts"]).toEqual(
      base.publisherMetadataConflicts,
    );
    expect(shown.decision?.["metadata"]).not.toHaveProperty(
      "publisherMetadataConflicts",
    );

    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      aiUse: { text: false, publisherFields: false },
    });

    const withheld = await readOne({ include: ["metadata"] });
    expect(withheld.decision).not.toHaveProperty("publisherMetadataConflicts");
  });

  test("read_case_law_decision drops metadata the answer already states", async () => {
    readDecisionHandlerMock.mockResolvedValue({
      ...createReadDecisionResult(),
      ...readDecisionTextMetadata({
        caseNumber: "29 Cdo 123/2024",
        court: "Nejvyšší soud",
        decisionDate: "2024-02-01",
        decisionType: "judgment",
        category: "D",
        kategorieRozhodnuti: "D",
        keywords: ["výpověď"],
      }),
    });

    const entry = await readOne({ include: ["metadata"] });

    expect(entry.decision?.["metadata"]).toEqual({
      category: "D",
      keywords: ["výpověď"],
    });
  });

  test("read_case_law_decision returns only the published text fields", async () => {
    readDecisionHandlerMock.mockResolvedValue({
      ...createReadDecisionResult(),
      ...readDecisionTextMetadata({
        panel: "29 Cdo",
        abstract: "Výpověď z nájmu je neplatná.",
      }),
    });

    const entry = await readOne({ include: ["textFields"] });

    expect(entry.decision?.["textFields"]).toEqual({
      abstract: "Výpověď z nájmu je neplatná.",
    });
  });

  test("read_case_law_decision leaves out the text fields block when none is published", async () => {
    readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());
    const entry = await readOne({ include: ["textFields"] });
    expect(entry.decision).not.toHaveProperty("textFields");
  });

  test("read_case_law_decision names a court's own sentences apart from the text, where their source allows a model", async () => {
    const record = {
      source: { name: "Court", url: "https://court.example/index" },
      retrievedAt: "2026-12-22T10:00:00.000Z",
      allowsDerivedAi: true,
      sentences: [{ kind: "decision" as const, text: "A synthetic sentence." }],
      keywords: ["synthetic"],
    };
    const base = createReadDecisionResult();
    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      courtLegalSentences: [
        record,
        {
          ...record,
          allowsDerivedAi: false,
          sentences: [{ kind: "collection" as const, text: "Withheld." }],
        },
      ],
    });
    const entry = await readOne({ include: ["textFields"] });
    expect(entry.decision).not.toHaveProperty("textFields");
    expect(entry.decision?.["courtLegalSentences"]).toEqual([
      {
        source: "Court",
        source_url: "https://court.example/index",
        sentences: record.sentences,
        keywords: record.keywords,
      },
    ]);
    expect(JSON.stringify(entry)).not.toContain("Withheld.");

    const metadataOnly = await readOne({ include: ["metadata"] });
    expect(JSON.stringify(metadataOnly)).not.toContain("synthetic");
  });

  test("read_case_law_decision pages text by number, the last page partial", async () => {
    serveFulltext("0123456789AB");

    const first = await readOne({ max_chars: 5 });
    expect(first.decision).toMatchObject({
      text: "01234",
      page: 1,
      pageCount: 3,
      charCount: 12,
    });
    expect(first.decision?.textVersion?.length).toBeLessThanOrEqual(24);

    const last = await readOne({ max_chars: 5, page: 3 });
    expect(last.decision).toMatchObject({ text: "AB", page: 3, pageCount: 3 });
    // A later page carries no static field unless asked.
    expect(last.decision).not.toHaveProperty("court");
    expect(last.decision).not.toHaveProperty("citations");
    expect(last.decision).not.toHaveProperty("outline");
  });

  test("read_case_law_decision answers a page past the end with the page count", async () => {
    serveFulltext("0123456789");

    const entry = await readOne({ max_chars: 5, page: 4 });

    expect(entry.status).toBe("found");
    expect(entry.decision).toMatchObject({ page: 4, pageCount: 2 });
    expect(entry.decision).not.toHaveProperty("text");
    expect(entry.message).toBe(
      "Page 4 is past the end: this decision's text has 2 pages of 5 characters.",
    );
  });

  test("read_case_law_decision keeps a supplementary character whole on a one-character page", async () => {
    serveFulltext("𠮷A");
    const first = await readOne({ max_chars: 1 });
    expect(first.decision).toMatchObject({ text: "𠮷", pageCount: 2 });
    const second = await readOne({ max_chars: 1, page: 2 });
    expect(second.decision?.text).toBe("A");
  });

  test("read_case_law_decision continues a query with its cursor", async () => {
    serveFulltext(
      Array.from(
        { length: 30 },
        (_, index) => `hit ${String(index)}\nother`,
      ).join("\n"),
    );
    const first = await readOne({ query: "hit" });
    expect(first.decision?.matches?.hitCount).toBe(30);
    const resumeAfter =
      first.decision?.matches?.nextMatchesCursor ??
      panic("Missing nextMatchesCursor");

    const second = await readOne({ query: "hit", matches_cursor: resumeAfter });
    const positions = (second.decision?.matches?.paragraphs ?? [])
      .filter(({ hit }) => hit)
      .map(({ position }) => position);
    expect(positions).toEqual(
      Array.from({ length: 10 }, (_, index) => 41 + 2 * index),
    );
    expect(second.decision?.matches).not.toHaveProperty("nextMatchesCursor");
    expect(second.decision).not.toHaveProperty("versionChanged");

    // The issued cursor continues the same page under its deprecated name.
    const legacy = await readOneAsSent({
      query: "hit",
      resume_after: resumeAfter,
    });
    expect(legacy.decision?.matches?.paragraphs).toEqual(
      second.decision?.matches?.paragraphs,
    );

    serveFulltext(
      Array.from(
        { length: 30 },
        (_, index) => `hit ${String(index)}!\nother`,
      ).join("\n"),
    );
    const changed = await readOne({
      query: "hit",
      matches_cursor: resumeAfter,
    });
    expect(changed.decision).toMatchObject({ versionChanged: true });
    // The cursor counted paragraphs of the old text: the new one starts
    // again from its first match.
    const hitPositions = (entry: ReadDecisionEntry) =>
      (entry.decision?.matches?.paragraphs ?? panic("Missing matches"))
        .filter(({ hit }) => hit)
        .map(({ position }) => position);
    expect(hitPositions(changed)).toEqual(hitPositions(first));
  });

  test("read_case_law_decision asks about a section placeholder beside a cursor", async () => {
    serveFulltext(
      Array.from(
        { length: 30 },
        (_, index) => `hit ${String(index)}\nother`,
      ).join("\n"),
    );
    const cursor =
      (await readOne({ query: "hit" })).decision?.matches?.nextMatchesCursor ??
      panic("Missing nextMatchesCursor");
    // Left out, section continues the cursor's; "none" may mean the whole text.
    const error = await refusal({
      decision_ids: [DECISION_ID],
      query: "hit",
      matches_cursor: cursor,
      section: "none",
    });
    expect(error["issues"]).toMatchObject([
      { path: "section", reason: "ambiguous" },
    ]);
  });

  test("read_case_law_decision continues a cursor only on the language version it was issued for", async () => {
    const FRENCH_VERSION_ID = "019dce0c-e98c-7000-a129-07b2b5486973";
    serveFulltext(
      Array.from(
        { length: 30 },
        (_, index) => `hit ${String(index)}\nother`,
      ).join("\n"),
    );
    const french = createContext({
      testDependencies: {
        readPreferredLanguageVersionIds: async () =>
          new Map([[DECISION_ID, FRENCH_VERSION_ID]]),
      },
    });
    const issuedForRequested =
      (await readOne({ query: "hit" })).decision?.matches?.nextMatchesCursor ??
      panic("Missing nextMatchesCursor");

    // Issued on the requested id; this call resolves the French version.
    const refused = await handleMcpToolCall({
      args: {
        decision_ids: [DECISION_ID],
        preferred_language: "fr",
        query: "hit",
        matches_cursor: issuedForRequested,
      },
      context: french,
      toolName: "read_case_law_decision",
    });
    expect(refused.isError).toBe(true);
    expect(validationEnvelope(refused)["issues"]).toMatchObject([
      { path: "matches_cursor", reason: "foreign_cursor" },
    ]);

    // Issued on the French version, resent with the requested id and the
    // same preference: the call resolves the version it was issued for.
    const first = (
      await readDecisions(
        { decision_ids: [DECISION_ID], preferred_language: "fr", query: "hit" },
        french,
      )
    ).items.at(0);
    const issuedForFrench =
      first?.decision?.matches?.nextMatchesCursor ??
      panic("Missing nextMatchesCursor");
    const continued = (
      await readDecisions(
        {
          decision_ids: [DECISION_ID],
          preferred_language: "fr",
          query: "hit",
          matches_cursor: issuedForFrench,
        },
        french,
      )
    ).items.at(0);
    expect(continued?.decisionId).toBe(FRENCH_VERSION_ID);
    expect(continued?.decision).not.toHaveProperty("versionChanged");
  });

  test("read_case_law_decision refuses a cursor it did not issue for this query", async () => {
    const error = await refusal({
      decision_ids: [DECISION_ID],
      query: "hit",
      // Inside the class the encoder issues, so it reaches the decoder: a
      // value outside it reads as no cursor at all.
      matches_cursor: Buffer.from("not a cursor").toString("base64url"),
    });
    expect(error["issues"]).toMatchObject([{ path: "matches_cursor" }]);
  });

  test("read_case_law_decision reports a court-reasoning restriction it could not apply", async () => {
    serveFulltext("hit one\nhit two");
    const read = await readOne({ query: "hit", section: "court_reasoning" });
    expect(read.decision?.matches?.section).toEqual({
      status: "not_found",
      reason: "no_assessment_heading",
    });
    expect(read.decision?.matches?.hitCount).toBe(2);
  });

  test("read_case_law_decision reads the preferred language's version", async () => {
    const CZECH_VERSION_ID = "019dce0c-e98c-7000-a129-07b2b5486972";
    readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());
    const readVersions = mock(
      async () => new Map([[DECISION_ID, CZECH_VERSION_ID]]),
    );
    const { items } = await readDecisions(
      { decision_ids: [DECISION_ID], preferred_language: "CS" },
      createContext({
        testDependencies: { readPreferredLanguageVersionIds: readVersions },
      }),
    );

    expect(readVersions).toHaveBeenCalledTimes(1);
    expect(readVersions.mock.calls.at(0)).toMatchObject([
      { decisionIds: [DECISION_ID], language: "cs" },
    ]);
    const item = items.at(0) ?? panic("Missing decision entry");
    expect(item.decisionId).toBe(CZECH_VERSION_ID);
    expect(item.decision?.requestedDecisionId).toBe(DECISION_ID);
  });

  test("read_case_law_decision flags a text that changed between pages", async () => {
    serveFulltext("0123456789");
    const first = await readOne({ max_chars: 5 });
    const version = first.decision?.textVersion ?? panic("Missing version");

    const same = await readOne({
      max_chars: 5,
      page: 2,
      text_version: version,
    });
    expect(same.decision).toMatchObject({
      text: "56789",
      textVersion: version,
    });
    expect(same.decision).not.toHaveProperty("versionChanged");

    serveFulltext("abcdefghijKLM");
    const changed = await readOne({
      max_chars: 5,
      page: 2,
      text_version: version,
    });
    // The requested page of the text as it is now, said to be a new text.
    expect(changed.decision).toMatchObject({
      text: "fghij",
      page: 2,
      pageCount: 3,
      versionChanged: true,
    });
    expect(changed.decision?.textVersion).not.toBe(version);
  });

  test("read_case_law_decision refuses a text version across a batch", async () => {
    const error = await refusal({
      decision_ids: [DECISION_ID, CITING_DECISION_ID],
      text_version: "abc",
    });
    expect(error["issues"]).toMatchObject([{ path: "text_version" }]);
    expect(readGatedDecisionMock).not.toHaveBeenCalled();
  });

  test("read_case_law_decision pages by number only", async () => {
    serveFulltext("0123456789AB");

    // There is no cursor to pass, and none comes back.
    const error = await refusal({
      decision_ids: [DECISION_ID],
      cursor: encodePaginationCursor([5, null]),
    });
    expect(error["code"]).toBe("validation_error");
    expect(readGatedDecisionMock).not.toHaveBeenCalled();
    const entry = await readOne({ max_chars: 5 });
    expect(entry).not.toHaveProperty("nextCursor");
    expect(entry.decision).toMatchObject({ page: 1, pageCount: 3 });
  });

  test.each([
    {
      name: "full beside max_chars",
      args: { full: true, max_chars: 100 },
      path: "max_chars",
      hint: "Drop max_chars to read the whole decision, or drop full to read a window.",
    },
    {
      name: "query beside page",
      args: { query: "nájem", page: 2 },
      path: "query",
      hint: "Drop query to read pages, or drop page and full to find paragraphs.",
    },
    {
      name: "a query with no word",
      args: { query: "§ —" },
      path: "query",
      hint: "Pass the words a matching paragraph must contain.",
    },
  ])("read_case_law_decision refuses $name", async ({ args, path, hint }) => {
    const error = await refusal({ decision_ids: [DECISION_ID], ...args });
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toMatchObject([{ path }]);
    expect(error["hint"]).toBe(hint);
    expect(readGatedDecisionMock).not.toHaveBeenCalled();
  });

  test("read_case_law_decision applies page to each decision of a batch", async () => {
    const texts = new Map([
      [DECISION_ID, "AAAABBBBCC"],
      [CITING_DECISION_ID, "xxxx"],
    ]);
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockImplementation(
      async ({ locator }: { locator: { kind: "id"; id: string } }) => ({
        ...base,
        documentAst: null,
        fulltext: texts.get(locator.id) ?? panic(`No text for ${locator.id}`),
        id: locator.id,
      }),
    );

    const payload = await readDecisions({
      decision_ids: [DECISION_ID, CITING_DECISION_ID],
      max_chars: 4,
      page: 2,
    });

    expect(
      payload.items.map(({ decision, message }) => ({
        message,
        page: decision?.page,
        pageCount: decision?.pageCount,
        text: decision?.text,
      })),
    ).toEqual([
      { message: undefined, page: 2, pageCount: 3, text: "BBBB" },
      {
        message:
          "Page 2 is past the end: this decision's text has 1 page of 4 characters.",
        page: 2,
        pageCount: 1,
        text: undefined,
      },
    ]);
  });

  test("read_case_law_decision answers an entry whose read fails on its own, and reads the rest", async () => {
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockImplementation(
      async ({ locator }: { locator: { kind: "id"; id: string } }) => {
        if (locator.id === CITING_DECISION_ID) {
          throw new Error("stored row the read cannot serve");
        }
        return {
          ...base,
          documentAst: null,
          fulltext: "Readable text.",
          id: locator.id,
        };
      },
    );

    const payload = await readDecisions({
      decision_ids: [CITING_DECISION_ID, DECISION_ID, CITING_DECISION_ID],
    });

    expect(
      payload.items.map(({ decisionId, status }) => [decisionId, status]),
    ).toEqual([
      [CITING_DECISION_ID, "read_failed"],
      [DECISION_ID, "found"],
      [CITING_DECISION_ID, "read_failed"],
    ]);
    expect(payload.items.at(0)?.message).toContain("could not be read");
    expect(payload.items.at(1)?.decision?.text).toBe("Readable text.");
  });

  test("read_case_law_decision returns the whole text with full", async () => {
    const text = "x".repeat(150_000);
    serveFulltext(text);

    const entry = await readOne({ full: true });

    expect(entry.decision).toMatchObject({ page: 1, pageCount: 1 });
    expect(entry.decision?.text).toBe(text);
  });

  test("read_case_law_decision caps full at its ceiling and pages the rest", async () => {
    const text = `${"a".repeat(READ_DECISION_FULL_MAX_TEXT_CHARS)}tail`;
    serveFulltext(text);

    const first = await readOne({ full: true });
    expect(first.decision?.text?.length).toBe(
      READ_DECISION_FULL_MAX_TEXT_CHARS,
    );
    expect(first.decision).toMatchObject({ page: 1, pageCount: 2 });

    const rest = await readOne({ full: true, page: 2 });
    expect(rest.decision?.text).toBe("tail");
  });

  test("read_case_law_decision shares the full ceiling across a batch, past the window ceiling", async () => {
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockImplementation(
      async ({ locator }: { locator: { kind: "id"; id: string } }) => ({
        ...base,
        documentAst: null,
        fulltext: "y".repeat(150_000),
        id: locator.id,
      }),
    );

    const payload = await readDecisions({
      decision_ids: [DECISION_ID, CITING_DECISION_ID],
      full: true,
    });

    const share = READ_DECISION_FULL_MAX_TEXT_CHARS / 2;
    expect(share).toBeGreaterThan(READ_DECISION_BATCH_MAX_TEXT_CHARS);
    expect(payload.items.map(({ decision }) => decision?.text?.length)).toEqual(
      [share, share],
    );
  });

  test("read_case_law_decision returns the paragraphs a query matches, with deep links", async () => {
    const paragraphs = [
      "Úvod.",
      "Nájemce zaplatil nájemné včas.",
      "Mezitím.",
      "Soud posoudil výpověď.",
    ];
    const base = createReadDecisionResult();
    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      documentAst: {
        ...base.documentAst,
        blocks: paragraphs.map((plainText, index) => ({
          anchorId: `p-${String(index + 1)}`,
          id: `b-${String(index + 1)}`,
          inlines: [],
          plainText,
          type: "paragraph",
        })),
      },
    });

    const entry = await readOne({ query: "nájemného" });

    expect(entry.decision?.matches).toEqual({
      hitCount: 1,
      // No paragraph carries a court number: positions are not pinpoints.
      numbering: "none",
      paragraphs: [
        {
          position: 1,
          headingPath: [],
          label: null,
          text: "Úvod.",
          url: `${DECISION_APP_URL}#p-1`,
        },
        {
          position: 2,
          headingPath: [],
          label: null,
          text: "Nájemce zaplatil nájemné včas.",
          hit: true,
          url: `${DECISION_APP_URL}#p-2`,
        },
        {
          position: 3,
          headingPath: [],
          label: null,
          text: "Mezitím.",
          url: `${DECISION_APP_URL}#p-3`,
        },
      ],
    });
    // The matches replace the window, and a query call carries no static
    // fields unless asked.
    expect(entry.decision).not.toHaveProperty("text");
    expect(entry.decision).not.toHaveProperty("court");
  });

  test("read_case_law_decision names the words of a query no paragraph holds whole", async () => {
    const paragraphs = ["Nájemce zaplatil včas.", "Soud posoudil výpověď."];
    const base = createReadDecisionResult();
    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      documentAst: {
        ...base.documentAst,
        blocks: paragraphs.map((plainText, index) => ({
          anchorId: `p-${String(index + 1)}`,
          id: `b-${String(index + 1)}`,
          inlines: [],
          plainText,
          type: "paragraph",
        })),
      },
    });

    const apart = await readOne({ query: "soud nájemce výpověď Listina" });
    expect(apart.decision?.matches).toMatchObject({
      hitCount: 0,
      paragraphs: [],
      warnings: [{ code: "query_words_apart", audience: "agent" }],
    });
    expect(apart.decision?.matches?.warnings?.[0]?.message).toContain(
      "Nowhere in the decision: Listina.",
    );
    expect(apart.decision?.matches?.warnings?.[0]?.hint).toContain(
      'query "soud výpověď"',
    );

    const absent = await readOne({ query: "Listina" });
    expect(absent.decision?.matches).toMatchObject({
      hitCount: 0,
      paragraphs: [],
      warnings: [{ code: "query_words_absent", audience: "agent" }],
    });

    const found = await readOne({ query: "soud výpověď" });
    expect(found.decision?.matches).not.toHaveProperty("warnings");
  });

  test("read_case_law_decision uses court paragraphs in match and outline links", async () => {
    const base = createReadDecisionResult();
    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      documentAst: {
        ...base.documentAst,
        blocks: [
          {
            type: "heading",
            id: "b-heading",
            anchorId: "h-1",
            level: 1,
            inlines: [],
            plainText: "I. Reasoning",
          },
          // As parsers store them: the court's number is structure, and
          // the paragraph's text no longer prints it.
          {
            type: "paragraph",
            id: "b-1",
            anchorId: "p-1",
            number: 48,
            inlines: [],
            plainText: "Nájemce zaplatil nájemné včas.",
          },
          {
            type: "paragraph",
            id: "b-2",
            anchorId: "p-2",
            inlines: [],
            plainText: "Mezitím.",
          },
          {
            type: "paragraph",
            id: "b-3",
            anchorId: "p-3",
            number: 49,
            inlines: [],
            plainText: "Nájemné bylo splatné.",
          },
          // A stored number that is not a court's paragraph number.
          {
            type: "paragraph",
            id: "b-4",
            anchorId: "p-4",
            number: 0,
            inlines: [],
            plainText: "Nájemce nezaplatil.",
          },
        ],
      },
    });
    const entry = await readOne({ query: "nájemného", include: ["outline"] });
    expect(entry.decision?.matches?.paragraphs.map(({ url }) => url)).toEqual([
      `${DECISION_APP_URL}#h-1`,
      `${DECISION_APP_URL}#par=48`,
      `${DECISION_APP_URL}#p-2`,
      `${DECISION_APP_URL}#par=49`,
      `${DECISION_APP_URL}#p-4`,
    ]);
    // The outline's numbered entries are the court's paragraphs, linked by
    // their numbers; an unnumbered paragraph is not an outline entry.
    expect(entry.decision?.outline?.map(({ url }) => url)).toEqual([
      `${DECISION_APP_URL}#h-1`,
      `${DECISION_APP_URL}#par=48`,
      `${DECISION_APP_URL}#par=49`,
    ]);
  });

  test("read_case_law_decision keeps a query batch within the call ceiling", async () => {
    const ids = Array.from(
      { length: LIMITS.caseLawDecisionBatchMax },
      (_, index) =>
        `00000000-0000-4000-8000-0000000d02${String(index).padStart(2, "0")}`,
    );
    const long = (word: string) => `${word} ${"x".repeat(9000)}`;
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockImplementation(
      async ({ locator }: { locator: { kind: "id"; id: string } }) => ({
        ...base,
        documentAst: null,
        fulltext: [long("before"), long("match"), long("after")].join("\n"),
        id: locator.id,
      }),
    );

    const payload = await readDecisions({
      decision_ids: ids,
      max_chars: MCP_CONTENT_MAX_CHARS,
      query: "match",
    });

    const share = READ_DECISION_BATCH_MAX_TEXT_CHARS / ids.length;
    const lengths = payload.items.map(
      ({ decision }) =>
        decision?.matches?.paragraphs.reduce(
          (sum, { text }) => sum + text.length,
          0,
        ) ?? panic("Missing matches"),
    );
    expect(lengths.every((length) => length <= share)).toBe(true);
    expect(
      lengths.reduce((sum, length) => sum + length, 0),
    ).toBeLessThanOrEqual(READ_DECISION_BATCH_MAX_TEXT_CHARS);
  });

  test("read_case_law_decision gives outline entries pages and deep links", async () => {
    const fulltext = `I. Průběh řízení\n${"Facts. ".repeat(40)}\nIV. Důvodnost dovolání\nReasons.`;
    serveFulltext(fulltext);

    const first = await readOne({ max_chars: 50 });
    const outline = first.decision?.outline ?? panic("Missing outline");
    const heading = fulltext.indexOf("IV.");
    expect(outline).toEqual([
      { title: "I. Průběh řízení", page: 1 },
      {
        title: "IV. Důvodnost dovolání",
        page: Math.floor(heading / 50) + 1,
      },
    ]);

    // Reading an entry's page reaches where its heading starts.
    const page = outline.at(1)?.page ?? panic("Missing entry");
    const jumped = await readOne({ max_chars: 50, page });
    const start = (page - 1) * 50;
    expect(jumped.decision?.text).toBe(fulltext.slice(start, start + 50));
    expect(heading).toBeGreaterThanOrEqual(start);
    expect(heading).toBeLessThan(start + 50);
  });

  test("read_case_law_decision discloses numbered navigation omissions while retaining every AST heading", async () => {
    const base = createReadDecisionResult();
    const blocks = Array.from(
      { length: 105 },
      (_, index) =>
        ({
          type: "heading",
          anchorId: `h-${index}`,
          id: `h-${index}`,
          inlines: [],
          plainText: `${index}. ${"Verbatim heading ".repeat(10)}`,
          level: 1,
        }) as const satisfies Block,
    );
    const dissent = "Odlišné stanovisko soudce X";
    const documentBlocks = [
      ...blocks,
      {
        type: "heading",
        anchorId: "dissent",
        id: "dissent",
        inlines: [],
        plainText: dissent,
        level: 1,
      },
      {
        type: "paragraph",
        anchorId: "p",
        id: "p",
        inlines: [],
        plainText: "[23] reasoning",
      },
    ] satisfies Block[];
    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      documentAst: { ...base.documentAst, blocks: documentBlocks },
    });
    const entry = await readOne({ include: ["outline"] });
    expect(entry.decision?.outline?.map(({ title }) => title)).toEqual([
      ...blocks.map(({ plainText }) => plainText),
      dissent,
    ]);
    expect(entry.decision?.["outlineNumberedEntriesTruncated"]).toBe(true);
  });

  test("read_case_law_decision answers an absorbed id with its judgment and says so", async () => {
    // Reasons absorbed into their judgment: the gate followed the old id, so
    // the read is the judgment's, and the entry names the id to cite.
    readDecisionHandlerMock.mockResolvedValue({
      ...createReadDecisionResult(),
      resolution: {
        type: DECISION_READ_RESOLUTION.ABSORBED_SUPPLEMENT,
        absorbedDecisionId: CITING_DECISION_ID,
        anchorPrefix: "reasons-1-",
      },
    });

    const payload = await readDecisions({ decision_ids: [CITING_DECISION_ID] });

    expect(payload).toMatchObject({
      items: [
        {
          decisionId: CITING_DECISION_ID,
          message: `This id named written reasons that are now part of decision ${DECISION_ID}, returned here. Cite ${DECISION_ID} from now on.`,
          status: "found",
          decision: { decisionId: DECISION_ID },
        },
      ],
    });
  });

  test("read_case_law_decision answers a retired copy's id with its canonical copy and says so", async () => {
    readDecisionHandlerMock.mockResolvedValue({
      ...createReadDecisionResult(),
      resolution: {
        type: DECISION_READ_RESOLUTION.RETIRED_COPY,
        retiredDecisionId: CITING_DECISION_ID,
      },
    });

    const payload = await readDecisions({ decision_ids: [CITING_DECISION_ID] });

    expect(payload).toMatchObject({
      items: [
        {
          decisionId: CITING_DECISION_ID,
          message: `This id named another copy of decision ${DECISION_ID}, returned here. Cite ${DECISION_ID} from now on; an anchor read under the old id can name another passage here.`,
          status: "found",
          decision: { decisionId: DECISION_ID },
        },
      ],
    });
  });

  test("read_case_law_decision types a primary reference that is not a docket", async () => {
    const docket = {
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: "No. 1",
    };
    const reporter = {
      type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      value: "999 F.4th 999",
    };
    const primary = {
      caseNumber: reporter.value,
      caseNumberType: reporter.type,
    };
    readDecisionHandlerMock.mockResolvedValue({
      ...createReadDecisionResult(),
      ...primary,
      ...shownDecisionIdentifiers([docket, reporter], primary),
    });

    // On every page, not only the first: without it `caseNumber` reads as a
    // docket.
    const entry = await readOne({ include: [] });

    expect(entry).toMatchObject({
      status: "found",
      decision: {
        ...primary,
        identifiers: [reporter, docket],
      },
    });
  });

  test("a single docket plus ECLI retains the read tool's ordinary envelope", async () => {
    const read = createReadDecisionResult();
    const ecli = {
      type: DECISION_IDENTIFIER_TYPES.ECLI,
      value: "ECLI:US:WO:2026:999",
    };
    readDecisionHandlerMock.mockResolvedValue({ ...read, ecli: ecli.value });
    const mainEnvelope = await readOne({ include: [] });
    readDecisionHandlerMock.mockResolvedValue({
      ...read,
      ecli: ecli.value,
      ...shownDecisionIdentifiers([...read.identifiers, ecli], read),
    });
    const response = await readOne({ include: [] });

    expect(response).toEqual(mainEnvelope);
    expect(response.decision).not.toHaveProperty("caseNumberType");
    expect(response.decision).not.toHaveProperty("identifiers");
  });

  test("the read tool retains primary and non-docket references before dockets", async () => {
    const primary = {
      caseNumber: "999 F.4th 999",
      caseNumberType: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
    };
    const parallel = {
      type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      value: "999 F. Supp. 3d 999",
    };
    const ecli = {
      type: DECISION_IDENTIFIER_TYPES.ECLI,
      value: "ECLI:US:WO:2026:999",
    };
    const dockets = Array.from({ length: 40 }, (_, index) => ({
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: `12-${String(1000 + index)}(CON)`,
    }));
    // The loader orders by type and then value, so case numbers come first.
    const loaded = [
      ...dockets,
      ecli,
      parallel,
      { type: primary.caseNumberType, value: primary.caseNumber },
    ];
    readDecisionHandlerMock.mockResolvedValue({
      ...createReadDecisionResult(),
      ...primary,
      ...shownDecisionIdentifiers(loaded, primary),
    });
    const entry = await readOne({ include: [] });

    expect(entry.decision).toMatchObject({
      identifiers: [
        { type: primary.caseNumberType, value: primary.caseNumber },
        parallel,
        ecli,
        ...dockets.slice(0, DECISION_IDENTIFIER_SHOWN_MAX_COUNT - 3),
      ],
      identifiersOmitted: 43 - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
      identifiersOmittedByType: {
        [DECISION_IDENTIFIER_TYPES.CASE_NUMBER]:
          43 - DECISION_IDENTIFIER_SHOWN_MAX_COUNT,
      },
    });
  });

  test.each([
    {
      caseNumberType: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      caseNumber: "999 F.4th 999",
    },
    {
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      caseNumber: "12-999(L)",
    },
  ])(
    "read_case_law_decision grows by the omission fields alone with a %j primary",
    async (primary) => {
      const readText = async (count: number) => {
        readDecisionHandlerMock.mockResolvedValue({
          ...createReadDecisionResult(),
          ...primary,
          // The storage loader does not return the primary first.
          ...shownDecisionIdentifiers(
            [
              ...Array.from({ length: count - 1 }, (_, index) => ({
                type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                value: `12-${String(1000 + index)}(CON)`,
              })),
              { type: primary.caseNumberType, value: primary.caseNumber },
            ],
            primary,
          ),
        });
        const item = (
          await handleMcpToolCall({
            args: { decision_ids: [DECISION_ID], include: [] },
            context: createContext(),
            toolName: "read_case_law_decision",
          })
        ).content.at(0);
        return item?.type === "text" ? item.text : panic("Expected text");
      };

      const shown = await readText(DECISION_IDENTIFIER_SHOWN_MAX_COUNT);
      const stored = await readText(356);
      const counts =
        /,\s*"identifiersOmitted":\s*324,\s*"identifiersOmittedByType":\s*\{\s*"case-number":\s*324\s*\}/u
          .exec(stored)
          ?.at(0);
      if (counts === undefined) {
        panic("Expected stored identifier counts");
      }

      expect(Buffer.byteLength(stored) - Buffer.byteLength(shown)).toBe(
        Buffer.byteLength(counts),
      );
      expect(stored.replace(counts, () => "")).toBe(shown);
      expect(JSON.parse(shown)).toMatchObject({
        items: [
          {
            decision: {
              identifiers: expect.arrayContaining([
                {
                  type: primary.caseNumberType,
                  value: primary.caseNumber,
                },
              ]),
            },
          },
        ],
      });
    },
  );

  test("read_case_law_decision answers not_found for a subject the gate denies", async () => {
    // A restricted or missing decision does not exist for any caller, and
    // the reader must not run for it: the gate answers before there is
    // anything to read.
    readGatedDecisionMock.mockImplementation(
      async ({
        caseLawDb,
        locator,
      }: {
        caseLawDb: unknown;
        locator: { kind: "id"; id: string };
      }) =>
        (await withRedistributableSubjectMock(
          caseLawDb,
          locator,
          async (subject: { id: string }) =>
            (await readDecisionHandlerMock({ subject })) as unknown,
        )) as unknown,
    );
    withRedistributableSubjectMock.mockResolvedValue(null);

    const payload = await readDecisions({ decision_ids: [DECISION_ID] });

    expect(payload).toEqual({
      items: [
        {
          decisionId: DECISION_ID,
          message:
            "No decision the public may read has this id. Find one with search_case_law and pass its decisionId.",
          status: "not_found",
        },
      ],
    });
    expect(readDecisionHandlerMock).not.toHaveBeenCalled();
    expect(readGatedDecisionCitationDigestMock).not.toHaveBeenCalled();
  });

  test("read_case_law_decision leaves the summary out when its own gate denies it", async () => {
    readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());
    readGatedDecisionCitationDigestMock.mockResolvedValue(null);
    const entry = await readOne({});
    expect(entry.status).toBe("found");
    expect(entry.decision).not.toHaveProperty("citations");
  });

  test("collection-backed passages preserve the text format and carry publication provenance", async () => {
    const base = createReadDecisionResult();
    const publication = {
      extent: "unclassified",
      contribution: "body",
      sourceDocumentId: "123",
      sourceUrl: "https://sbirka.nsoud.cz/sbirka/123/",
      retrievedAt: "2026-10-09T12:00:00.000Z",
      source: {
        id: "01900000-0000-7000-8000-000000000001",
        name: "Official collection",
        adapterKey: "cz-ns-sbirka",
        allowsDerivedAi: true,
      },
    } as const;
    const bodySource = {
      textSource: "collection",
      source: publication.source,
      sourceUrl: publication.sourceUrl,
      retrievedAt: publication.retrievedAt,
      extent: publication.extent,
      provenance: {
        coverage: "all",
        totalCount: 1,
        omittedCount: 0,
        records: [publication],
      },
    } satisfies DecisionBodySource;
    readDecisionHandlerMock.mockResolvedValue({ ...base, bodySource });
    const entry = await readOne({ max_chars: 64 });
    expect(entry.decision).toMatchObject({ textSource: "ast", bodySource });
    // Each publisher link is `source_url`; the earlier `sourceUrl` is served
    // beside it for one release, which is what the match above reads.
    expect(entry.decision).toMatchObject({
      bodySource: {
        source_url: publication.sourceUrl,
        provenance: { records: [{ source_url: publication.sourceUrl }] },
      },
    });
    expect(entry.decision?.text?.length).toBeGreaterThan(0);
    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      bodySource,
      aiUse: { text: false, publisherFields: true },
    });
    const denied = await readOne({});
    expect(denied.decision).toHaveProperty("textWithheldReason");
    expect(denied.decision).not.toHaveProperty("text");
    expect(denied.decision).not.toHaveProperty("textSource");
  });

  test("read_case_law_decision withholds text when the source bars AI use", async () => {
    const base = createReadDecisionResult();
    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      aiUse: { text: false, publisherFields: false },
    });

    const entry = await readOne({});

    expect(entry.decision).toMatchObject({
      textWithheldReason:
        "The source licence does not permit AI use of the full text.",
    });
    for (const key of ["text", "page", "pageCount", "outline", "textVersion"]) {
      expect(entry.decision).not.toHaveProperty(key);
    }
    // The licence bars the wording, not the citation graph.
    expect(entry.decision).toHaveProperty("citations");
  });

  test("read_case_law_decision withholds the paragraphs a query would match when the source bars AI use", async () => {
    const base = createReadDecisionResult();
    readDecisionHandlerMock.mockResolvedValue({
      ...base,
      aiUse: { text: false, publisherFields: false },
    });
    const entry = await readOne({ query: "court" });
    expect(entry.decision).not.toHaveProperty("matches");
    expect(entry.decision?.textWithheldReason).toContain("licence");
  });

  test("read_case_law_decision returns the same payload in anonymized mode", async () => {
    readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());
    const call = async (mode?: "anonymized") =>
      parseToolPayload(
        await handleMcpToolCall({
          args: { decision_ids: [DECISION_ID] },
          context: createContext(),
          ...(mode === undefined ? {} : { mode }),
          toolName: "read_case_law_decision",
        }),
      );

    expect(await call("anonymized")).toEqual(await call());
    expect(anonymizeTextFieldsMock).not.toHaveBeenCalled();
  });

  test.each([
    {
      args: {},
      fields: [
        "details",
        "metadata",
        "textFields",
        "source",
        "citations",
        "outline",
      ],
    },
    { args: { page: 2 }, fields: [] },
    { args: { include: [] }, fields: [] },
    { args: { include: ["metadata"] }, fields: ["metadata"] },
    { args: { page: 2, include: ["outline"] }, fields: ["outline"] },
    {
      args: { page: 2, include: ["metadata", "textFields"] },
      fields: ["metadata", "textFields"],
    },
    { args: { page: 2, include: "source" }, fields: ["source"] },
    {
      args: { page: 2, include: ["details", "citations"] },
      fields: ["details", "citations"],
    },
    { args: { query: "Decision" }, fields: [] },
  ])(
    "read_case_law_decision selects static fields per page (%j)",
    async ({ args, fields }) => {
      const base = createReadDecisionResult();
      readDecisionHandlerMock.mockResolvedValue({
        ...base,
        ...readDecisionTextMetadata({ panel: "29 Cdo", abstract: "Abstract." }),
        documentAst: null,
        fulltext: "I. Facts\nDecision text.",
        source: { ...base.source, name: "Sbírka NS" },
      });

      const entry = await readOneAsSent({ max_chars: 5, ...args });
      const decision = entry.decision ?? panic("Missing decision");
      expect(decision).toMatchObject({
        decisionId: DECISION_ID,
        caseNumber: "29 Cdo 123/2024",
      });
      for (const [field, key] of [
        ["details", "court"],
        ["metadata", "metadata"],
        ["textFields", "textFields"],
        ["source", "source"],
        ["citations", "citations"],
        ["outline", "outline"],
      ] as const) {
        expect({ key, present: Object.hasOwn(decision, key) }).toEqual({
          key,
          present: fields.some((expected) => expected === field),
        });
      }
      // The summary is read only for a call that returns it.
      expect(readGatedDecisionCitationDigestMock.mock.calls.length > 0).toBe(
        fields.some((expected) => expected === "citations"),
      );
    },
  );

  // --- several decision ids in one call ------------------------------------

  const SECOND_DECISION_ID = "00000000-0000-4000-8000-0000000d0002";
  const MISSING_DECISION_ID = "00000000-0000-4000-8000-0000000d0003";

  const readBatch = async (decisionIds: readonly string[]) =>
    await readDecisions({ decision_ids: [...decisionIds] });

  test("read_case_law_decision answers every id in input order", async () => {
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockImplementation(
      async ({ locator }: { locator: { kind: "id"; id: string } }) =>
        locator.id === MISSING_DECISION_ID ? null : { ...base, id: locator.id },
    );

    const payload = await readBatch([
      SECOND_DECISION_ID,
      MISSING_DECISION_ID,
      DECISION_ID,
    ]);

    expect(
      payload.items.map(({ decisionId, status }) => [decisionId, status]),
    ).toEqual([
      [SECOND_DECISION_ID, "found"],
      [MISSING_DECISION_ID, "not_found"],
      [DECISION_ID, "found"],
    ]);
    expect(payload.items.at(1)?.message).toContain("search_case_law");
    // A summary per found entry, none for the missing one.
    expect(
      readGatedDecisionCitationDigestMock.mock.calls.map(
        (call) => asTestRaw<{ decisionId: string }>(call.at(0)).decisionId,
      ),
    ).toEqual([SECOND_DECISION_ID, DECISION_ID]);
  });

  test("read_case_law_decision omits outlines from every item in a batch", async () => {
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockImplementation(
      async ({ locator }: { locator: { kind: "id"; id: string } }) => ({
        ...base,
        id: locator.id,
      }),
    );
    const payload = await readBatch([DECISION_ID, SECOND_DECISION_ID]);
    expect(payload.items).toHaveLength(2);
    for (const item of payload.items) {
      expect(item.status).toBe("found");
      expect(item.decision).not.toHaveProperty("outline");
    }
  });

  test("read_case_law_decision reads a repeated id once and answers both positions", async () => {
    readDecisionHandlerMock.mockResolvedValue(createReadDecisionResult());

    const payload = await readBatch([DECISION_ID, DECISION_ID]);

    expect(payload.items.map(({ status }) => status)).toEqual([
      "found",
      "found",
    ]);
    expect(readGatedDecisionMock).toHaveBeenCalledTimes(1);
    expect(readGatedDecisionCitationDigestMock).toHaveBeenCalledTimes(1);
  });

  /**
   * Whether this process reads a shared public-law corpus decides whether a
   * pending document can still be fetched at all, so a test about that
   * distinction states it rather than inheriting the developer's `.env`.
   * `envBase` is a parsed snapshot and read-only, so the mode arrives the way
   * every other dependency in this suite does.
   */
  const readBatchIn = async (
    readsSharedCorpus: boolean,
    decisionIds: readonly string[],
  ) =>
    await readDecisions(
      { decision_ids: [...decisionIds] },
      createContext({
        testDependencies: {
          readsSharedPublicLawCorpus: () => readsSharedCorpus,
        },
      }),
    );

  test("read_case_law_decision reports a shared-corpus read as found without text", async () => {
    // A process reading a shared corpus does not crawl, so even a document a
    // fetch could land elsewhere is not coming here. Saying `pending` would
    // send the caller back forever.
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockResolvedValue({
      ...base,
      documentAst: null,
      documentPending: true,
      fulltext: null,
      source: { ...base.source, adapterKey: "sk-courts" },
    });

    const payload = await readBatchIn(true, [DECISION_ID]);
    const entry = payload.items.at(0) ?? panic("Missing lookup entry");

    expect(entry.status).toBe("found");
    expect(entry.decision?.textUnavailableReason).toContain("not available");
  });

  const servePendingDecision = () => {
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockImplementation(
      async ({ locator }: { locator: { kind: "id"; id: string } }) => ({
        ...base,
        // A deferred source with something to fetch: `pending` is only the
        // answer where the queue can still land the document.
        source: { ...base.source, adapterKey: "sk-courts" },
        bodyUnavailableReason: "pending",
        documentAst: null,
        documentPending: true,
        fulltext: null,
        id: locator.id,
      }),
    );
  };

  test("read_case_law_decision answers a pending document at once with what the row carries", async () => {
    servePendingDecision();

    const payload = await readBatchIn(false, [DECISION_ID, SECOND_DECISION_ID]);

    expect(payload.items.map(({ status }) => status)).toEqual([
      "pending",
      "pending",
    ]);
    const entry = payload.items.at(0) ?? panic("Missing lookup entry");
    expect(entry.message).toContain("again later");
    expect(entry.decision).not.toHaveProperty("text");
    expect(entry.decision?.caseNumber).toBe("29 Cdo 123/2024");
    expect(entry.decision).toHaveProperty(
      "source_url",
      "https://example.test/decision",
    );
    expect(entry.decision?.citations).toMatchObject({ cites: { count: 1 } });
    // One stored read per id: nothing is fetched and nothing is read twice.
    expect(readGatedDecisionMock).toHaveBeenCalledTimes(2);
  });

  test("read_case_law_decision links a pending decision's publisher page whatever the call includes", async () => {
    servePendingDecision();

    const payload = await readDecisions(
      { decision_ids: [DECISION_ID], include: [] },
      createContext({
        testDependencies: { readsSharedPublicLawCorpus: () => false },
      }),
    );

    expect(payload.items.at(0)?.decision).toHaveProperty(
      "source_url",
      "https://example.test/decision",
    );
  });

  // Every way a document can be absent for good. `documentPending` stays set
  // on all of them, and reporting them `pending` would send a caller back for
  // something no fetch can land while hiding the metadata and citations the
  // row does carry.
  // Built from the one adapter that defers its documents, so each case below
  // changes exactly one thing and the reason it is terminal is that thing.
  const deferredSource = () => ({
    ...createReadDecisionResult().source,
    adapterKey: "sk-courts",
  });

  const terminal: Record<string, Record<string, unknown>> = {
    // cz-ns serves its documents with the listing, so there is no deferred
    // fetch to wait for.
    "a source that does not defer its documents": {},
    "a payload object storage refused": {
      documentReadFailed: true,
      source: deferredSource(),
    },
    "nothing at the publisher to fetch": {
      documentUrl: null,
      source: deferredSource(),
    },
  };

  for (const [name, state] of Object.entries(terminal)) {
    test(`read_case_law_decision reports ${name} as found without text`, async () => {
      const base = createReadDecisionResult();
      readGatedDecisionMock.mockResolvedValue({
        ...base,
        ...state,
        documentAst: null,
        documentPending: true,
        fulltext: null,
      });

      const payload = await readBatchIn(false, [DECISION_ID]);
      const entry = payload.items.at(0) ?? panic("Missing lookup entry");

      expect(entry.status).toBe("found");
      expect(entry.decision).not.toHaveProperty("text");
      expect(entry.decision?.textUnavailableReason).toContain("not available");
      // The point of not saying `pending`: what the row does carry is still
      // readable.
      expect(entry.decision?.caseNumber).toBe("29 Cdo 123/2024");
      expect(entry.decision?.citations).toMatchObject({ cites: { count: 1 } });
    });
  }

  test("read_case_law_decision keeps the licence reason apart from a missing document", async () => {
    // A licence that bars AI use of wording the corpus holds is a different
    // answer from a document it never had, and only one of them is worth a
    // retry. Neither field may claim the other's case.
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockResolvedValue({
      ...base,
      documentReadFailed: true,
      documentPending: true,
      // The completion check names the licence only for a text that is held.
      textWithheldReason: "source_licence",
      source: { ...base.source, adapterKey: "sk-courts" },
      aiUse: { text: false, publisherFields: false },
    });

    const payload = await readBatchIn(false, [DECISION_ID]);
    const entry = payload.items.at(0) ?? panic("Missing lookup entry");

    expect(entry.status).toBe("found");
    expect(entry.decision?.textWithheldReason).toContain("licence");
    expect(entry.decision?.textUnavailableReason).toBeUndefined();
  });

  // --- max_chars across a batch --------------------------------------------

  const THIRD_DECISION_ID = "00000000-0000-4000-8000-0000000d0004";

  // Distinct, position-revealing text per decision, so a window taken from
  // the wrong decision or at the wrong offset cannot pass for the right one.
  const decisionText = (label: string, length: number): string =>
    Array.from({ length }, (_, index) =>
      index % 50 === 0 ? label : String(index % 10),
    ).join("");

  const serveTexts = (texts: ReadonlyMap<string, string>) => {
    const base = createReadDecisionResult();
    readGatedDecisionMock.mockImplementation(
      async ({ locator }: { locator: { kind: "id"; id: string } }) => ({
        ...base,
        documentAst: null,
        fulltext: texts.get(locator.id) ?? panic(`No text for ${locator.id}`),
        id: locator.id,
      }),
    );
  };

  const windowsOf = (items: readonly ReadDecisionEntry[]) =>
    items.map(({ decision, decisionId }) => ({
      charCount: decision?.charCount,
      decisionId,
      pageCount: decision?.pageCount,
      text: decision?.text,
    }));

  test("read_case_law_decision applies max_chars to each decision of a batch on its own", async () => {
    const texts = new Map([
      [DECISION_ID, decisionText("A", 5000)],
      [SECOND_DECISION_ID, decisionText("B", 40)],
      [THIRD_DECISION_ID, decisionText("C", 6000)],
    ]);
    serveTexts(texts);
    const maxChars = 4000;

    const payload = await readDecisions({
      decision_ids: [DECISION_ID, SECOND_DECISION_ID, THIRD_DECISION_ID],
      max_chars: maxChars,
    });

    // The short decision's unused first-pass share moves to the still
    // truncated decisions in input order.
    expect(windowsOf(payload.items)).toEqual([
      {
        charCount: 5000,
        decisionId: DECISION_ID,
        pageCount: 1,
        text: texts.get(DECISION_ID),
      },
      {
        charCount: 40,
        decisionId: SECOND_DECISION_ID,
        pageCount: 1,
        text: texts.get(SECOND_DECISION_ID),
      },
      {
        charCount: 6000,
        decisionId: THIRD_DECISION_ID,
        pageCount: 1,
        text: texts.get(THIRD_DECISION_ID),
      },
    ]);

    // A single decision still treats max_chars as its page size.
    const second = await readDecisions({
      decision_ids: [THIRD_DECISION_ID],
      max_chars: maxChars,
      page: 2,
    });
    expect(second.items.at(0)?.decision?.text).toBe(
      texts.get(THIRD_DECISION_ID)?.slice(maxChars),
    );
  });

  test("read_case_law_decision trims a max_chars batch evenly to the call ceiling", async () => {
    const ids = Array.from(
      { length: 8 },
      (_, index) =>
        `00000000-0000-4000-8000-0000000d01${String(index).padStart(2, "0")}`,
    );
    const texts = new Map(
      ids.map((id, index) => [id, decisionText(String(index), 9000)]),
    );
    serveTexts(texts);
    const share = READ_DECISION_BATCH_MAX_TEXT_CHARS / ids.length;

    const payload = await readDecisions({
      decision_ids: ids,
      max_chars: MCP_CONTENT_MAX_CHARS,
    });

    // Eight full 8000-character pages would be 64000; each entry gets an even
    // share of the 40000 ceiling and pages at that share.
    expect(payload.items).toHaveLength(ids.length);
    for (const [index, item] of payload.items.entries()) {
      expect(item.decision).toMatchObject({
        text: texts.get(ids[index] ?? panic("Missing id"))?.slice(0, share),
        pageCount: Math.ceil(9000 / share),
      });
    }
    expect(
      payload.items.reduce(
        (sum, { decision }) => sum + (decision?.text?.length ?? 0),
        0,
      ),
    ).toBe(READ_DECISION_BATCH_MAX_TEXT_CHARS);
  });

  test("read_case_law_decision keeps a single id's max_chars window", async () => {
    const text = decisionText("A", 5000);
    serveTexts(new Map([[DECISION_ID, text]]));

    const payload = await readDecisions({
      decision_ids: [DECISION_ID],
      max_chars: 1200,
    });

    expect(payload.items).toHaveLength(1);
    expect(payload.items.at(0)).toMatchObject({
      decision: { charCount: 5000, text: text.slice(0, 1200), pageCount: 5 },
      status: "found",
    });
  });

  test("read_case_law_decision shares the default text budget across a batch without max_chars", async () => {
    const texts = new Map([
      [DECISION_ID, decisionText("A", MCP_CONTENT_MAX_CHARS)],
      [SECOND_DECISION_ID, decisionText("B", 40)],
    ]);
    serveTexts(texts);
    // The long decision cannot be completed by the short one's unused share,
    // so it keeps the even share and pages on that stable window.
    const evenShare = Math.floor(MCP_CONTENT_MAX_CHARS / 2);

    const payload = await readDecisions({
      decision_ids: [DECISION_ID, SECOND_DECISION_ID],
    });

    expect(payload.items.map(({ decision }) => decision)).toMatchObject([
      {
        text: texts.get(DECISION_ID)?.slice(0, evenShare),
        pageCount: Math.ceil(MCP_CONTENT_MAX_CHARS / evenShare),
      },
      { text: texts.get(SECOND_DECISION_ID), pageCount: 1 },
    ]);
  });

  test("fetch rejects documents outside the MCP workspace allowlist", async () => {
    const result = await handleMcpToolCall({
      args: { id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        accessibleWorkspaceIds: [WORKSPACE_ID],
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow({
            workspaceId: WORKSPACE_ID_2,
          }),
        ),
      }),
      toolName: "fetch",
    });

    expectErrorEnvelope(result, {
      code: "not_found",
      message: "Matter not found or not accessible",
    });
  });

  test("search_across_matters passes the MCP workspace allowlist to search", async () => {
    searchAcrossMattersExecute.mockResolvedValue({
      hits: [],
      totalCount: 0,
    });

    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
    });
    await handleMcpToolCall({
      args: { query: "share purchase" },
      context,
      toolName: "search_across_matters",
    });

    expect(searchProviderSearchMock).toHaveBeenCalledWith({
      limit: 10,
      organizationId: toSafeId<"organization">("org_1"),
      query: "share purchase",
      resultMode: "hits_and_total",
      workspaceIds: [
        toSafeId<"workspace">(WORKSPACE_ID),
        toSafeId<"workspace">(WORKSPACE_ID_3),
      ],
    });
  });

  test("search_across_matters rejects a malformed cursor instead of resetting to page 1", async () => {
    const result = await handleMcpToolCall({
      // Base64 of readable text: a cursor this surface could have issued, so
      // it reaches the decoder rather than being read as no cursor at all.
      args: { query: "share purchase", cursor: "bm90LWEtdmFsaWQtY3Vyc29y" },
      context: createContext(),
      toolName: "search_across_matters",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(searchProviderSearchMock).not.toHaveBeenCalled();
  });

  test("read_content_across_matters returns content from allowed workspaces", async () => {
    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
      scopedDb: createScopedDb([], createExtractedContentRow()),
    });
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    // The wire carries each renamed id under its earlier key as well.
    expect(parseToolPayload(result)).toEqual({
      charCount: "Full document text".length,
      documentId: "00000000-0000-4000-8000-0000000e0001",
      entityId: "00000000-0000-4000-8000-0000000e0001",
      kind: "document",
      name: "Share Purchase Agreement",
      missingText: null,
      text: "Full document text",
      truncated: false,
      nextCursor: null,
      matterId: WORKSPACE_ID,
      workspaceId: WORKSPACE_ID,
    });
  });

  test.each([
    {
      toolName: "read_content_across_matters",
      read: async (context: ReturnType<typeof createContext>) =>
        await handleMcpToolCall({
          args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
          context,
          toolName: "read_content_across_matters",
        }),
    },
    {
      toolName: "fetch",
      read: async (context: ReturnType<typeof createContext>) =>
        await handleMcpToolCall({
          args: { id: "00000000-0000-4000-8000-0000000e0001" },
          context,
          toolName: "fetch",
        }),
    },
  ])(
    "$toolName reads marked Word text in its accepted wording",
    async ({ read }) => {
      extractedWindowTextCache.clear();
      const stored = async (text: string) => {
        const result = await read(
          createContext({
            accessibleWorkspaceIds: [WORKSPACE_ID],
            scopedDb: createScopedDb(
              [],
              createExtractedContentRow({
                encrypted: await encryptContent(ORGANIZATION_ID, text),
              }),
            ),
          }),
        );
        extractedWindowTextCache.clear();
        return parseToolPayload(result);
      };

      expect(await stored(MARKED_DOCX_TEXT.stored)).toMatchObject({
        text: MARKED_DOCX_TEXT.accepted,
      });

      // The deletion closes past the first window of either tool.
      const struck = "struck clause ".repeat(2000);
      expect(
        await stored(
          `Kept. <review-delete author="A">${struck}</review-delete>End.`,
        ),
      ).toMatchObject({ text: "Kept. End." });
    },
  );

  test("MCP extracted continuation windows reuse decrypted text for 1x and 10x documents", async () => {
    for (const scale of [1, 10]) {
      extractedWindowTextCache.clear();
      const text = "Synthetic body. ".repeat(1100 * scale);
      const encrypted = await encryptContent(ORGANIZATION_ID, text);
      const context = createContext({
        accessibleWorkspaceIds: [WORKSPACE_ID],
        scopedDb: createScopedDb([], createExtractedContentRow({ encrypted })),
      });
      const read = async (cursor?: string) =>
        await runWithQueryCounter(async () => {
          const result = await handleMcpToolCall({
            args: {
              document_id: "00000000-0000-4000-8000-0000000e0001",
              ...(cursor === undefined ? {} : { cursor }),
            },
            context,
            toolName: "read_content_across_matters",
          });
          return { payload: parseToolPayload(result), work: currentReadWork() };
        });
      const first = await read();
      expect(first.work?.decryptedBytes).toBe(text.length);
      if (
        !isRecord(first.payload) ||
        typeof first.payload["nextCursor"] !== "string"
      ) {
        throw new Error("Expected continuation cursor for synthetic document");
      }
      const page = await read(first.payload["nextCursor"]);
      expect(page.work).toMatchObject({
        storageReadBytes: 0,
        decryptedBytes: 0,
        documentConversions: 0,
        cacheHits: 1,
      });
      expect(page.payload).toMatchObject({
        text: text.slice(8000, 16_000),
        truncated: true,
      });
    }
  });

  test("MCP DOCX continuation windows reuse converted text for 1x and 10x documents", async () => {
    for (const scale of [1, 10]) {
      const fileId = `window_file_${scale}`;
      const bytes = new Uint8Array(
        await makeDocxBytes("Synthetic body. ".repeat(1100 * scale)),
      );
      fake.put(envBase.S3_BUCKET, docxKey(fileId), bytes, DOCX_MIME_TYPE);
      const context = createContext({
        accessibleWorkspaceIds: [WORKSPACE_ID],
        scopedDb: createScopedDb([], createExtractedContentRow(), [
          {
            type: "file",
            id: fileId,
            fileName: "window.docx",
            mimeType: DOCX_MIME_TYPE,
          },
        ]),
      });
      const read = async (cursor?: string) =>
        await runWithQueryCounter(async () => {
          const result = await handleMcpToolCall({
            args: {
              document_id: "00000000-0000-4000-8000-0000000e0001",
              ...(cursor === undefined ? {} : { cursor }),
            },
            context,
            toolName: "read_content_across_matters",
          });
          return { payload: parseToolPayload(result), work: currentReadWork() };
        });
      const first = await read();
      expect(first.work?.storageReadBytes).toBe(bytes.byteLength);
      expect(first.work?.documentConversions).toBe(1);
      if (
        !isRecord(first.payload) ||
        typeof first.payload["nextCursor"] !== "string"
      ) {
        throw new Error("Expected continuation cursor for synthetic document");
      }
      const page = await read(first.payload["nextCursor"]);
      expect(page.work).toMatchObject({
        storageReadBytes: 0,
        documentConversions: 0,
        cacheHits: 1,
      });
      expect(page.payload).toMatchObject({ truncated: true });
    }
  });

  test("read_content_across_matters returns folio Markdown when the current version holds a DOCX file", async () => {
    await seedDocxFile("file_1");
    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
      scopedDb: createScopedDb([], createExtractedContentRow(), [
        {
          type: "file",
          id: "file_1",
          fileName: "agreement.docx",
          mimeType: DOCX_MIME_TYPE,
        },
      ]),
    });
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    const payload = parseToolPayload(result);
    expect(payload).toMatchObject({
      entityId: "00000000-0000-4000-8000-0000000e0001",
      kind: "document",
      name: "Share Purchase Agreement",
      workspaceId: WORKSPACE_ID,
    });
    if (!isRecord(payload) || typeof payload["text"] !== "string") {
      throw new Error("Expected payload.text to be a string");
    }
    const { text } = payload;
    // Headings and tables survive the conversion; the cached plaintext
    // extraction is not what gets served once markdown conversion succeeds.
    expect(text).toContain("# Agreement");
    expect(text).toContain("| Party | Role |");
    expect(text).toContain("| Acme s.r.o. | Seller |");
    expect(text).toContain("Signed below.");
    expect(text).not.toContain("Full document text");
    // The bytes came from the current version's own file key, not from any
    // other object the store happens to hold.
    expect(objectReadKeys()).toEqual([docxKey("file_1")]);
  });

  test("read_content_across_matters reads a fresh DOCX before asynchronous extraction exists", async () => {
    await seedDocxFile("file_1");
    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
      scopedDb: createScopedDb(
        [],
        null,
        [
          {
            type: "file",
            id: "file_1",
            fileName: "agreement.docx",
            mimeType: DOCX_MIME_TYPE,
          },
        ],
        {
          entityId: "00000000-0000-4000-8000-0000000e0001",
          kind: "document",
          name: "Fresh Agreement",
          workspaceId: WORKSPACE_ID,
        },
      ),
    });

    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    expect(parseToolPayload(result)).toMatchObject({
      entityId: "00000000-0000-4000-8000-0000000e0001",
      name: "Fresh Agreement",
      text: expect.stringContaining("# Agreement"),
    });
  });

  test("read_content_across_matters rejects cached text from a previous version", async () => {
    const stale = {
      ...createExtractedContentRow(),
      sourceEntityVersionId: "entity_version_old",
      sourceFieldId: "field_1",
      sourceFileId: "file_old",
      sourceSha256Hex: "a".repeat(64),
    };
    const context = createContext({
      scopedDb: createScopedDb([], stale, [
        {
          type: "file",
          id: "file_current",
          fileName: "agreement.pdf",
          mimeType: "application/pdf",
          sha256Hex: "b".repeat(64),
        },
      ]),
    });

    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    expectErrorEnvelope(result, {
      code: "conflict",
      message: "Current document content is not ready",
      hint: "Call read_document to inspect contentState and searchIndexState, then follow the returned action or retry when processing completes.",
      retryable: true,
    });
  });

  test("read_content_across_matters reads one current DOCX while extraction still names the previous version", async () => {
    await seedDocxFile("file_current");
    const stale = createExtractedContentRow({
      sourceEntityVersionId: "entity_version_old",
      sourceFieldId: "field_old",
      sourceFileId: "file_old",
      sourceSha256Hex: "a".repeat(64),
    });
    const context = createContext({
      scopedDb: createScopedDb([], stale, [
        {
          type: "file",
          id: "file_current",
          fileName: "replacement.docx",
          mimeType: DOCX_MIME_TYPE,
          sha256Hex: "b".repeat(64),
        },
      ]),
    });

    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    // The current file's markdown is served; the stale projection's plaintext
    // never reaches the payload.
    expect(parseToolPayload(result)).toMatchObject({
      text: expect.stringContaining("# Agreement"),
    });
    expect(parseToolPayload(result)).not.toMatchObject({
      text: expect.stringContaining(DEFAULT_EXTRACTED_TEXT),
    });
  });

  test("read_content_across_matters does not guess between current files while extraction names the previous version", async () => {
    const stale = createExtractedContentRow({
      sourceEntityVersionId: "entity_version_old",
      sourceFieldId: "field_old",
      sourceFileId: "file_old",
      sourceSha256Hex: "a".repeat(64),
    });
    const context = createContext({
      scopedDb: createScopedDb([], stale, [
        {
          type: "file",
          id: "file_primary",
          fileName: "primary.pdf",
          mimeType: "application/pdf",
          sha256Hex: "b".repeat(64),
        },
        {
          type: "file",
          id: "file_auxiliary",
          fileName: "auxiliary.docx",
          mimeType: DOCX_MIME_TYPE,
          sha256Hex: "c".repeat(64),
        },
      ]),
    });

    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    expectErrorEnvelope(result, {
      code: "conflict",
      message: "Current document content is not ready",
      hint: "Call read_document to inspect contentState and searchIndexState, then follow the returned action or retry when processing completes.",
      retryable: true,
    });
    // Neither candidate DOCX is read: the tool refuses rather than picking one.
    expect(objectReadKeys()).toEqual([]);
  });

  test("read_content_across_matters rejects legacy text after a version rollback", async () => {
    const context = createContext({
      scopedDb: createScopedDb(
        [],
        createExtractedContentRow(),
        [
          {
            type: "file",
            id: "file_current",
            fileName: "promoted-version.pdf",
            mimeType: "application/pdf",
          },
        ],
        {
          entityId: "00000000-0000-4000-8000-0000000e0001",
          kind: "document",
          name: "Promoted Version",
          workspaceId: WORKSPACE_ID,
        },
        { latestVersionId: "entity_version_deleted_newer" },
      ),
    });

    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    expectErrorEnvelope(result, {
      code: "conflict",
      message: "Current document content is not ready",
      hint: "Call read_document to inspect contentState and searchIndexState, then follow the returned action or retry when processing completes.",
      retryable: true,
    });
  });

  test("read_content_across_matters selects the SAME file the extraction pipeline indexed, not just any DOCX field", async () => {
    // The persisted source is a non-DOCX system document; an auxiliary field
    // happens to hold a DOCX. The markdown branch must not scan for another
    // DOCX and return a different document than the plaintext projection.
    // The auxiliary DOCX is seeded, so reading it would succeed: the tool
    // leaves it alone by choice, not because the store lacks it.
    await seedDocxFile("file_auxiliary");
    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
      scopedDb: createScopedDb(
        [],
        createExtractedContentRow({
          sourceEntityVersionId: "entity_version_1",
          sourceFieldId: "field_1",
          sourceFileId: "file_system",
          sourceSha256Hex: "a".repeat(64),
        }),
        [
          {
            type: "file",
            id: "file_system",
            fileName: "agreement.pdf",
            mimeType: "application/pdf",
            sha256Hex: "a".repeat(64),
          },
          {
            type: "file",
            id: "file_auxiliary",
            fileName: "exhibit.docx",
            mimeType: DOCX_MIME_TYPE,
          },
        ],
      ),
    });
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    const payload = parseToolPayload(result);
    // Falls back to the cached plaintext of the SYSTEM file, never the
    // auxiliary DOCX's converted markdown.
    expect(payload).toMatchObject({ text: "Full document text" });
    if (!isRecord(payload) || typeof payload["text"] !== "string") {
      throw new Error("Expected payload.text to be a string");
    }
    expect(payload["text"]).not.toContain("# Agreement");
    expect(objectReadKeys()).toEqual([]);
  });

  test("read_content_across_matters follows a persisted non-first DOCX source", async () => {
    await seedDocxFile("file_selected");
    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
      scopedDb: createScopedDb(
        [],
        createExtractedContentRow({
          sourceEntityVersionId: "entity_version_1",
          sourceFieldId: "field_2",
          sourceFileId: "file_selected",
          sourceSha256Hex: "b".repeat(64),
        }),
        [
          {
            type: "file",
            id: "file_sibling",
            fileName: "sibling.pdf",
            mimeType: "application/pdf",
            sha256Hex: "a".repeat(64),
          },
          {
            type: "file",
            id: "file_selected",
            fileName: "selected.docx",
            mimeType: DOCX_MIME_TYPE,
            sha256Hex: "b".repeat(64),
          },
        ],
      ),
    });

    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    expect(parseToolPayload(result)).toMatchObject({
      text: expect.stringContaining("# Agreement"),
    });
    // The persisted source field selects the second file, not the first.
    expect(objectReadKeys()).toEqual([docxKey("file_selected")]);
  });

  test("read_content_across_matters falls back to plaintext when docx-to-markdown conversion fails", async () => {
    // The object exists; the store rejects the read.
    await seedDocxFile("file_1");
    fake.failNext({ method: "GET", code: "InternalError", status: 500 });
    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
      scopedDb: createScopedDb([], createExtractedContentRow(), [
        {
          type: "file",
          id: "file_1",
          fileName: "agreement.docx",
          mimeType: DOCX_MIME_TYPE,
        },
      ]),
    });
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    expect(parseToolPayload(result)).toMatchObject({
      text: "Full document text",
    });
  });

  test("read_content_across_matters returns a retryable error instead of switching representation when a paginated DOCX conversion fails", async () => {
    await seedDocxFile("file_1");
    fake.failNext({ method: "GET", code: "InternalError", status: 500 });
    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
      scopedDb: createScopedDb([], createExtractedContentRow(), [
        {
          type: "file",
          id: "file_1",
          fileName: "agreement.docx",
          mimeType: DOCX_MIME_TYPE,
        },
      ]),
    });

    // Simulates a client mid-pagination: a cursor already encodes an offset
    // into whatever representation the (unseen) first read served. This
    // call's conversion attempt fails; the tool must not guess by silently
    // falling back to plaintext, which could be a different length/content
    // than the Markdown the cursor was computed against (skipped/duplicated
    // content).
    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0001",
        cursor: encodePaginationCursor([5]),
      },
      context,
      toolName: "read_content_across_matters",
    });

    expectErrorEnvelope(result, {
      code: "internal_error",
      message:
        "Could not continue reading this document's Markdown conversion.",
      hint: "Retry the request with the same cursor.",
      retryable: true,
    });
  });

  test("read_content_across_matters treats a DOCX conversion timeout the same as any other conversion failure", async () => {
    withTimeoutMock.mockImplementationOnce(async () => {
      throw new TimeoutError({
        message: "docx-to-markdown timed out",
        label: "read_content_across_matters:docx-to-markdown",
        timeoutMs: 30_000,
      });
    });
    const context = createContext({
      accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_3],
      scopedDb: createScopedDb([], createExtractedContentRow(), [
        {
          type: "file",
          id: "file_1",
          fileName: "agreement.docx",
          mimeType: DOCX_MIME_TYPE,
        },
      ]),
    });

    // First read: a timeout is funneled through the exact same
    // `Result.tryPromise` catch as any other conversion failure, so it
    // still falls back to the cached plaintext rather than hanging or
    // erroring the whole request.
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context,
      toolName: "read_content_across_matters",
    });

    expect(parseToolPayload(result)).toMatchObject({
      text: "Full document text",
    });
    expect(withTimeoutMock).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ timeoutMs: expect.any(Number) }), // timeout: asserted call argument, not a deadline
    );
  });

  test("search anonymizes titles in anonymized mode", async () => {
    searchAcrossMattersExecute.mockResolvedValue({
      hits: [
        {
          entityId: "00000000-0000-4000-8000-0000000e0001",
          workspaceId: WORKSPACE_ID,
          name: "John Smith SPA",
        },
      ],
    });
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["[PERSON_1] SPA"],
      }),
    );

    const result = await handleMcpToolCall({
      args: { query: "john smith" },
      context: createContext({
        scopedDb: createScopedDb([
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            fieldId: "field_1",
            workspaceId: WORKSPACE_ID,
          },
        ]),
      }),
      mode: "anonymized",
      toolName: "search",
    });

    expect(parseToolPayload(result)).toEqual({
      nextCursor: null,
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      results: [
        {
          id: "00000000-0000-4000-8000-0000000e0001",
          title: "[PERSON_1] SPA",
          url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
        },
      ],
    });
    const anonymizeInput: { catalogs?: unknown } | undefined =
      anonymizeTextFieldsMock.mock.calls.at(-1)?.[0];
    expect(anonymizeInput).toMatchObject({
      fields: ["John Smith SPA"],
      organizationId: toSafeId<"organization">("org_1"),
      workspaceId: WORKSPACE_ID,
    });
    // The egress pipeline resolves both catalogs for the workspaces its
    // payload names and hands them over pre-resolved, so the redactor holds
    // no database handle and issues no read of its own.
    expect(anonymizeInput?.catalogs).toEqual({
      type: "preloaded",
      excludedCanonicals: [],
      gazetteerEntries: [],
    });
    expect(loadGazetteerByWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(loadGazetteerByWorkspaceMock.mock.calls.at(0)?.[0]).toMatchObject({
      workspaceIds: [WORKSPACE_ID],
    });
  });

  test("search batches anonymized titles by workspace", async () => {
    searchAcrossMattersExecute.mockResolvedValue({
      hits: [
        {
          entityId: "00000000-0000-4000-8000-0000000e0001",
          workspaceId: WORKSPACE_ID,
          name: "John Smith SPA",
        },
        {
          entityId: "00000000-0000-4000-8000-0000000e0002",
          workspaceId: WORKSPACE_ID,
          name: "Jane Doe NDA",
        },
      ],
    });
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 2,
        fields: ["[PERSON_1] SPA", "[PERSON_2] NDA"],
      }),
    );

    const result = await handleMcpToolCall({
      args: { query: "agreement" },
      context: createContext({
        scopedDb: createScopedDb([
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            fieldId: "field_1",
            workspaceId: WORKSPACE_ID,
          },
          {
            entityId: "00000000-0000-4000-8000-0000000e0002",
            fieldId: "field_2",
            workspaceId: WORKSPACE_ID,
          },
        ]),
      }),
      mode: "anonymized",
      toolName: "search",
    });

    expect(parseToolPayload(result)).toEqual({
      nextCursor: null,
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      results: [
        {
          id: "00000000-0000-4000-8000-0000000e0001",
          title: "[PERSON_1] SPA",
          url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
        },
        {
          id: "00000000-0000-4000-8000-0000000e0002",
          title: "[PERSON_2] NDA",
          url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0002&field=field_2`,
        },
      ],
    });
    expect(anonymizeTextFieldsMock).toHaveBeenCalledTimes(1);
    expect(anonymizeTextFieldsMock.mock.calls.at(0)?.[0]).toMatchObject({
      fields: ["John Smith SPA", "Jane Doe NDA"],
      workspaceId: WORKSPACE_ID,
    });
  });

  test("search preserves empty anonymized output instead of leaking the original title", async () => {
    searchAcrossMattersExecute.mockResolvedValue({
      hits: [
        {
          entityId: "00000000-0000-4000-8000-0000000e0001",
          workspaceId: WORKSPACE_ID,
          name: "John Smith",
        },
      ],
    });
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: [""],
      }),
    );

    const result = await handleMcpToolCall({
      args: { query: "john smith" },
      context: createContext({
        scopedDb: createScopedDb([
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            fieldId: "field_1",
            workspaceId: WORKSPACE_ID,
          },
        ]),
      }),
      mode: "anonymized",
      toolName: "search",
    });

    expect(parseToolPayload(result)).toEqual({
      nextCursor: null,
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      results: [
        {
          id: "00000000-0000-4000-8000-0000000e0001",
          title: "",
          url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
        },
      ],
    });
  });

  test("search uses a generic placeholder when anonymized fields are unexpectedly missing", async () => {
    searchAcrossMattersExecute.mockResolvedValue({
      hits: [
        {
          entityId: "00000000-0000-4000-8000-0000000e0001",
          workspaceId: WORKSPACE_ID,
          name: "John Smith",
        },
      ],
    });
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: [],
      }),
    );

    const result = await handleMcpToolCall({
      args: { query: "john smith" },
      context: createContext({
        scopedDb: createScopedDb([
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            fieldId: "field_1",
            workspaceId: WORKSPACE_ID,
          },
        ]),
      }),
      mode: "anonymized",
      toolName: "search",
    });

    expect(parseToolPayload(result)).toEqual({
      nextCursor: null,
      paginationOutcome: SEARCH_PAGINATION_COMPLETE,
      results: [
        {
          id: "00000000-0000-4000-8000-0000000e0001",
          title: "[REDACTED]",
          url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
        },
      ],
    });
  });

  test("fetch anonymizes title and text in anonymized mode", async () => {
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 2,
        fields: ["[PERSON_1] SPA", "[PERSON_1] signed the agreement"],
      }),
    );

    const result = await handleMcpToolCall({
      args: { id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow({
            encrypted: await encryptContent(
              ORGANIZATION_ID,
              "John Smith signed the agreement",
            ),
            name: "John Smith SPA",
          }),
        ),
      }),
      mode: "anonymized",
      toolName: "fetch",
    });

    expect(parseToolPayload(result)).toEqual({
      id: "00000000-0000-4000-8000-0000000e0001",
      title: "[PERSON_1] SPA",
      text: "[PERSON_1] signed the agreement",
      url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
      nextCursor: null,
      metadata: {
        kind: "document",
        anonymized: true,
        anonymizedEntityCount: 2,
        charCount: "[PERSON_1] signed the agreement".length,
        missingText: null,
        source: "stella",
        truncated: false,
        workspaceId: WORKSPACE_ID,
      },
    });
  });

  test("fetch preserves empty anonymized output instead of leaking original content", async () => {
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["", ""],
      }),
    );

    const result = await handleMcpToolCall({
      args: { id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow({
            charCount: 42,
            encrypted: await encryptContent(ORGANIZATION_ID, "John Smith"),
            name: "John Smith",
          }),
        ),
      }),
      mode: "anonymized",
      toolName: "fetch",
    });

    expect(parseToolPayload(result)).toEqual({
      id: "00000000-0000-4000-8000-0000000e0001",
      title: "",
      text: "",
      url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
      nextCursor: null,
      metadata: {
        kind: "document",
        anonymized: true,
        anonymizedEntityCount: 1,
        charCount: 0,
        missingText: null,
        source: "stella",
        truncated: false,
        workspaceId: WORKSPACE_ID,
      },
    });
  });

  test("fetch uses generic placeholders when anonymized fields are unexpectedly missing", async () => {
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: [],
      }),
    );

    const result = await handleMcpToolCall({
      args: { id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow({
            charCount: 42,
            encrypted: await encryptContent(ORGANIZATION_ID, "John Smith"),
            name: "John Smith",
          }),
        ),
      }),
      mode: "anonymized",
      toolName: "fetch",
    });

    expect(parseToolPayload(result)).toEqual({
      id: "00000000-0000-4000-8000-0000000e0001",
      title: "[REDACTED]",
      text: "[REDACTED]",
      url: `${APP_BASE_URL}/workspaces/${WORKSPACE_ID}/all/pdf?entity=00000000-0000-4000-8000-0000000e0001&field=field_1`,
      nextCursor: null,
      metadata: {
        kind: "document",
        anonymized: true,
        anonymizedEntityCount: 1,
        charCount: "[REDACTED]".length,
        missingText: null,
        source: "stella",
        truncated: false,
        workspaceId: WORKSPACE_ID,
      },
    });
  });

  test("tool failures return a generic MCP error and capture the original exception", async () => {
    searchAcrossMattersExecute.mockRejectedValue(new Error("database timeout"));

    const result = await handleMcpToolCall({
      args: { query: "share purchase" },
      context: createContext(),
      toolName: "search",
    });

    expectErrorEnvelope(result, {
      code: "internal_error",
      message: "Tool execution failed",
      hint: "This is a server-side failure; changing the arguments will not fix it. Tell the human this step failed on the server, then continue without it. If this looks like a stella bug, draft a report with prepare_feedback, then send it with submit_feedback once the human approves.",
    });
    // The message stays out of the event by design; the class, tool, and
    // source are what identify the failure.
    expect(
      analytics.exceptions().map((event) => event.properties),
    ).toMatchObject([
      { "error.class": "Error", source: "mcp", toolName: "search" },
    ]);
    expect(JSON.stringify(analytics.exceptions())).not.toContain(
      "database timeout",
    );
  });

  // Document tools share resolveEntityWorkspace, which confines them to the
  // document/folder kinds list_documents surfaces. An entity ID that names a
  // task/message/link (kinds hidden from list_documents) must be rejected, not
  // acted on, even though the caller can read that workspace.
  const createEntityKindScopedDb =
    (kind: string): AuthorizedMcpRequestContext["scopedDb"] =>
    async (callback) =>
      await callback(
        transactionDouble({
          query: {
            entities: {
              findFirst: async () => ({
                kind,
                name: "Weekly sync",
                workspaceId: WORKSPACE_ID,
              }),
            },
          },
        }),
      );

  test("read_document rejects an entity that is not a document or folder", async () => {
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e7a5c" },
      context: createContext({ scopedDb: createEntityKindScopedDb("task") }),
      toolName: "read_document",
    });

    expect(result).toEqual({
      content: [{ type: "text", text: "Not a document or folder entity" }],
      isError: true,
    });
  });

  test("read_document answers to its deprecated id name, to both names when they agree, and to neither", async () => {
    const id = "00000000-0000-4000-8000-0000000e7a5c";
    const call = async (args: Record<string, unknown>) =>
      await handleMcpToolCall({
        args,
        context: createContext({ scopedDb: createEntityKindScopedDb("task") }),
        toolName: uncheckedMcpToolName(
          "read_document",
          "sends the deprecated entity_id alone, beside document_id, and beside a null document_id",
        ),
      });
    // The handler is reached, under the current name, in all three.
    const reached = {
      content: [
        { type: "text" as const, text: "Not a document or folder entity" },
      ],
      isError: true,
    };
    expect(await call({ document_id: id })).toEqual(reached);
    expect(await call({ entity_id: id })).toEqual(reached);
    expect(await call({ entity_id: id, document_id: id })).toEqual(reached);

    const disagreeing = await call({
      entity_id: id,
      document_id: "00000000-0000-4000-8000-0000000e7a5d",
    });
    expect(disagreeing.isError).toBe(true);
    expect(JSON.stringify(disagreeing.content)).toContain(
      "entity_id is a deprecated alias of document_id and the two disagree",
    );

    // The listing requires neither name; the call still needs one.
    const neither = await call({});
    expect(neither.isError).toBe(true);
    expect(JSON.stringify(neither.content)).toContain("document_id");

    // A client that fills every declared input sends the unused name empty.
    expect(await call({ document_id: id, entity_id: null })).toEqual(reached);
    expect(await call({ document_id: null, entity_id: id })).toEqual(reached);
  });

  test("list_audit_log reads its range under the deprecated bound names", async () => {
    const call = async (args: Record<string, unknown>) =>
      await handleMcpToolCall({
        mode: "advanced",
        args,
        context: createContext(),
        toolName: uncheckedMcpToolName(
          "list_audit_log",
          "sends the deprecated range bound names",
        ),
      });
    const auditRowId = "00000000-0000-4000-8000-00000000a0d1";
    // The stub database answers any predicate, so the range is read where
    // the handler hands it to the backing read, which serves one row.
    const backingRead = spyOn(auditLogQuery, "queryAuditLogPage");
    backingRead.mockImplementation(
      // The read it stands in for is a generator.
      async function* () {
        return Result.ok({
          items: [
            {
              id: toSafeId<"auditLog">(auditRowId),
              createdAt: new Date("2026-01-15T10:00:00.000Z"),
              createdAtCursor: "2026-01-15T10:00:00.000000Z",
              userId: toSafeId<"user">("user"),
              performerType: "user" as const,
              actor: "Workspace member",
              action: "update",
              resourceType: "mystery",
              resourceId: "resource",
              resource: {
                kind: "unknown" as const,
                rawKind: "mystery",
                id: "resource",
                name: null,
                available: false as const,
              },
              changes: null,
              changesStatus: "unrecognized_resource" as const,
            },
          ],
          limit: 50,
          nextCursor: null,
        });
      },
    );
    try {
      const listed = await call({
        date_from: "2026-01-01",
        date_to: "2026-01-31",
      });
      expect(listed.isError).not.toBe(true);
      expect(parseToolPayload(listed)).toMatchObject({
        items: [{ id: auditRowId }],
      });
      const legacy = await call({ from: "2026-01-01", to: "2026-01-31" });
      expect(legacy.isError).not.toBe(true);
      expect(parseToolPayload(legacy)).toEqual(parseToolPayload(listed));

      // A date-only bound covers its whole UTC day, under either name.
      expect(
        backingRead.mock.calls.map(([read]) => ({
          from: read.query.from,
          to: read.query.to,
        })),
      ).toEqual([
        { from: "2026-01-01T00:00:00.000Z", to: "2026-01-31T23:59:59.999Z" },
        { from: "2026-01-01T00:00:00.000Z", to: "2026-01-31T23:59:59.999Z" },
      ]);

      // A bound that is no date is refused under the deprecated name exactly
      // as under the current one, before any read.
      const refused = await call({ date_from: "yesterday" });
      expect(validationEnvelope(refused)["code"]).toBe("validation_error");
      expect(await call({ from: "yesterday" })).toEqual(refused);
      expect(backingRead.mock.calls).toHaveLength(2);
    } finally {
      backingRead.mockRestore();
    }
  });

  test("two names that disagree are refused only where the caller may see the tool", async () => {
    const disagreeing = {
      document_id: "00000000-0000-4000-8000-0000000e0001",
      entity_id: "00000000-0000-4000-8000-0000000e0002",
    };
    const agreeing = { document_id: disagreeing.document_id };

    // A caller without the scope gets the refusal it gets for any arguments.
    const withoutScope = async (args: Record<string, unknown>) =>
      await handleMcpToolCall({
        mode: "advanced",
        args,
        context: {
          ...createContext(),
          grantedScopes: [],
          memberRole: "intern",
        },
        toolName: uncheckedMcpToolName(
          "delete_document",
          "sends document_id and the deprecated entity_id, which disagree",
        ),
      });
    const refused = await withoutScope(agreeing);
    expect(JSON.stringify(refused.content)).toMatch(
      /missing_scope|permission_denied/u,
    );
    expect(await withoutScope(disagreeing)).toEqual(refused);

    // A tool the deployment has switched off answers as switched off.
    await withBillingFlags(
      { featureTimeBilling: false, featureUsage: true, localDevOpen: false },
      async () => {
        const result = await handleMcpToolCall({
          args: { matter_id: WORKSPACE_ID, ...disagreeing },
          context: createBillingContext({
            recordAuditEvent: createRecordAuditEventMock(),
          }),
          toolName: uncheckedMcpToolName(
            "save_time_entry",
            "sends matter_id and document_id with a disagreeing entity_id, a key the schema lacks, to a switched-off tool",
          ),
        });
        expectErrorEnvelope(result, {
          code: "feature_disabled",
          message: "This feature is not enabled on this deployment",
          hint: featureDisabledHint("FEATURE_TIME_BILLING"),
        });
      },
    );
  });

  test("save_document (update branch) rejects an entity that is not a document or folder", async () => {
    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0e5a",
        name: "Renamed",
      },
      context: createContext({ scopedDb: createEntityKindScopedDb("message") }),
      toolName: "save_document",
    });

    expect(result).toEqual({
      content: [{ type: "text", text: "Not a document or folder entity" }],
      isError: true,
    });
  });

  // Cross-field shape rules live in the tool schemas (v.partialCheck), so an
  // invalid combination fails at parse time before any workspace/DB access; the
  // partial_check message is surfaced instead of the generic shape hint.

  test("list_documents rejects flat mode combined with parent_id", async () => {
    const result = await handleMcpToolCall({
      args: {
        matter_id: WORKSPACE_ID,
        mode: "flat",
        parent_id: FOLDER_ENTITY_ID,
      },
      context: createContext(),
      toolName: "list_documents",
    });

    expectValidationMessage(
      result,
      "Conflict: `parent_id` (parent_id requires mode 'children').",
    );
  });

  test("list_documents surfaces a field-level issue with a dot-path", async () => {
    const result = await handleMcpToolCall({
      // matter_id must be a string; a number fails the field validator, so the
      // envelope carries a structured issue pinpointing the offending field.
      args: { matter_id: 123 },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "list_documents",
        "sends matter_id as a number",
      ),
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "matter_id",
        message: expect.any(String),
        reason: "unrecognized",
      },
    ]);
  });

  test("read_document rejects compare_with_version_id without version_id", async () => {
    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0001",
        compare_with_version_id: BASE_VERSION_ID,
      },
      context: createContext(),
      toolName: "read_document",
    });

    expectValidationMessage(
      result,
      "Conflict: `compare_with_version_id` (compare_with_version_id requires version_id (the target version)).",
    );
  });

  test("read_document reports direct DOCX readability separately from pending search indexing", async () => {
    const currentDocx = {
      encrypted: false,
      fileName: "agreement.docx",
      id: "file_1",
      mimeType: DOCX_MIME_TYPE,
      pdfFileId: null,
      sha256Hex: "a".repeat(64),
      sizeBytes: 128,
      type: "file",
      version: 1,
    };
    const documentId = "00000000-0000-4000-8000-0000000e0001";
    const readContext = () =>
      createContext({
        scopedDb: createScopedDb([], null, [currentDocx], {
          entityId: documentId,
          kind: "document",
          name: "Fresh Agreement",
          workspaceId: WORKSPACE_ID,
        }),
      });
    const read = async (args: McpToolCallInput<"read_document">) =>
      await handleMcpToolCall({
        args,
        context: readContext(),
        toolName: "read_document",
      });
    const result = await read({ document_id: documentId });

    expect(result.isError).not.toBe(true);
    expect(parseToolPayload(result)).toMatchObject({
      contentState: {
        status: "ready",
        source: "direct_docx",
        sourceVersionId: "entity_version_1",
      },
      searchIndexState: {
        status: "pending",
        sourceVersionId: "entity_version_1",
      },
    });

    // The document is read under its deprecated id name, and under both
    // names when they agree.
    for (const args of [
      { entity_id: documentId },
      { entity_id: documentId, document_id: documentId },
    ]) {
      const legacy = await handleMcpToolCall({
        args,
        context: readContext(),
        toolName: uncheckedMcpToolName(
          "read_document",
          "sends the deprecated entity_id, alone and beside an agreeing document_id",
        ),
      });
      expect(legacy.isError).not.toBe(true);
      expect(parseToolPayload(legacy)).toEqual(parseToolPayload(result));
    }
  });

  test("read_document reports an encrypted Office file exactly like an encrypted PDF", async () => {
    const payloads: unknown[] = [];
    for (const mimeType of [
      PDF_MIME_TYPE,
      DOCX_MIME_TYPE,
      XLSX_MIME_TYPE,
      PPTX_MIME_TYPE,
    ]) {
      const result = await handleMcpToolCall({
        args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
        context: createContext({
          scopedDb: createScopedDb(
            [],
            null,
            [
              {
                encrypted: true,
                fileName: "locked",
                id: "file_1",
                mimeType,
                pdfFileId: null,
                sha256Hex: "a".repeat(64),
                sizeBytes: 128,
                type: "file",
                version: 1,
              },
            ],
            {
              entityId: "00000000-0000-4000-8000-0000000e0001",
              kind: "document",
              name: "Locked Agreement",
              workspaceId: WORKSPACE_ID,
            },
          ),
        }),
        toolName: "read_document",
      });
      payloads.push(parseToolPayload(result));
    }

    expect(payloads).toEqual(
      Array.from(
        { length: 4 },
        () =>
          expect.objectContaining({
            contentState: {
              status: "unsupported",
              sourceVersionId: "entity_version_1",
              reason: "Encrypted document content cannot be extracted.",
            },
          }) as unknown,
      ),
    );
  });

  test.each([
    [
      "scheduled for another attempt",
      new Date("2026-01-02T00:05:00.000Z"),
      true,
    ],
    ["failed for good", null, false],
  ] as const)(
    "read_document does not advertise a DOCX source %s as readable",
    async (_label, nextAttemptAt, retryable) => {
      const sha256Hex = "a".repeat(64);
      const currentDocx = {
        encrypted: false,
        fileName: "corrupt.docx",
        id: "file_1",
        mimeType: DOCX_MIME_TYPE,
        pdfFileId: null,
        sha256Hex,
        sizeBytes: 128,
        type: "file",
        version: 1,
      };
      const result = await handleMcpToolCall({
        args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
        context: createContext({
          scopedDb: createScopedDb(
            [],
            null,
            [currentDocx],
            {
              entityId: "00000000-0000-4000-8000-0000000e0001",
              kind: "document",
              name: "Corrupt Agreement",
              workspaceId: WORKSPACE_ID,
            },
            {
              runs: [
                {
                  attemptCount: 1,
                  errorCode:
                    nextAttemptAt === null
                      ? "parser_failed"
                      : "processing_failed",
                  finishedAt: new Date("2026-01-02T00:00:00.000Z"),
                  id: "run_native",
                  kind: "native-extraction",
                  nextAttemptAt,
                  sourceFileId: "file_1",
                  sourceSha256Hex: sha256Hex,
                  status: "failed",
                },
              ],
            },
          ),
        }),
        toolName: "read_document",
      });

      expect(parseToolPayload(result)).toMatchObject({
        contentState: {
          status: "failed",
          processingKind: "document-processing",
          runId: "run_native",
          errorCode: "document_processing_failed",
          retryable,
        },
      });
    },
  );

  test("read_document returns the exact manual OCR action for an extension-resolved PDF when automatic OCR is off", async () => {
    const textlessProjection = createExtractedContentRow({ charCount: 0 });
    const currentPdf = {
      encrypted: false,
      fileName: "scan.pdf",
      id: "file_1",
      mimeType: "application/octet-stream",
      pdfFileId: null,
      sha256Hex: "a".repeat(64),
      sizeBytes: 128,
      type: "file",
      version: 1,
    };
    const result = await handleMcpToolCall({
      mode: "advanced",
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: {
        ...createContext({
          scopedDb: createScopedDb([], textlessProjection, [currentPdf]),
        }),
        grantedScopes: ["stella:read", "stella:matters_write"],
        request: new Request("https://example.test/mcp/advanced"),
      },
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      contentState: {
        status: "requires_processing",
        sourceVersionId: "entity_version_1",
        remediation: {
          type: "action",
          tool: "write_capability",
          arguments: {
            capability: "entities.ocr.create",
            input: {
              params: {
                matterId: WORKSPACE_ID,
                entityId: "00000000-0000-4000-8000-0000000e0001",
              },
              body: { fieldId: "field_1" },
            },
          },
        },
      },
    });
  });

  test("read_document derives state and remediation from the persisted non-first source", async () => {
    const sourceSha256Hex = "b".repeat(64);
    const result = await handleMcpToolCall({
      mode: "advanced",
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: {
        ...createContext({
          scopedDb: createScopedDb(
            [],
            createExtractedContentRow({
              charCount: 0,
              sourceEntityVersionId: "entity_version_1",
              sourceFieldId: "field_2",
              sourceFileId: "file_source",
              sourceSha256Hex,
            }),
            [
              {
                encrypted: false,
                fileName: "sibling.docx",
                id: "file_sibling",
                mimeType: DOCX_MIME_TYPE,
                pdfFileId: null,
                sha256Hex: "a".repeat(64),
                sizeBytes: 128,
                type: "file",
                version: 1,
              },
              {
                encrypted: false,
                fileName: "source.pdf",
                id: "file_source",
                mimeType: "application/pdf",
                pdfFileId: null,
                sha256Hex: sourceSha256Hex,
                sizeBytes: 128,
                type: "file",
                version: 1,
              },
            ],
          ),
        }),
        grantedScopes: ["stella:read", "stella:matters_write"],
        request: new Request("https://example.test/mcp/advanced"),
      },
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      contentState: {
        status: "requires_processing",
        remediation: {
          type: "action",
          arguments: {
            input: { body: { fieldId: "field_2" } },
          },
        },
      },
    });
  });

  test.each([
    {
      mode: "advanced" as const,
      label: "missing matter-write scope",
      memberRole: "owner" as const,
      grantedScopes: ["stella:read"],
    },
    {
      mode: "advanced" as const,
      label: "missing entity permission",
      memberRole: "intern" as const,
      grantedScopes: ["stella:read", "stella:matters_write"],
    },
    {
      mode: "default" as const,
      label: "default surface with full permissions",
      memberRole: "owner" as const,
      grantedScopes: ["stella:read", "stella:matters_write"],
    },
  ])(
    "read_document returns an OCR escalation for a caller $label",
    async ({ grantedScopes, memberRole, mode }) => {
      const textlessProjection = createExtractedContentRow({ charCount: 0 });
      const currentPdf = {
        encrypted: false,
        fileName: "scan.pdf",
        id: "file_1",
        mimeType: "application/pdf",
        pdfFileId: null,
        sha256Hex: "a".repeat(64),
        sizeBytes: 128,
        type: "file",
        version: 1,
      };
      const context = createContext({
        scopedDb: createScopedDb([], textlessProjection, [currentPdf]),
      });
      const result = await handleMcpToolCall({
        mode,
        args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
        context: {
          ...context,
          grantedScopes,
          memberRole,
          request: new Request(
            `https://example.test${getMcpResourceModeConfig(mode).httpPath}`,
          ),
        },
        toolName: "read_document",
      });

      expect(parseToolPayload(result)).toMatchObject({
        contentState: {
          status: "requires_processing",
          sourceVersionId: "entity_version_1",
          remediation: {
            type: "escalation",
            requiredScope: "stella:matters_write",
            requiredPermission: "entity:update",
          },
        },
      });
    },
  );

  test("read_document returns an OCR escalation to internal chat", async () => {
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow({ charCount: 0 }),
          [
            {
              encrypted: false,
              fileName: "scan.pdf",
              id: "file_1",
              mimeType: PDF_MIME_TYPE,
              pdfFileId: null,
              sha256Hex: "a".repeat(64),
              sizeBytes: 128,
              type: "file",
              version: 1,
            },
          ],
        ),
      }),
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      contentState: {
        status: "requires_processing",
        remediation: { type: "escalation" },
      },
    });
  });

  test.each([
    ["with a replay scheduled", 2, new Date("2026-01-02T00:05:00.000Z"), true],
    ["with a replay due but unscheduled", 2, null, true],
    ["for good", 5, null, false],
  ] as const)(
    "read_document keeps extracted OCR content ready when only indexing failed %s",
    async (_label, attemptCount, nextAttemptAt, retryable) => {
      const sha256Hex = "a".repeat(64);
      const currentPdf = {
        encrypted: false,
        fileName: "scan.pdf",
        id: "file_1",
        mimeType: "application/pdf",
        pdfFileId: null,
        sha256Hex,
        sizeBytes: 128,
        type: "file",
        version: 1,
      };
      const result = await handleMcpToolCall({
        args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
        context: {
          ...createContext({
            scopedDb: createScopedDb(
              [],
              createExtractedContentRow(),
              [currentPdf],
              {
                entityId: "00000000-0000-4000-8000-0000000e0001",
                kind: "document",
                name: "Scan",
                workspaceId: WORKSPACE_ID,
              },
              {
                runs: [
                  {
                    attemptCount,
                    errorCode: "search_index_failed",
                    finishedAt: null,
                    id: "run_ocr",
                    kind: "ocr",
                    nextAttemptAt,
                    sourceFileId: "file_1",
                    sourceSha256Hex: sha256Hex,
                    status: "failed",
                  },
                ],
              },
            ),
          }),
          grantedScopes: ["stella:read", "stella:matters_write"],
          request: new Request("https://example.test/mcp"),
        },
        toolName: "read_document",
      });

      expect(parseToolPayload(result)).toMatchObject({
        contentState: { status: "ready", source: "extracted_text" },
        searchIndexState: {
          status: "failed",
          errorCode: "search_index_failed",
          runId: "run_ocr",
          retryable,
        },
      });
    },
  );

  test("read_document treats workspace-unavailable OCR cancellation as terminal", async () => {
    const sha256Hex = "a".repeat(64);
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow({ charCount: 0 }),
          [
            {
              encrypted: false,
              fileName: "scan.pdf",
              id: "file_1",
              mimeType: PDF_MIME_TYPE,
              pdfFileId: null,
              sha256Hex,
              sizeBytes: 128,
              type: "file",
              version: 1,
            },
          ],
          undefined,
          {
            runs: [
              {
                errorCode: "workspace_unavailable",
                fieldId: "field_1",
                finishedAt: new Date("2026-01-03T00:00:00.000Z"),
                id: "run_ocr",
                kind: "ocr",
                sourceFileId: "file_1",
                sourceSha256Hex: sha256Hex,
                status: "cancelled",
              },
            ],
          },
        ),
      }),
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      contentState: {
        status: "unsupported",
        reason:
          "Document processing is unavailable while the matter is not active.",
      },
    });
  });

  test("read_document preserves current content and indexing after an optional OCR attempt fails", async () => {
    const sha256Hex = "a".repeat(64);
    const nativeIndexedAt = new Date("2026-01-02T00:00:00.000Z");
    const currentPdf = {
      encrypted: false,
      fileName: "scan.pdf",
      id: "file_1",
      mimeType: "application/pdf",
      pdfFileId: null,
      sha256Hex,
      sizeBytes: 128,
      type: "file",
      version: 1,
    };
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow(),
          [currentPdf],
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            kind: "document",
            name: "Scan",
            workspaceId: WORKSPACE_ID,
          },
          {
            runs: [
              {
                errorCode: "processing_failed",
                finishedAt: new Date("2026-01-03T00:00:00.000Z"),
                id: "run_ocr",
                kind: "ocr",
                sourceFileId: "file_1",
                sourceSha256Hex: sha256Hex,
                status: "failed",
              },
              {
                errorCode: null,
                finishedAt: nativeIndexedAt,
                id: "run_native",
                kind: "native-extraction",
                sourceFileId: "file_1",
                sourceSha256Hex: sha256Hex,
                status: "succeeded",
              },
            ],
            searchUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
          },
        ),
      }),
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      contentState: { status: "ready", source: "extracted_text" },
      searchIndexState: {
        status: "ready",
        updatedAt: nativeIndexedAt.toISOString(),
      },
    });
  });

  test("every tool names the pages a stored text lacks, and how their recognition stands", async () => {
    const documentId = "00000000-0000-4000-8000-0000000e0001";
    const sha256Hex = "a".repeat(64);
    const ocrRun = {
      attemptCount: 1,
      errorCode: null,
      finishedAt: null,
      id: "run_ocr",
      kind: "ocr",
      nextAttemptAt: null,
      sourceFileId: "file_1",
      sourceSha256Hex: sha256Hex,
    };
    const contextWith = (runs: unknown[]) => ({
      ...createContext({
        accessibleWorkspaceIds: [WORKSPACE_ID],
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow({
            sourceEntityVersionId: "entity_version_1",
            sourceFieldId: "field_1",
            sourceFileId: "file_1",
            sourceSha256Hex: sha256Hex,
            unreadPages: [2, 5, 6, 7],
          }),
          [
            {
              encrypted: false,
              fileName: "contract.pdf",
              id: "file_1",
              mimeType: "application/pdf",
              pdfFileId: null,
              sha256Hex,
              sizeBytes: 128,
              type: "file",
              version: 1,
            },
          ],
          undefined,
          { runs },
        ),
      }),
      grantedScopes: ["stella:read" as const, "stella:matters_write" as const],
      request: new Request("https://example.test/mcp/advanced"),
    });

    for (const { recognition, runs } of [
      { recognition: { status: "not_started" }, runs: [] },
      // Closed although the text still lacks pages.
      {
        recognition: { status: "not_started" },
        runs: [{ ...ocrRun, status: "succeeded" }],
      },
      {
        recognition: { status: "pending" },
        runs: [{ ...ocrRun, status: "queued" }],
      },
      {
        recognition: { status: "failed", retryable: false },
        runs: [{ ...ocrRun, errorCode: "processing_failed", status: "failed" }],
      },
      {
        recognition: { status: "failed", retryable: true },
        runs: [
          {
            ...ocrRun,
            errorCode: "processing_failed",
            nextAttemptAt: new Date("2026-01-03T00:00:00.000Z"),
            status: "failed",
          },
        ],
      },
    ]) {
      const state = await handleMcpToolCall({
        args: { document_id: documentId },
        context: contextWith(runs),
        toolName: "read_document",
        mode: "advanced",
      });
      expect(parseToolPayload(state)).toMatchObject({
        contentState: {
          status: "partial",
          unreadPages: "2, 5-7",
          recognition:
            recognition.status === "pending"
              ? recognition
              : { ...recognition, remediation: { type: "action" } },
        },
      });
    }

    const names = expect.stringContaining("2, 5-7") as unknown;
    const content = await handleMcpToolCall({
      args: { document_id: documentId },
      context: contextWith([]),
      toolName: "read_content_across_matters",
    });
    expect(parseToolPayload(content)).toMatchObject({
      missingText: names,
      text: DEFAULT_EXTRACTED_TEXT,
    });
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({ entityCount: 0, fields: ["Contract", "Text"] }),
    );
    for (const mode of ["default", "anonymized"] as const) {
      const fetched = await handleMcpToolCall({
        args: { id: documentId },
        context: contextWith([]),
        toolName: "fetch",
        mode,
      });
      expect(parseToolPayload(fetched)).toMatchObject({
        metadata: { missingText: names },
      });
    }
    searchAcrossMattersExecute.mockResolvedValueOnce({
      hits: [
        { entityId: documentId, name: "Contract", workspaceId: WORKSPACE_ID },
      ],
      totalCount: 1,
    });
    const found = await handleMcpToolCall({
      args: { query: "share purchase" },
      context: contextWith([]),
      toolName: "search_across_matters",
    });
    expect(parseToolPayload(found)).toMatchObject({
      hits: [{ documentId, missingText: names }],
    });
  });

  test("read_document treats policy-disabled OCR as manually retryable without masking native indexing", async () => {
    const sha256Hex = "a".repeat(64);
    const nativeIndexedAt = new Date("2026-01-02T00:00:00.000Z");
    const currentPdf = {
      encrypted: false,
      fileName: "scan.pdf",
      id: "file_1",
      mimeType: "application/pdf",
      pdfFileId: null,
      sha256Hex,
      sizeBytes: 128,
      type: "file",
      version: 1,
    };
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: {
        ...createContext({
          scopedDb: createScopedDb(
            [],
            createExtractedContentRow({ charCount: 0 }),
            [currentPdf],
            {
              entityId: "00000000-0000-4000-8000-0000000e0001",
              kind: "document",
              name: "Scan",
              workspaceId: WORKSPACE_ID,
            },
            {
              documentProcessingMode: "off",
              runs: [
                {
                  errorCode: "policy_disabled",
                  finishedAt: new Date("2026-01-03T00:00:00.000Z"),
                  id: "run_ocr",
                  kind: "ocr",
                  sourceFileId: "file_1",
                  sourceSha256Hex: sha256Hex,
                  status: "cancelled",
                },
                {
                  errorCode: null,
                  finishedAt: nativeIndexedAt,
                  id: "run_native",
                  kind: "native-extraction",
                  sourceFileId: "file_1",
                  sourceSha256Hex: sha256Hex,
                  status: "succeeded",
                },
              ],
              searchUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
            },
          ),
        }),
        grantedScopes: ["stella:read", "stella:matters_write"],
        request: new Request("https://example.test/mcp/advanced"),
      },
      toolName: "read_document",
      mode: "advanced",
    });

    expect(parseToolPayload(result)).toMatchObject({
      contentState: {
        status: "requires_processing",
        remediation: { type: "action" },
      },
      searchIndexState: {
        status: "ready",
        updatedAt: nativeIndexedAt.toISOString(),
      },
    });
  });

  test("read_document filters processing runs by current source before selecting state", async () => {
    const sha256Hex = "a".repeat(64);
    const currentPdf = {
      encrypted: false,
      fileName: "current.pdf",
      id: "file_current",
      mimeType: "application/pdf",
      pdfFileId: null,
      sha256Hex,
      sizeBytes: 128,
      type: "file",
      version: 1,
    };
    const supersededRuns = Array.from({ length: 5 }, (_, index) => ({
      errorCode: null,
      finishedAt: null,
      id: `run_old_${index}`,
      kind: "ocr",
      sourceFileId: `file_old_${index}`,
      sourceSha256Hex: "b".repeat(64),
      status: "running",
    }));
    const indexedAt = new Date("2026-01-03T00:00:00.000Z");
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow(),
          [currentPdf],
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            kind: "document",
            name: "Current PDF",
            workspaceId: WORKSPACE_ID,
          },
          {
            runs: [
              {
                errorCode: "search_index_failed",
                fieldId: "field_2",
                finishedAt: new Date("2026-01-04T00:00:00.000Z"),
                id: "run_wrong_field",
                kind: "native-extraction",
                sourceFileId: currentPdf.id,
                sourceSha256Hex: sha256Hex,
                status: "failed",
              },
              ...supersededRuns,
              {
                errorCode: null,
                finishedAt: indexedAt,
                id: "run_current",
                kind: "native-extraction",
                sourceFileId: currentPdf.id,
                sourceSha256Hex: sha256Hex,
                status: "succeeded",
              },
            ],
            searchUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
          },
        ),
      }),
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      searchIndexState: {
        status: "ready",
        updatedAt: indexedAt.toISOString(),
      },
    });
  });

  test("read_document uses the newest processing kind for search readiness", async () => {
    const sha256Hex = "a".repeat(64);
    const indexedAt = new Date("2026-01-04T00:00:00.000Z");
    const currentPdf = {
      encrypted: false,
      fileName: "current.pdf",
      id: "file_1",
      mimeType: "application/pdf",
      pdfFileId: null,
      sha256Hex,
      sizeBytes: 128,
      type: "file",
      version: 1,
    };
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow(),
          [currentPdf],
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            kind: "document",
            name: "Current PDF",
            workspaceId: WORKSPACE_ID,
          },
          {
            runs: [
              {
                errorCode: null,
                finishedAt: indexedAt,
                id: "run_native_new",
                kind: "native-extraction",
                sourceFileId: currentPdf.id,
                sourceSha256Hex: sha256Hex,
                status: "succeeded",
              },
              {
                errorCode: "ocr_failed",
                finishedAt: new Date("2026-01-03T00:00:00.000Z"),
                id: "run_ocr_old",
                kind: "ocr",
                sourceFileId: currentPdf.id,
                sourceSha256Hex: sha256Hex,
                status: "failed",
              },
            ],
            searchUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
          },
        ),
      }),
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      searchIndexState: {
        status: "ready",
        updatedAt: indexedAt.toISOString(),
      },
    });
  });

  test("read_document uses successful processing runs as index completion provenance", async () => {
    const sha256Hex = "a".repeat(64);
    const indexedAt = new Date("2026-01-03T00:00:00.000Z");
    const currentPdf = {
      encrypted: false,
      fileName: "searchable.pdf",
      id: "file_1",
      mimeType: "application/pdf",
      pdfFileId: null,
      sha256Hex,
      sizeBytes: 128,
      type: "file",
      version: 1,
    };
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          createExtractedContentRow(),
          [currentPdf],
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            kind: "document",
            name: "Searchable PDF",
            workspaceId: WORKSPACE_ID,
          },
          {
            runs: [
              {
                errorCode: null,
                finishedAt: indexedAt,
                id: "run_native",
                kind: "native-extraction",
                sourceFileId: "file_1",
                sourceSha256Hex: sha256Hex,
                status: "succeeded",
              },
            ],
            // Search projections persist the entity's semantic timestamp,
            // which legitimately predates extraction completion.
            searchUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
          },
        ),
      }),
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      contentState: { status: "ready", source: "extracted_text" },
      searchIndexState: {
        status: "ready",
        updatedAt: indexedAt.toISOString(),
      },
    });
  });

  test("read_document terminates unsupported extraction while reporting metadata indexing", async () => {
    const unsupportedFile = {
      encrypted: false,
      fileName: "payload.bin",
      id: "file_1",
      mimeType: "application/octet-stream",
      pdfFileId: null,
      sha256Hex: "a".repeat(64),
      sizeBytes: 128,
      type: "file",
      version: 1,
    };
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext({
        scopedDb: createScopedDb(
          [],
          null,
          [unsupportedFile],
          {
            entityId: "00000000-0000-4000-8000-0000000e0001",
            kind: "document",
            name: "Binary payload",
            workspaceId: WORKSPACE_ID,
          },
          {
            searchUpdatedAt: new Date("2026-01-02T00:00:00.000Z"),
          },
        ),
      }),
      toolName: "read_document",
    });

    expect(parseToolPayload(result)).toMatchObject({
      contentState: {
        status: "unsupported",
        reason:
          "Content extraction is not supported for application/octet-stream.",
      },
      searchIndexState: { status: "ready" },
    });
  });

  test("list_properties declares how file and scalar properties are written", async () => {
    const result = await handleMcpToolCall({
      args: { matter_id: WORKSPACE_ID },
      context: createContext({
        accessibleWorkspaceIds: [WORKSPACE_ID],
        scopedDb: createScopedDb([
          {
            content: { type: "file", version: 1 },
            updatedAt: new Date(0),
            createdAt: "2026-01-01T00:00:00.000000",
            id: FILE_PROPERTY_ID,
            name: "Documents",
            status: "fresh",
          },
          {
            content: { type: "text", version: 1 },
            updatedAt: new Date(0),
            createdAt: "2026-01-02T00:00:00.000000",
            id: TEXT_PROPERTY_ID,
            name: "Summary",
            status: "fresh",
          },
        ]),
      }),
      toolName: "list_properties",
    });

    expect(parseToolPayload(result)).toMatchObject({
      properties: [
        {
          id: FILE_PROPERTY_ID,
          valueType: "file",
          writeMethod: "unsupported",
        },
        {
          id: TEXT_PROPERTY_ID,
          valueType: "text",
          writeMethod: "set_field_value",
        },
      ],
    });
  });

  test("set_field_value explains the primary-file upload boundary", async () => {
    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0001",
        property_id: FILE_PROPERTY_ID,
        content: { type: "file", value: "not-supported" },
      },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "set_field_value",
        "sends a file content type, which the content union leaves out",
      ),
    });

    const error = validationEnvelope(result);
    expect(error).toMatchObject({
      code: "validation_error",
      message: "File properties cannot be targeted by set_field_value",
      hint: "To replace the document's primary file, call open_document_version_upload or upload_document_version. These tools do not target an arbitrary property_id.",
    });
    expect(error["issues"]).toEqual([
      {
        path: "content.type",
        reason: "not_admitted",
        message: "Arbitrary file-property cells are not writable",
      },
    ]);
  });

  test("save_document (update branch) rejects an empty update", async () => {
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext(),
      toolName: "save_document",
    });

    expectValidationMessage(
      result,
      "Conflict: Provide at least one change: download_url, name, parent_id/move_to_root, or version_id with label/description.",
    );
  });

  test("save_document (update branch) rejects parent_id together with move_to_root", async () => {
    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0001",
        move_to_root: true,
        parent_id: FOLDER_ENTITY_ID,
      },
      context: createContext(),
      toolName: "save_document",
    });

    expectValidationMessage(
      result,
      "Conflict: `move_to_root` (Provide either parent_id or move_to_root, not both).",
    );
  });

  test("save_document (update branch) rejects label without version_id", async () => {
    // A rename keeps rule 1 (at least one change) satisfied so the failure
    // isolates the label-requires-version_id rule.
    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0001",
        name: "Renamed",
        label: "Signed copy",
      },
      context: createContext(),
      toolName: "save_document",
    });

    expectValidationMessage(
      result,
      "Conflict: `version_id` (label and description require version_id).",
    );
  });

  test("save_document rejects matter_id (a create field) alongside document_id", async () => {
    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0001",
        matter_id: WORKSPACE_ID,
        name: "Renamed",
      },
      context: createContext(),
      toolName: "save_document",
    });

    expectValidationMessage(
      result,
      "Conflict: `matter_id` (matter_id applies only when creating; omit it when updating a document).",
    );
  });

  test.each([
    { ids: [WORKSPACE_ID], detail: "full" },
    { matter_id: WORKSPACE_ID },
  ])("list_matters refuses a cursor on a full read: %j", async (read) => {
    const result = await handleMcpToolCall({
      args: { ...read, cursor: "YWJj" },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "list_matters",
        "one row sends matter_id, the retired single-read form of ids",
      ),
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "cursor",
        reason: "conflict",
        message: 'cursor continues a listing; detail "full" reads one record',
      },
    ]);
  });

  // read_document's default branch returns the version history. Each version's
  // label/description are tenant-authored, so they must be pushed through the
  // anonymization plan (not left raw) on the anonymized surface.
  type VersionHistoryRow = {
    createdAt: Date;
    description: string | null;
    id: string;
    label: string | null;
    stamp: string | null;
    versionNumber: number;
  };

  const createVersionHistoryScopedDb = (rows: VersionHistoryRow[]) =>
    createScopedDbMock({
      query: {
        entities: {
          findFirst: async () => ({
            createdAt: new Date("2025-12-01T00:00:00.000Z"),
            kind: "document",
            name: "Secret Doc for John Smith",
            updatedAt: new Date("2026-01-01T00:00:00.000Z"),
            workspaceId: WORKSPACE_ID,
            extractedContent: null,
            currentVersion: {
              createdAt: new Date("2026-01-01T00:00:00.000Z"),
              id: "ver_current",
              fields: [],
            },
            versions: [{ id: "ver_current" }],
          }),
        },
        documentProcessingRuns: { findMany: async () => [] },
        entityVersions: {
          findFirst: async () => ({ id: "ver_current" }),
        },
        extractedContent: { findFirst: async () => null },
        fields: {
          findMany: async () => [],
        },
        organizationSettings: {
          findFirst: async () => ({ documentProcessingMode: "off" }),
        },
        searchDocuments: {
          findFirst: async () => ({
            updatedAt: new Date("2026-01-02T00:00:00.000Z"),
          }),
        },
      },
      select: () => {
        const selectBuilder = {
          from: () => selectBuilder,
          where: () => selectBuilder,
          orderBy: () => selectBuilder,
          limit: () => rows,
        };
        return selectBuilder;
      },
    }).scopedDb;

  test("read_document anonymizes version-history labels and descriptions", async () => {
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["[DOC]", "[PERSON_1] draft", "Redacted note"],
      }),
    );

    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0001",
        include_versions: true,
      },
      context: createContext({
        scopedDb: createVersionHistoryScopedDb([
          {
            createdAt: new Date("2026-01-01T00:00:00.000Z"),
            description: "Note authored by John Smith",
            id: "ver_1",
            label: "Draft by John Smith",
            stamp: null,
            versionNumber: 2,
          },
        ]),
      }),
      mode: "anonymized",
      toolName: "read_document",
    });

    // The version label and description reach the redactor as raw text fields;
    // without the fix they would never be enqueued and would leak verbatim.
    const anonymizeInput = anonymizeTextFieldsMock.mock.calls.at(-1)?.[0];
    expect(anonymizeInput).toMatchObject({
      fields: [
        "Secret Doc for John Smith",
        "Draft by John Smith",
        "Note authored by John Smith",
      ],
      workspaceId: WORKSPACE_ID,
    });

    expect(parseToolPayload(result)).toMatchObject({
      versions: [
        expect.objectContaining({
          description: "Redacted note",
          label: "[PERSON_1] draft",
        }),
      ],
    });
  });

  // --- Wave 2: matter / contact / task tools ---------------------------

  // save_* tools enforce their create/update shape with v.partialCheck at the
  // schema, so an invalid combination fails before any permission or DB access
  // and surfaces the specific partial_check message.
  test("save_matter rejects a create with no name", async () => {
    const result = await handleMcpToolCall({
      args: {},
      context: createContext(),
      toolName: "save_matter",
    });

    expectValidationMessage(
      result,
      "Conflict: `name` (name is required to create a matter).",
    );
  });

  // Archived matters stay readable but are read-only through the write tools,
  // mirroring the HTTP validateWorkspaceAccess macro (which 404s a workspace
  // whose status is not "active"). A field edit on an archived matter is
  // rejected before any backing handler runs.
  test("save_matter rejects a write to an archived matter", async () => {
    const result = await handleMcpToolCall({
      args: { matter_id: WORKSPACE_ID, name: "Renamed" },
      context: createContext({ archivedWorkspaceIds: [WORKSPACE_ID] }),
      toolName: "save_matter",
    });

    expect(result).toEqual({
      content: [
        { type: "text", text: "Matter is archived; unarchive it first" },
      ],
      isError: true,
    });
  });

  // The one write allowed on an archived matter is a pure status:"active" flip
  // (unarchive); it must still go through.
  const createWorkspaceUnarchiveScopedDb =
    (): AuthorizedMcpRequestContext["scopedDb"] => async (callback) =>
      await callback(
        transactionDouble({
          // The transition engine's one UPDATE ... RETURNING statement.
          execute: async () => [
            { id: WORKSPACE_ID, status: WORKSPACE_STATUS.active },
          ],
        }),
      );

  test("save_matter allows unarchiving an archived matter", async () => {
    const result = await handleMcpToolCall({
      args: { matter_id: WORKSPACE_ID, status: "active" },
      context: createContext({
        archivedWorkspaceIds: [WORKSPACE_ID],
        scopedDb: createWorkspaceUnarchiveScopedDb(),
      }),
      toolName: "save_matter",
    });

    expect(result.isError).toBeUndefined();
    expect(parseToolPayload(result)).toEqual({
      matterId: WORKSPACE_ID,
      updated: true,
    });
  });

  test("save_contact rejects an update without fields before accessing persistence", async () => {
    let reads = 0;
    const result = await handleMcpToolCall({
      args: {
        contact_id: CONTACT_ID,
        expected_updated_at: "2026-01-01T00:00:00.000Z",
      },
      context: createContext({
        scopedDb: async () => {
          reads += 1;
          throw new TypeError("Unexpected persistence access");
        },
      }),
      toolName: "save_contact",
    });

    expect(result.isError).toBe(true);
    expect(reads).toBe(0);
    expect(JSON.stringify(result.content)).toContain(
      "Provide at least one field to change",
    );
  });

  test("save_contact asks for the version an update was read at", async () => {
    const result = await handleMcpToolCall({
      args: { contact_id: CONTACT_ID, notes: "met at conference" },
      context: createContext(),
      toolName: "save_contact",
    });

    expectValidationMessage(
      result,
      "Conflict: `expected_updated_at` (expected_updated_at is required to update a contact; read it with read_contact).",
    );
  });

  test("save_contact rejects a create with no type", async () => {
    const result = await handleMcpToolCall({
      args: { display_name: "Acme Corp" },
      context: createContext(),
      toolName: "save_contact",
    });

    expectValidationMessage(
      result,
      "Conflict: `type` (type is required to create a contact).",
    );
  });

  test("save_contact rejects a create with no name to display", async () => {
    const result = await handleMcpToolCall({
      args: { type: "person", notes: "met at conference" },
      context: createContext(),
      toolName: "save_contact",
    });

    expectValidationMessage(
      result,
      "Conflict: `display_name` (display_name is required to create a contact, or first_name/last_name (person) or organization_name (organization) to derive it from).",
    );
  });

  test("save_contact returns a structured error for invalid person details", async () => {
    const result = await handleMcpToolCall({
      args: {
        type: "person",
        display_name: "Example Person",
        date_of_birth: { precision: "day", year: 2001, month: 2, day: 31 },
      },
      context: createContext(),
      toolName: "save_contact",
    });

    expect(validationEnvelope(result)).toMatchObject({
      code: "validation_error",
      issues: [
        {
          path: "dateOfBirth",
          reason: "unrecognized",
          message: "Expected a valid birth date from 1900 through today.",
        },
      ],
    });
  });

  describe("deriveContactDisplayName", () => {
    test("prefers an explicit display name", () => {
      expect(
        deriveContactDisplayName({
          display_name: " Acme Corp ",
          first_name: "Jan",
          type: "person",
        }),
      ).toBe("Acme Corp");
    });

    test("derives a person from first and last name", () => {
      expect(
        deriveContactDisplayName({
          first_name: " Jan ",
          last_name: " Novák ",
          type: "person",
        }),
      ).toBe("Jan Novák");
    });

    test("derives a person from whichever name part is present", () => {
      expect(
        deriveContactDisplayName({ last_name: "Novák", type: "person" }),
      ).toBe("Novák");
    });

    test("derives an organization from its organization name", () => {
      expect(
        deriveContactDisplayName({
          organization_name: "Acme s.r.o.",
          type: "organization",
        }),
      ).toBe("Acme s.r.o.");
    });

    test("falls back across kinds rather than yielding no name", () => {
      expect(
        deriveContactDisplayName({
          organization_name: "Acme s.r.o.",
          type: "person",
        }),
      ).toBe("Acme s.r.o.");
    });

    test("yields an empty name when no part carries one", () => {
      expect(
        deriveContactDisplayName({
          first_name: "  ",
          organization_name: null,
          type: "person",
        }),
      ).toBe("");
    });
  });

  test("list_contacts returns internal directory IDs from the shared query", async () => {
    const contact = {
      id: CONTACT_ID,
      type: "organization",
      displayName: "Acme Corp",
      firstName: null,
      lastName: null,
      organizationName: "Acme Corp",
      emails: [],
      phones: [],
      tags: [],
      color: null,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      clientMatterCount: 1,
    };
    // The stub database answers any predicate, so the filter is read where
    // the handler hands it to the backing read.
    const backingRead = spyOn(contactsListQuery, "listContactsPage");
    try {
      const result = await handleMcpToolCall({
        args: { query: "Corp", limit: 10 },
        context: createContext({ scopedDb: createScopedDb([contact]) }),
        toolName: "list_contacts",
      });

      expect(result.isError).toBeUndefined();
      expect(parseToolPayload(result)).toMatchObject({
        items: [{ id: CONTACT_ID }],
      });

      // The deprecated filter name finds the same contact.
      const legacy = await handleMcpToolCall({
        args: { q: "Corp", limit: 10 },
        context: createContext({ scopedDb: createScopedDb([contact]) }),
        toolName: uncheckedMcpToolName(
          "list_contacts",
          "sends q, the deprecated name of query",
        ),
      });
      expect(legacy.isError).toBeUndefined();
      expect(parseToolPayload(legacy)).toEqual(parseToolPayload(result));

      expect(backingRead.mock.calls.map(([read]) => read.query.q)).toEqual([
        "Corp",
        "Corp",
      ]);
    } finally {
      backingRead.mockRestore();
    }
  });

  test("list_contacts rejects unknown input instead of stripping it", async () => {
    const result = await handleMcpToolCall({
      args: { registry: "ares" },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "list_contacts",
        "sends registry, a key the list_contacts schema refuses",
      ),
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["issues"]).toEqual([
      {
        path: "registry",
        message: expect.any(String),
        reason: "unknown_parameter",
      },
    ]);
  });

  test("save_task rejects a create with no matter_id", async () => {
    const result = await handleMcpToolCall({
      args: { name: "Draft motion" },
      context: createContext(),
      toolName: "save_task",
    });

    expectValidationMessage(
      result,
      "Conflict: `matter_id` (matter_id is required to create a task).",
    );
  });

  test.each([null, "Task details"])(
    "save_task requires a list for description %j",
    async (description) => {
      const result = await mcpToolHandler(
        MATTER_TOOL_SET,
        "save_task",
      )({
        args: { matter_id: WORKSPACE_ID, name: "Draft motion", description },
        context: createContext(),
      });

      expect(result).toMatchObject({
        error: {
          type: "structured",
          code: "validation_error",
          message: "Conflict: `description` (description requires list_id).",
        },
      });
    },
  );

  // list_tasks (detail) and save_task confine themselves to entities of kind
  // "task": a document/folder ID the caller can otherwise access is rejected as
  // wrong-kind, not acted on.
  const createTaskKindScopedDb = (kind: string) =>
    createScopedDbMock({
      select: () =>
        createSelectQueryMock([{ id: "00000000-0000-4000-8000-00000007a001" }]),
      query: {
        entities: {
          findFirst: async () => ({ kind, workspaceId: WORKSPACE_ID }),
        },
      },
    }).scopedDb;

  test("list_tasks rejects an id that is not a task", async () => {
    const result = await handleMcpToolCall({
      args: { ids: [DOCUMENT_ENTITY_ID], detail: "full" },
      context: createContext({ scopedDb: createTaskKindScopedDb("document") }),
      toolName: "list_tasks",
    });

    expect(result).toEqual({
      content: [{ type: "text", text: "Not a task entity" }],
      isError: true,
    });
  });

  test("save_task rejects a task_id that is not a task", async () => {
    const result = await handleMcpToolCall({
      args: { task_id: DOCUMENT_ENTITY_ID, name: "Renamed" },
      context: createContext({ scopedDb: createTaskKindScopedDb("document") }),
      toolName: "save_task",
    });

    expect(result).toEqual({
      content: [{ type: "text", text: "Not a task entity" }],
      isError: true,
    });
  });

  // save_task ignored matter_id on update, so a mismatched pair silently
  // updated a task under the wrong matter. The handler now rejects it.
  test("save_task rejects a task whose matter_id does not match", async () => {
    const result = await handleMcpToolCall({
      args: {
        task_id: "00000000-0000-4000-8000-00000007a001",
        matter_id: WORKSPACE_ID_2,
        name: "Renamed",
      },
      context: createContext({ scopedDb: createTaskKindScopedDb("task") }),
      toolName: "save_task",
    });

    expect(result).toEqual({
      content: [{ type: "text", text: "task_id does not belong to matter_id" }],
      isError: true,
    });
  });

  // A full read of a task id paired with a different accessible matter_id is
  // refused, with the same pairing check as save_task.
  test("list_tasks full read rejects a task id outside the named matter_id", async () => {
    const result = await handleMcpToolCall({
      args: {
        ids: ["00000000-0000-4000-8000-00000007a001"],
        detail: "full",
        matter_id: WORKSPACE_ID_2,
      },
      context: createContext({
        accessibleWorkspaceIds: [WORKSPACE_ID, WORKSPACE_ID_2],
        scopedDb: createTaskKindScopedDb("task"),
      }),
      toolName: "list_tasks",
    });

    expect(result).toEqual({
      content: [
        { type: "text", text: "The task does not belong to matter_id" },
      ],
      isError: true,
    });
  });

  // unlink_link_id is validated against the task up front: a link belonging to
  // a different task in the same matter is rejected before any mutation runs.
  const createUnlinkMismatchScopedDb = () =>
    createScopedDbMock({
      select: () =>
        createSelectQueryMock([{ id: "00000000-0000-4000-8000-00000007a001" }]),
      query: {
        entities: {
          findFirst: async () => ({ kind: "task", workspaceId: WORKSPACE_ID }),
        },
        entityLinks: {
          findFirst: async () => ({
            sourceEntityId: "other_task",
            targetEntityId: "other_doc",
          }),
        },
      },
    }).scopedDb;

  test("save_task rejects an unlink_link_id that belongs to another task", async () => {
    const result = await handleMcpToolCall({
      args: {
        task_id: "00000000-0000-4000-8000-00000007a001",
        unlink_link_id: ENTITY_LINK_ID,
      },
      context: createContext({ scopedDb: createUnlinkMismatchScopedDb() }),
      toolName: "save_task",
    });

    expect(result).toEqual({
      content: [
        { type: "text", text: "unlink_link_id does not belong to this task" },
      ],
      isError: true,
    });
  });

  // link_entity_id is validated up front against every rejection the backing
  // createEntityLinkHandler applies (self-link, duplicate, read-only target),
  // so a field edit bundled with a doomed link cannot half-apply.
  const createLinkRejectionScopedDb = ({
    existingLink = null,
    updateMock,
  }: {
    existingLink?: { id: string } | null;
    updateMock: ReturnType<typeof mock>;
  }) =>
    createScopedDbMock({
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async (count: number) =>
              [
                { id: "00000000-0000-4000-8000-00000007a001" },
                { id: "00000000-0000-4000-8000-00000007a002" },
              ].slice(0, count),
          }),
        }),
      }),
      query: {
        entities: {
          findFirst: async () => ({
            kind: "task",
            readOnly: false,
            workspaceId: WORKSPACE_ID,
          }),
        },
        entityLinks: { findFirst: async () => existingLink },
      },
      update: updateMock,
    }).scopedDb;

  test("save_task rejects a field edit combined with a self-link, without applying the edit", async () => {
    const updateMock = mock(() => ({
      set: () => ({ where: () => ({ returning: async () => [] }) }),
    }));

    const result = await handleMcpToolCall({
      args: {
        task_id: "00000000-0000-4000-8000-00000007a001",
        name: "Renamed",
        link_entity_id: "00000000-0000-4000-8000-00000007a001",
      },
      context: createContext({
        scopedDb: createLinkRejectionScopedDb({ updateMock }),
      }),
      toolName: "save_task",
    });

    expect(result).toEqual({
      content: [{ type: "text", text: "Cannot link an entity to itself" }],
      isError: true,
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  test("save_task rejects a field edit combined with a duplicate link, without applying the edit", async () => {
    const updateMock = mock(() => ({
      set: () => ({ where: () => ({ returning: async () => [] }) }),
    }));

    const result = await handleMcpToolCall({
      args: {
        task_id: "00000000-0000-4000-8000-00000007a001",
        name: "Renamed",
        link_entity_id: "00000000-0000-4000-8000-00000007a002",
      },
      context: createContext({
        scopedDb: createLinkRejectionScopedDb({
          existingLink: { id: "link_existing" },
          updateMock,
        }),
      }),
      toolName: "save_task",
    });

    expect(result).toEqual({
      content: [
        { type: "text", text: "A link between these entities already exists" },
      ],
      isError: true,
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  // save_task writes task status through the same handler as the task API, so
  // the governed lifecycle binds it too. Governed enforcement is off in this
  // deployment, so the legacy freedom to complete cancelled work has to
  // survive: the shared transition table is not consulted at all.
  const createTaskStatusScopedDb = () => {
    const workflowUpdates: Record<string, unknown>[] = [];
    const { scopedDb } = createScopedDbMock({
      query: {
        entities: {
          findFirst: async () => ({
            kind: "task",
            readOnly: false,
            workspaceId: WORKSPACE_ID,
          }),
        },
      },
      select: () => ({
        from: (table: unknown) => {
          if (table === entities) {
            return createSelectQueryMock([
              {
                id: "00000000-0000-4000-8000-00000007a001",
                updatedAt: new Date(0),
              },
            ]).from();
          }
          return createSelectQueryMock(
            table === workObligations
              ? [
                  {
                    entityId: "00000000-0000-4000-8000-00000007a001",
                    workspaceId: WORKSPACE_ID,
                    type: "task",
                    status: WORK_OBLIGATION_STATUS.CANCELLED,
                    ownerUserId: null,
                    acknowledgedAt: null,
                    workingTargetDate: null,
                    hardDeadlineDate: null,
                  },
                ]
              : [],
          ).from();
        },
      }),
      update: (table: unknown) => ({
        set: (values: Record<string, unknown>) => {
          if (table === workObligations) {
            workflowUpdates.push(values);
          }
          return {
            where: () => ({
              returning: async () =>
                table === entities
                  ? [
                      {
                        id: "00000000-0000-4000-8000-00000007a001",
                        updatedAt: new Date(1),
                      },
                    ]
                  : [{ entityId: "00000000-0000-4000-8000-00000007a001" }],
            }),
          };
        },
      }),
      insert: () => ({ values: async () => {} }),
    });
    return { scopedDb, workflowUpdates };
  };

  test("save_task completes cancelled work while governed enforcement is off", async () => {
    const { scopedDb, workflowUpdates } = createTaskStatusScopedDb();
    // Local development opens governed workflow; strict mode lets the flag decide.
    const restoreRuntimeMode = setRuntimeModeForTesting({
      mode: RUNTIME_MODE.strict,
    });

    const result = await handleMcpToolCall({
      args: {
        task_id: "00000000-0000-4000-8000-00000007a001",
        status: "done",
        expected_updated_at: new Date(0).toISOString(),
      },
      context: createContext({ scopedDb }),
      toolName: "save_task",
    }).finally(restoreRuntimeMode);

    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            taskId: "00000000-0000-4000-8000-00000007a001",
            updated: true,
          }),
        },
      ],
      structuredContent: {
        taskId: "00000000-0000-4000-8000-00000007a001",
        updated: true,
      },
    });
    expect(workflowUpdates).toEqual([
      expect.objectContaining({ status: WORK_OBLIGATION_STATUS.COMPLETED }),
    ]);
  });

  // link_matter_contact accepts contact_id as an unlink selector, but a contact
  // holding several roles maps to several links, so it must ask for the precise
  // matter_contact_id instead of guessing.
  const createMultiRoleContactScopedDb =
    (): AuthorizedMcpRequestContext["scopedDb"] => async (callback) =>
      await callback(
        transactionDouble({
          query: {
            workspaceContacts: {
              findMany: async () => [{ id: "wc_1" }, { id: "wc_2" }],
            },
          },
        }),
      );

  test("link_matter_contact rejects an ambiguous contact_id unlink", async () => {
    const result = await handleMcpToolCall({
      args: { matter_id: WORKSPACE_ID, contact_id: CONTACT_ID },
      context: createContext({ scopedDb: createMultiRoleContactScopedDb() }),
      toolName: "link_matter_contact",
    });

    expect(result).toEqual({
      content: [
        {
          type: "text",
          text: "That contact holds multiple roles on the matter; pass matter_contact_id to remove one link",
        },
      ],
      isError: true,
    });
  });

  // A scopedDb whose single select builder returns the given rows from
  // `.limit()`. Shared by the list_tasks and list_time_entries anonymized-egress
  // tests, both of which run one `.select().from().where().orderBy().limit()`
  // read through the structured egress pipeline.
  const createSelectListScopedDb =
    (
      rows: readonly Record<string, unknown>[],
    ): AuthorizedMcpRequestContext["scopedDb"] =>
    async (callback) => {
      const builder = {
        from: () => builder,
        innerJoin: () => builder,
        where: () => builder,
        orderBy: () => builder,
        limit: () => rows,
      };
      return await callback(transactionDouble({ select: () => builder }));
    };

  test("list_tasks anonymizes task and matter names in anonymized mode", async () => {
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["[PERSON_1] deposition", "[PERSON_1] estate", "2026-014"],
      }),
    );

    const result = await handleMcpToolCall({
      args: { matter_id: WORKSPACE_ID },
      context: createContext({
        scopedDb: createSelectListScopedDb([
          {
            id: "00000000-0000-4000-8000-00000007a001",
            name: "John Smith deposition",
            status: "open",
            priority: "high",
            itemType: null,
            dueDate: "2026-02-01",
            matterId: WORKSPACE_ID,
            matterName: "Smith estate",
            matterReference: "2026-014",
          },
        ]),
      }),
      mode: "anonymized",
      toolName: "list_tasks",
    });

    const anonymizeInput = anonymizeTextFieldsMock.mock.calls.at(-1)?.[0];
    expect(anonymizeInput).toMatchObject({
      fields: ["John Smith deposition", "Smith estate", "2026-014"],
      workspaceId: WORKSPACE_ID,
    });

    expect(parseToolPayload(result)).toEqual({
      tasks: [
        {
          id: "00000000-0000-4000-8000-00000007a001",
          itemType: "task",
          name: "[PERSON_1] deposition",
          status: "open",
          priority: "high",
          dueDate: "2026-02-01",
          matterId: WORKSPACE_ID,
          matterName: "[PERSON_1] estate",
          matterReference: "2026-014",
        },
      ],
      nextCursor: null,
    });
  });

  // list_time_entries (list mode) runs through the structured egress pipeline,
  // so in anonymized mode each entry's narrative is redacted under its matter's
  // workspace scope before it leaves Stella. A null userId keeps the user-name
  // lookup from running, so only the narrative is pushed.
  test("list_time_entries anonymizes narratives in anonymized mode", async () => {
    anonymizeTextFieldsMock.mockResolvedValue(
      Result.ok({
        entityCount: 1,
        fields: ["Call with [PERSON_1]"],
      }),
    );

    const result = await handleMcpToolCall({
      args: { matter_id: WORKSPACE_ID },
      context: createBillingContext({
        scopedDb: createSelectListScopedDb([
          {
            id: TIME_ENTRY_ID,
            activityGroup: "client",
            entityId: "00000000-0000-4000-8000-0000000e0001",
            entityReference: {
              type: "available",
              id: "00000000-0000-4000-8000-0000000e0001",
            },
            userId: null,
            dateWorked: "2026-02-01",
            durationMinutes: 60,
            billedMinutes: 60,
            rateAtEntry: 25_000,
            currency: "EUR",
            narrative: "Call with John Smith",
            narrativeLanguage: null,
            invoiceNarrative: null,
            billable: true,
            noCharge: false,
            status: "draft",
          },
        ]),
      }),
      mode: "anonymized",
      toolName: "list_time_entries",
    });

    const anonymizeInput = anonymizeTextFieldsMock.mock.calls.at(-1)?.[0];
    expect(anonymizeInput).toMatchObject({
      fields: ["Call with John Smith"],
      workspaceId: WORKSPACE_ID,
    });

    expect(parseToolPayload(result)).toEqual({
      visibility: "all_entries",
      entries: [
        {
          id: TIME_ENTRY_ID,
          workspaceId: WORKSPACE_ID,
          activityGroup: "client",
          entityId: "00000000-0000-4000-8000-0000000e0001",
          entityReference: {
            type: "available",
            id: "00000000-0000-4000-8000-0000000e0001",
          },
          userId: null,
          userName: null,
          dateWorked: "2026-02-01",
          durationMinutes: 60,
          billedMinutes: 60,
          rateAtEntry: 25_000,
          currency: "EUR",
          narrative: "Call with [PERSON_1]",
          narrativeLanguage: null,
          invoiceNarrative: null,
          billable: true,
          noCharge: false,
          status: "draft",
        },
      ],
      nextCursor: null,
    });
  });

  // save_time_entry merges create and update. An update (time_entry_id present)
  // with no other field is a no-op the caller almost certainly did not intend;
  // the cross-field schema rejects it before touching the database.
  test("save_time_entry rejects an update with no changes", async () => {
    const result = await handleMcpToolCall({
      args: { time_entry_id: TIME_ENTRY_ID },
      context: createBillingContext(),
      toolName: "save_time_entry",
    });

    expectValidationMessage(
      result,
      "Conflict: Provide at least one change to the time entry.",
    );
  });

  // Time-and-billing tools carry FEATURE_TIME_BILLING; get_usage carries
  // FEATURE_USAGE. The gate hides a flagged tool from the list and rejects its
  // dispatch when the flag is off outside dev. Both flags are flipped in place
  // and restored in a finally so the change cannot leak into a neighbour.
  const withBillingFlags = async (
    {
      featureTimeBilling,
      featureUsage,
      localDevOpen,
    }: {
      featureTimeBilling: boolean;
      featureUsage: boolean;
      localDevOpen: boolean;
    },
    run: () => Promise<void>,
  ) => {
    const previousTimeBilling = env.FEATURE_TIME_BILLING;
    const previousUsage = env.FEATURE_USAGE;
    testState.setConfig("FEATURE_TIME_BILLING", featureTimeBilling);
    testState.setConfig("FEATURE_USAGE", featureUsage);
    const restoreRuntimeMode = setRuntimeModeForTesting({
      mode: localDevOpen ? RUNTIME_MODE.open : RUNTIME_MODE.strict,
    });
    try {
      await run();
    } finally {
      testState.setConfig("FEATURE_TIME_BILLING", previousTimeBilling);
      testState.setConfig("FEATURE_USAGE", previousUsage);
      restoreRuntimeMode();
    }
  };

  test("hides time-and-billing tools when FEATURE_TIME_BILLING is off outside dev", async () => {
    await withBillingFlags(
      { featureTimeBilling: false, featureUsage: true, localDevOpen: false },
      async () => {
        const toolNames = (await listMcpTools(createBillingContext())).map(
          (tool) => tool.name,
        );

        expect(toolNames).not.toContain("list_time_entries");
        expect(toolNames).not.toContain("save_time_entry");
        // Untagged tools stay listed.
        expect(toolNames).toContain("list_matters");
      },
    );
  });

  test("lists time-and-billing tools once FEATURE_TIME_BILLING is on", async () => {
    await withBillingFlags(
      { featureTimeBilling: true, featureUsage: true, localDevOpen: false },
      async () => {
        const toolNames = (await listMcpTools(createBillingContext())).map(
          (tool) => tool.name,
        );

        expect(toolNames).toContain("list_time_entries");
        expect(toolNames).toContain("save_time_entry");
        expect(toolNames).toContain("delete_time_entry");
      },
    );
  });

  test("rejects dispatch of save_time_entry when FEATURE_TIME_BILLING is off outside dev", async () => {
    await withBillingFlags(
      { featureTimeBilling: false, featureUsage: true, localDevOpen: false },
      async () => {
        const recordAuditEvent = createRecordAuditEventMock();
        const result = await handleMcpToolCall({
          args: {
            matter_id: WORKSPACE_ID,
            document_id: "00000000-0000-4000-8000-0000000e0001",
            date_worked: "2026-02-01",
            timezone_id: "Europe/Prague",
            duration_minutes: 60,
            narrative: "Call with client",
          },
          context: createBillingContext({ recordAuditEvent }),
          toolName: "save_time_entry",
        });

        expectErrorEnvelope(result, {
          code: "feature_disabled",
          message: "This feature is not enabled on this deployment",
          hint: featureDisabledHint("FEATURE_TIME_BILLING"),
        });
        // The gate short-circuits before the backing handler runs, so no audit
        // row is written by guessing the tool name.
        expect(recordAuditEvent).not.toHaveBeenCalled();
      },
    );
  });

  // get_usage is gated by FEATURE_USAGE, independently of FEATURE_TIME_BILLING:
  // with time-billing on but usage off, the billing tools list but get_usage
  // does not, and its dispatch is rejected.
  test("gates get_usage on FEATURE_USAGE independently of FEATURE_TIME_BILLING", async () => {
    await withBillingFlags(
      { featureTimeBilling: true, featureUsage: false, localDevOpen: false },
      async () => {
        const toolNames = (await listMcpTools(createBillingContext())).map(
          (tool) => tool.name,
        );
        expect(toolNames).toContain("list_time_entries");
        expect(toolNames).not.toContain("get_usage");

        const result = await handleMcpToolCall({
          args: {},
          context: createBillingContext(),
          toolName: "get_usage",
        });
        expectErrorEnvelope(result, {
          code: "feature_disabled",
          message: "This feature is not enabled on this deployment",
          hint: featureDisabledHint("FEATURE_USAGE"),
        });
      },
    );

    await withBillingFlags(
      { featureTimeBilling: true, featureUsage: true, localDevOpen: false },
      async () => {
        const toolNames = (await listMcpTools(createBillingContext())).map(
          (tool) => tool.name,
        );
        expect(toolNames).toContain("get_usage");
      },
    );
  });

  // --- Destructive-op confirm guardrail --------------------------------

  // Confirmation is resolved from each registry definition before dispatch.
  test("delete_document refuses to run without confirm: true", async () => {
    const result = await handleMcpToolCall({
      args: { document_id: "00000000-0000-4000-8000-0000000e0001" },
      context: createContext(),
      toolName: "delete_document",
    });

    expectErrorEnvelope(result, {
      code: "confirmation_required",
      message:
        "delete_document is an irreversible operation and was called without confirmation",
      hint: "This operation is irreversible. Confirm with the human user, then retry with confirm: true.",
    });
  });

  test("delete_document clears the confirm gate when confirm is true", async () => {
    // confirm: true clears the guardrail; the call proceeds to the handler,
    // which 404s the unknown entity — proving the gate no longer short-circuits
    // and that the handler tolerates the extra confirm arg.
    const result = await handleMcpToolCall({
      args: {
        document_id: "00000000-0000-4000-8000-0000000e0404",
        confirm: true,
      },
      context: createContext(),
      toolName: "delete_document",
    });

    expectErrorEnvelope(result, {
      code: "not_found",
      message: "Document not found or not accessible",
    });
  });

  test("organization settings reach validation without confirmation", async () => {
    const result = await handleMcpToolCall({
      args: {},
      context: createContext(),
      toolName: "update_organization_settings",
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["message"]).toBe(
      "Unrecognised: Provide at least one setting to change.",
    );
  });

  test("member removal requires human confirmation", async () => {
    const result = await handleMcpToolCall({
      args: {
        matter_id: "00000000-0000-4000-8000-0000000e0001",
        user_id: "user_2",
      },
      context: createContext(),
      toolName: "remove_matter_member",
    });

    expectErrorEnvelope(result, {
      code: "confirmation_required",
      message:
        "remove_matter_member is an irreversible operation and was called without confirmation",
      hint: "This operation is irreversible. Confirm with the human user, then retry with confirm: true.",
    });
  });

  test("confirmed member removal reaches the handler", async () => {
    const result = await handleMcpToolCall({
      args: {
        matter_id: "00000000-0000-4000-8000-0000000e0404",
        user_id: "user_2",
        confirm: true,
      },
      context: createContext(),
      toolName: "remove_matter_member",
    });

    expectErrorEnvelope(result, {
      code: "not_found",
      message: "Matter not found or not accessible",
    });
  });

  // A guessed tool name reports unknown_tool rather than a bare string, so an
  // agent can branch on the code.
  test("dispatching an unknown tool returns the unknown_tool envelope", async () => {
    const result = await handleMcpToolCall({
      args: {},
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "not_a_real_tool",
        "names a tool no set registers",
      ),
    });

    expectErrorEnvelope(result, {
      code: "unknown_tool",
      message: "Unknown tool: not_a_real_tool",
      hint: "Call tools/list for the tools available to this session.",
    });
  });

  test("law mode answers a write or capability call with unknown_tool", async () => {
    // Not `feature_disabled`: the surface never advertised these, so the
    // registry's standard miss is the honest answer and the hint points the
    // agent back at tools/list.
    for (const toolName of [
      "read_capability",
      "write_capability",
      "create_document",
    ]) {
      const result = await handleMcpToolCall({
        args: {},
        context: createContext(),
        mode: "law",
        toolName: uncheckedMcpToolName(
          toolName,
          "names a tool law mode does not serve, with no input",
        ),
      });

      expectErrorEnvelope(result, {
        code: "unknown_tool",
        message: `Unknown tool: ${toolName}`,
        hint: "Call tools/list for the tools available to this session.",
      });
    }
  });

  test("documents mode admits only the canonical version-upload lifecycle", async () => {
    for (const capability of [
      "uploads.create",
      "uploads.update",
      "uploads.delete",
    ]) {
      expect(isDocumentsMcpCapabilityAllowed({ capability })).toBe(true);
    }
    expect(
      isDocumentsMcpCapabilityAllowed({ capability: "matters.create" }),
    ).toBe(false);

    const result = await handleMcpToolCall({
      args: { capability: "matters.create", input: {} },
      context: createContext(),
      mode: "documents",
      toolName: "write_capability",
    });
    expectErrorEnvelope(result, {
      code: "feature_disabled",
      message: "This capability is not available on the documents MCP surface",
      hint: "Use one of the upload lifecycle operations exposed by the document upload panel.",
    });
  });
});

/**
 * The dispatch-level unknown-key backstop. Every curated tool derives its
 * advertised schema from the `v.strictObject` its handler parses, so this guard
 * is redundant for them by construction; it exists so a tool that ever bypasses
 * that path still cannot silently swallow a typo. Exercised against fabricated
 * schemas, which is the case the registry itself cannot produce.
 */
describe("research website note tools", () => {
  const note = {
    id: toSafeId<"chatBrowserSiteNote">("01990000-0000-7000-8000-0000000000a1"),
    kind: "works" as const,
    step: "search form",
    text: "The advanced form filters by court and date.",
    confirmedAt: "2026-11-25T10:00:00.000Z",
  };

  test("read_site_notes answers one website's notes by its origin", async () => {
    const read = mock(async () => Result.ok([note]));
    const result = await handleMcpToolCall({
      args: { url: "https://research.example.org/search?q=1" },
      context: createContext({
        testDependencies: { readBrowserSiteNotes: read },
      }),
      toolName: "read_site_notes",
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      origin: "https://research.example.org",
      notes: [note],
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "https://research.example.org" }),
    );
  });

  test("save_site_notes answers the website's notes and each refused change", async () => {
    const output = {
      origin: "https://research.example.org",
      notes: [note],
      issues: [
        {
          index: 1,
          code: "site_note_email" as const,
          reason: "A site note cannot name an e-mail address.",
        },
      ],
      pruned: [],
    };
    const result = await handleMcpToolCall({
      args: {
        url: "https://research.example.org/search",
        changes: [
          {
            type: "add",
            kind: "works",
            step: "search form",
            text: "The advanced form filters by court and date.",
          },
          {
            type: "add",
            kind: "works",
            step: "contact",
            text: "Write to helpdesk@example.org.",
          },
        ],
      },
      context: createContext({
        testDependencies: {
          saveBrowserSiteNotes: async () =>
            Result.ok({ type: "saved" as const, output }),
        },
      }),
      toolName: "save_site_notes",
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual(output);
  });

  test("an address that is not HTTPS is a validation error naming the fix", async () => {
    const result = await handleMcpToolCall({
      args: { url: "http://research.example.org/" },
      context: createContext(),
      toolName: "read_site_notes",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("validation_error");
  });
});

describe("undeclared-argument backstop", () => {
  const fakeToolSchema = {
    type: "object",
    properties: {
      matter_id: { type: "string", description: "Matter ID" },
      limit: { type: "integer", description: "Max rows" },
    },
    required: ["matter_id"],
    additionalProperties: false,
  } as const;

  test("accepts exactly the declared keys", () => {
    expect(
      findUndeclaredArguments({
        args: { matter_id: WORKSPACE_ID, limit: 10 },
        inputSchema: fakeToolSchema,
      }),
    ).toBeUndefined();
  });

  test("names every undeclared key, with a did-you-mean for case/underscore slips", () => {
    expect(
      findUndeclaredArguments({
        args: { matter_id: WORKSPACE_ID, matterId: WORKSPACE_ID, bogus: 1 },
        inputSchema: fakeToolSchema,
      }),
    ).toEqual({
      declared: ["matter_id", "limit"],
      undeclared: [
        { key: "matterId", suggestion: "matter_id" },
        { key: "bogus", suggestion: undefined },
      ],
    });
  });

  test("a no-property schema declares nothing, so any key is undeclared", () => {
    expect(
      findUndeclaredArguments({
        args: { anything: true },
        inputSchema: { type: "object" },
      }),
    ).toEqual({
      declared: [],
      undeclared: [{ key: "anything", suggestion: undefined }],
    });
  });

  test("an explicitly open schema keeps its open contract", () => {
    expect(
      findUndeclaredArguments({
        args: { passthrough: true },
        inputSchema: { type: "object", additionalProperties: true },
      }),
    ).toBeUndefined();
  });

  test("dispatch rejects an undeclared key before the handler runs", async () => {
    const result = await handleMcpToolCall({
      args: { matterId: WORKSPACE_ID },
      context: createContext(),
      toolName: uncheckedMcpToolName(
        "list_tasks",
        "sends matterId, the camelCase key dispatch refuses",
      ),
    });

    const error = validationEnvelope(result);
    expect(error["code"]).toBe("validation_error");
    expect(error["message"]).toBe("Unknown parameter: `matterId`.");
    expect(error["issues"]).toEqual([
      {
        path: "matterId",
        reason: "unknown_parameter",
        message: "Unknown parameter `matterId`; did you mean `matter_id`?",
      },
    ]);
  });
});

// timeout: initializes the PGlite tenant schema before dispatch.
test("a document review pins one checklist, queues only its target and reads persisted findings in panel order", async () => {
  const { exerciseDocumentReviewTools } =
    await import("@/api/tests/helpers/mcp-document-review");
  for (const mode of ["default", "anonymized"] as const) {
    const tools = await listMcpTools(createBillingContext(), mode);
    const names = tools.map((tool) => tool.name);
    expect(names).not.toContain("run_document_review");
    expect(names).not.toContain("read_document_review");
    if (mode === "default") {
      const matter = tools.find((tool) => tool.name === "run_playbook");
      expect(matter?.description).toContain("matter-wide");
      expect(matter?.description).not.toContain("run_document_review");
    }
  }
  await exerciseDocumentReviewTools(handleMcpToolCall);
}, 120_000);

/**
 * Tools with an output schema that no test in this file has yet called to a
 * success through `handleMcpToolCall`, so no real result of theirs is read
 * against the schema a client validates it with. The list only shrinks: a
 * test that reaches one of them removes it here.
 */
const OUTPUT_CHECK_PENDING: readonly string[] = [
  "add_matter_member",
  "compare_documents",
  "compare_documents_download",
  "configure_template_fields",
  "create_organization",
  "create_reader_annotation",
  "create_template",
  "delete_clause",
  "delete_contact",
  "delete_document",
  "delete_matter",
  "delete_reader_annotation",
  "delete_task",
  "delete_time_entry",
  "describe_capability",
  "fill_template",
  "get_usage",
  "link_matter_contact",
  "list_capabilities",
  "list_case_law_courts",
  "list_clauses",
  "list_documents",
  "list_invoices",
  "list_matters",
  "list_playbooks",
  "list_reader_annotations",
  "list_templates",
  "mint_web_handoff",
  "open_case_law_decision",
  "open_document_version_upload",
  "open_file_comparison",
  "prepare_feedback",
  "prepare_file_comparison",
  "prepare_file_comparison_from_links",
  "preview_cited_provision",
  "preview_template_conditions",
  "read_capability",
  "read_case_law_decision_blocks",
  "read_contact",
  "read_guidance",
  "reformat_into_template",
  "reformat_into_template_download",
  "remove_matter_member",
  "resolve_case_law_decision",
  "resolve_law_citation",
  "resolve_rate",
  "run_playbook",
  "save_clause",
  "save_contact",
  "save_document",
  "save_filled_template",
  "save_playbook",
  "save_time_entry",
  "search_boe_legislation",
  "search_guidance",
  "set_field_value",
  "set_practice_jurisdictions",
  "submit_feedback",
  "update_organization_settings",
  "update_reader_annotation",
  "upload_document_version",
  "verify_quote",
  "write_capability",
];

/**
 * Set when the census test below runs, so a name filter that leaves it out
 * leaves the census out too.
 */
let outputCensusRequested = false;

const OWNED_DELIVERY_FIXTURE_EXPIRY = "2099-01-01T00:00:00.000Z";

test("reports the text size limit for an owned file delivery", async () => {
  const context = createContext();
  const delivery = (
    await describeFileDelivery({
      fileName: "agreement.pdf",
      contentType: "application/pdf",
      sizeBytes: FILE_DELIVERY_TEXT_MAX_BYTES + 1,
      sha256: "a".repeat(64),
      downloadUrl: "https://files.example.test/agreement",
      expiresAt: OWNED_DELIVERY_FIXTURE_EXPIRY,
      owner: {
        organizationId: context.organizationId,
        userId: context.userId,
        source: {
          type: "temporary",
          uploadId: toSafeId<"fileComparisonUpload">(
            "00000000-0000-4000-8000-000000000001",
          ),
        },
      },
    })
  ).unwrap();
  const result = await handleMcpToolCall({
    args: { download_url: delivery.downloadUrl, text_cursor: 0 },
    context,
    toolName: "read_file_delivery_text",
  });
  expect(result.structuredContent).toEqual({ text: { status: "too_large" } });
});

test("search_memory answers an outside client with a firm memory in full", async () => {
  const context = createContext();
  const updatedAt = new Date("2026-12-14T12:00:00.000Z");
  const answers = [
    { enabled: true, inAnswers: true },
    [
      {
        id: toSafeId<"aiMemory">("mem_1"),
        scope: "organization",
        kind: "fact",
        status: "active",
        content: "Firm uses OSCOLA",
        workspaceId: null,
        pinned: true,
        updatedAt,
        createdAtCursor: updatedAt.toISOString(),
      },
    ],
  ];
  const result = await handleMcpToolCall({
    args: { query: "OSCOLA" },
    context: {
      ...context,
      featureAccessSnapshot: createFeatureAccessSnapshot({
        organizationId: context.organizationId,
        userId: context.userId,
        decisions: new Map([
          [
            AI_MEMORY_FEATURE_ID,
            decideFeatureAccess({
              registry: FEATURE_REGISTRY,
              featureId: AI_MEMORY_FEATURE_ID,
              organizationId: context.organizationId,
              userId: context.userId,
              membership: true,
              deploymentEnabled: true,
              user: { email: "member@example.test", emailVerified: true },
              grants: {},
            }),
          ],
        ]),
      }),
      safeDb: asTestRaw<SafeDb>(async () => Result.ok(answers.shift())),
    },
    mode: "advanced",
    toolName: SEARCH_MEMORY_TOOL_NAME,
  });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual({
    query: "OSCOLA",
    results: [
      {
        memoryId: "mem_1",
        scope: "organization",
        kind: "fact",
        status: "active",
        content: "Firm uses OSCOLA",
        matterRef: null,
        pinned: true,
        updatedAt: updatedAt.toISOString(),
      },
    ],
    nextCursor: null,
  });
});

test("the library tools answer an outside client from its organization's books", async () => {
  const context = createContext();
  const editionId = "0197fb00-0000-7000-8000-000000000001";
  const sectionId = "0197fb00-0000-7000-8000-000000000002";
  const pageProvenance = [{ pdfPageIndex: 3, printedPage: "11" }];
  const reads = [
    {
      items: [
        {
          sectionId,
          title: "Penalties",
          snippet: "the penalty is due",
          editionId,
          editionLabel: "2nd edition",
          workTitle: "Commentary on leases",
        },
      ],
      truncated: false,
      unreadEditions: { beingRead: 0, withoutText: 0 },
    },
    new Map([
      [sectionId, { path: ["Part one"], pageProvenance, matchOffset: 0 }],
    ]),
    {
      type: "found",
      title: "Penalties",
      plainText: "Where rent is late, the penalty is due.",
      pageProvenance,
      editionId,
      editionLabel: "2nd edition",
      editorialCutoffDate: "2025-01-01",
      workTitle: "Commentary on leases",
      prevSection: null,
      nextSection: null,
    },
  ];
  const outside = {
    context: {
      ...context,
      safeDb: asTestRaw<SafeDb>(async () => Result.ok(reads.shift())),
    },
    mode: "advanced",
  } as const;

  const found = await handleMcpToolCall({
    ...outside,
    args: { query: "penalty" },
    toolName: SEARCH_LIBRARY_TOOL_NAME,
  });
  expect(found.isError).not.toBe(true);
  expect(found.structuredContent).toMatchObject({
    hits: [
      { sectionId, book: "Commentary on leases", pages: { printed: "11" } },
    ],
  });
  const read = await handleMcpToolCall({
    ...outside,
    args: { section_id: sectionId },
    toolName: READ_LIBRARY_SECTION_TOOL_NAME,
  });
  expect(read.isError).not.toBe(true);
  expect(read.structuredContent).toMatchObject({
    text: expect.stringContaining("Where rent is late, the penalty is due."),
  });
});

// Tests may run in any order (a seeded shuffle runs them out of order), so
// the census test only asks for the census, which is read once every test of
// the file has run.
test("every tool with an output schema has a success read against it here", () => {
  outputCensusRequested = true;
});

afterAll(() => {
  if (!outputCensusRequested) {
    return;
  }
  const advertised = new Set(
    MCP_MODES.flatMap((mode) =>
      listStaticMcpToolDefinitions(mode)
        .filter(
          ({ name }) =>
            resolveMcpToolOutputContract(name, mode)?.outputSchema !==
            undefined,
        )
        .map(({ name }) => name),
    ),
  );
  const pending = new Set(OUTPUT_CHECK_PENDING);
  expect(
    [...advertised]
      .filter((name) => !outputCheckedTools.has(name) && !pending.has(name))
      .toSorted(),
    "Call each of these tools to a success through handleMcpToolCall (run the whole file; a name filter skips the calls)",
  ).toEqual([]);
  expect(
    [...pending].filter((name) => outputCheckedTools.has(name)).toSorted(),
    "These tools now have a checked success: remove them from OUTPUT_CHECK_PENDING",
  ).toEqual([]);
  expect(
    [...pending].filter((name) => !advertised.has(name)).toSorted(),
    "These names advertise no output schema: remove them from OUTPUT_CHECK_PENDING",
  ).toEqual([]);
});
