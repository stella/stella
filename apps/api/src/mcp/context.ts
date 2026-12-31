import { panic, Result } from "better-result";

import {
  AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
  AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
} from "@stll/api-contract/ai-client-access";
import type { getLawTextBlock, searchConsolidatedLegislation } from "@stll/boe";
import type { runEntityCheck } from "@stll/business-registries/entity-checks";
import {
  type ReadOutcome,
  readPresent,
  readUnavailable,
} from "@stll/case-law-ingestion-core/read-outcome";
import type { PermissionInput } from "@stll/permissions";
import type { listSkillMetadata } from "@stll/skills";

import { rlsDb } from "@/api/db/root";
import type { Transaction } from "@/api/db/root";
import { safeDbFromScoped } from "@/api/db/safe-db";
import type { SafeDb, SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
import {
  createExplicitSafeDb,
  createExplicitScopedDb,
  createMembershipSafeDb,
  createMembershipScopedDb,
  TRANSACTION_DEADLINE,
} from "@/api/db/scoped";
import type {
  RlsDatabase,
  SnapshotSafeDb,
  TransactionDeadline,
} from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import type { readGatedDecisionCitationDigest } from "@/api/handlers/case-law/decisions/citation-digest";
import type { readGatedDecisionCitations } from "@/api/handlers/case-law/decisions/citation-passages";
import type { readCaseLawCoverageHandler } from "@/api/handlers/case-law/decisions/coverage";
import type {
  readGatedDecisionWithDocument,
  readsSharedPublicLawCorpus,
} from "@/api/handlers/case-law/decisions/get-deferred-document";
import type { readDecisionReaderSource } from "@/api/handlers/case-law/decisions/reader";
import type {
  listCaseLawProvisionDecisions,
  readCaseLawServingTarget,
  searchDecisionsHandler,
} from "@/api/handlers/case-law/decisions/search";
import type { CountedCourtVocabulary } from "@/api/handlers/case-law/decisions/shelf-courts";
import type { resolveAnnotationTarget } from "@/api/handlers/legal-reader/annotations/document-blocks";
import type { admitLawRead } from "@/api/handlers/legal-resolve/admission";
import type { resolveDecision } from "@/api/handlers/legal-resolve/decision";
import type { resolveLawCitation } from "@/api/handlers/legal-resolve/law";
import type {
  resolveStatuteExpression,
  resolveStatuteWorkVersion,
} from "@/api/handlers/legislation/by-eli";
import type { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import type { readProvisionHistoryHandler } from "@/api/handlers/legislation/provision-history";
import type { readProvisionPreviewHandler } from "@/api/handlers/legislation/provision-preview";
import type { readLegislationProvisionVersions } from "@/api/handlers/legislation/provision-versions";
import type { searchLegislationHandler } from "@/api/handlers/legislation/search";
import type { listStatuteVersionsHandler } from "@/api/handlers/legislation/versions";
import type { configureTemplateFields } from "@/api/handlers/templates/configure-template-fields-service";
import type { readWorkspaceHandler } from "@/api/handlers/workspaces/get";
import type { readOverviewHandler } from "@/api/handlers/workspaces/read-overview";
import type { readWorkspaceContactsHandler } from "@/api/handlers/workspaces/workspace-contacts-read";
import type { readWorkspaceMembersHandler } from "@/api/handlers/workspaces/workspace-members-read";
import { resolveAgentAuditExecution } from "@/api/lib/agent-audit-principal";
import type {
  loadOrgAIConfig,
  OrgAIConfigReader,
  OrgSettingsForAuth,
} from "@/api/lib/ai-config-loader";
import type { MemberCallsDeps } from "@/api/lib/ai-execution/member-action";
import type { loadAnonymizationAllowlistCanonicalsByWorkspace } from "@/api/lib/anonymization-allowlist";
import type { loadAnonymizationGazetteerEntriesByWorkspace } from "@/api/lib/anonymization-blacklist";
import { createAuditRecorder } from "@/api/lib/audit-log";
import type { AuditExecutionContext, AuditRecorder } from "@/api/lib/audit-log";
import {
  featureAccessSnapshotFromAuthorization,
  resolveCredentialMemberAdmission,
} from "@/api/lib/auth";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import { mcpCredentialAiClientLookup } from "@/api/lib/auth/ai-client-connection";
import type { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { checkDemoAccountOperation } from "@/api/lib/auth/demo-account";
import type { ResolveCredentialMemberAuthorization } from "@/api/lib/auth/member-authorization";
import type { AdmittedMcpSession } from "@/api/lib/auth/oauth-grant-admission";
import { TWO_FACTOR_SETUP_REQUIRED_MESSAGE } from "@/api/lib/auth/organization-grant-guard";
import {
  recordAiClientRefusal,
  recordTwoFactorRefusal,
} from "@/api/lib/auth/organization-refusal-audit";
import { checkReviewAccountOrganization } from "@/api/lib/auth/review-account";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { createTimeEntryHandler } from "@/api/lib/billing/time-entry-insert";
import type { SafeId } from "@/api/lib/branded-types";
import {
  availableRegistryHandlersForOrg,
  getOrganizationRegistryDispatch,
} from "@/api/lib/business-registries/credentials";
import type {
  BusinessRegistrySlug,
  executeRegistryLookup,
} from "@/api/lib/business-registries/dispatch";
import type { runSanctionsCheck } from "@/api/lib/business-registries/sanctions-check";
import type { readDecisionReviews } from "@/api/lib/case-law/decision-reviews";
import type { readPublicDecisionSummaries } from "@/api/lib/case-law/decision-summaries";
import type { readPreferredLanguageVersionIds } from "@/api/lib/case-law/language-alternates";
import type {
  readCaseLawProvisionScope,
  readProvisionWorkLinked,
} from "@/api/lib/case-law/provision-filter";
import type { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import type {
  readBrowserSiteNotes,
  saveBrowserSiteNotes,
} from "@/api/lib/chat/browser-site-notes/store";
import { aiClientRefuses } from "@/api/lib/db/ai-client-access";
import { twoFactorRefuses } from "@/api/lib/db/two-factor-access";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import type { loadLatestApprovedVersion } from "@/api/lib/document-review/approved-playbook-versions";
import type { enqueueDocumentReviewRun } from "@/api/lib/document-review/run-queue";
import type { createPlaybookTableRuns } from "@/api/lib/document-review/table-run-create";
import type { createEntityFromBufferOnce } from "@/api/lib/entities/create-from-buffer";
import type {
  CurrentVersionRead,
  ShownVersion,
} from "@/api/lib/entity-versions/shown-version";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import type { storeFileDelivery } from "@/api/lib/file-delivery/store";
import type { LEGAL_FILE_READERS } from "@/api/lib/files/read-legal-file";
import type { lookupInfoSoudCase } from "@/api/lib/infosoud/client";
import type { CorpusIndexQueryVariant } from "@/api/lib/legal-search/corpus-query-variant-policy";
import type { readVersionBlocks } from "@/api/lib/legal-search/legislation-version-blocks";
import type {
  readServedSoftLaw,
  searchServedSoftLaw,
} from "@/api/lib/legal-search/soft-law-read";
import type { SoftLawReadSurface } from "@/api/lib/legal-search/soft-law-serving";
import type { LegalSearchEngine } from "@/api/lib/legal-search/types";
import { getDisabledNativeToolSlugsFromSettingsRow } from "@/api/lib/mcp-connectors/catalog-metadata";
import { isMemberRole } from "@/api/lib/member-roles";
import type { MemberRole } from "@/api/lib/member-roles";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import type { withMcpPublicReadAdmission } from "@/api/lib/rate-limit/mcp-public-read-admission";
import type { ModelActionAdmitter } from "@/api/lib/rate-limit/model-action-admission";
import {
  brandActorSessionIdentity,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import type { getSearchReader } from "@/api/lib/search/provider";
import type { createStoredTemplate } from "@/api/lib/templates/create-template";
import type { recordTemplateFill } from "@/api/lib/templates/record-use";
import type { renameStoredTemplate } from "@/api/lib/templates/rename-template";
import type {
  decideTemplateConditions,
  templateDecideConditionsLogic,
} from "@/api/lib/templates/template-decide-conditions";
import type {
  describeStoredTemplate,
  fillStoredTemplateDocx,
  fillStoredTemplateWithText,
  fillStoredTemplateWithTextStrict,
} from "@/api/lib/templates/template-fill-service";
import type { writeStoredTemplate } from "@/api/lib/templates/write-template";
import {
  loadOrgWebSearchRow,
  type OrgWebSearchKeyRow,
  resolveWebSearchProvidersResultFromOrgSettingsRow,
} from "@/api/lib/web-search/load-org-keys";
import type { WebSearchDeployConfig } from "@/api/lib/web-search/select-provider";
import type { WebSearchProvider } from "@/api/lib/web-search/types";
import type { withTimeout } from "@/api/lib/with-timeout";
import type { startWorkflow } from "@/api/lib/workflow-queue";
import type { authorizeExtractionStart } from "@/api/lib/workflow/extraction-start-authority";
import type { materializePlaybookRun } from "@/api/lib/workflow/materialize-playbook-run";
import { readAuthorizedWorkspaces } from "@/api/lib/workspaces/authorized-workspace-ids";
import type {
  AdmitAgentRunCall,
  AdmittedAgentRunCall,
} from "@/api/mcp/agent-run-calls";
import type { anonymizeTextFields } from "@/api/mcp/anonymization";
import type { McpCredentialType, McpSession } from "@/api/mcp/auth";
import type { LoadCapabilityEndpoint } from "@/api/mcp/capability-endpoint-types";
import type { consumeInvokeCapabilityRateLimit } from "@/api/mcp/capability-rate-limit";
import { createRunChatScopeReader } from "@/api/mcp/chat-facts";
import type { McpChatTurn, ReadRunChatScope } from "@/api/mcp/chat-facts";
import { McpOrganizationAccessError } from "@/api/mcp/errors";
import type { McpFeatureAccessBindings } from "@/api/mcp/feature-access";
import type { ReformatIntoTemplateDependencies } from "@/api/mcp/reformat-into-template-tool";
import { createRunDocumentCalls } from "@/api/mcp/run-document-calls";
import type { RunDocumentCalls } from "@/api/mcp/run-document-calls";
import type {
  claimTemplatePersistenceRequest,
  fingerprintTemplatePersistenceRequest,
  persistFilledTemplateDocument,
  persistFilledTemplateVersion,
  recordTemplatePersistenceReceipt,
  releaseTemplatePersistenceClaim,
} from "@/api/mcp/template-persistence";
import { TOOL_CONFIRMATION } from "@/api/mcp/tool-confirmation";
import type { ToolConfirmation } from "@/api/mcp/tool-confirmation";
import { createWorkspaceAccessBoundary } from "@/api/mcp/workspace-access-boundary";
import { filterUsableMcpWorkspaces } from "@/api/mcp/workspace-session-scope";

type McpOperationDatabaseScope = {
  /**
   * Add one workspace only when it belongs to the access map captured by this
   * MCP request. Returns false instead of minting scope for an unknown ID.
   */
  pinServerValidatedWorkspaceId: (workspaceId: SafeId<"workspace">) => boolean;
  safeDb: SnapshotSafeDb;
  scopedDb: ScopedDb;
};

export type McpRequestDataAccess = {
  safeDb: SafeDb;
  scopedDb: ScopedDb;
};

export type McpRequestContext = {
  /** Same-database corpus authority captured at member admission. */
  caseLawVisibilityRevision?: string | undefined;
  /** Set by the in-app chat projection; absent on MCP client requests. */
  softLawReadSurface?: SoftLawReadSurface | undefined;
  /**
   * The version of the open document the member of a chat has on screen;
   * absent on MCP client requests. `versionForRead` decides what it means for
   * a read.
   */
  shownVersion?: ShownVersion | undefined;
  /**
   * Told by a read of a document's current version which one that was, from
   * the row its answer is built on; set per call by the in-app chat.
   */
  onCurrentVersionRead?: ((read: CurrentVersionRead) => void) | undefined;
  /** Told once a call of the in-app chat has read `shownVersion`. */
  onShownVersionRead?: (() => void) | undefined;
  /** Explicit seams used by focused MCP tests; production contexts leave these unset. */
  featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
  testDependencies?: {
    loadCapabilityEndpoint?: LoadCapabilityEndpoint;
    readWithdrawnCopies?: typeof readWithdrawnCopyProjection | undefined;
    admitPublicRead?: typeof withMcpPublicReadAdmission;
    featureAccessSnapshot?: FeatureAccessSnapshot | undefined;
    featureAccessBindings?: McpFeatureAccessBindings | undefined;
    /** Replaces the scoped `organization_settings` read, transaction included. */
    loadOrgSettingsForAuth?: (
      reader: OrgAIConfigReader,
    ) => Promise<OrgSettingsForAuth>;
    /** Replaces the AI action owner's collaborators. */
    completionDeps?: (safeDb: SafeDb) => MemberCallsDeps;
    /** Replaces the scoped AI-config read, transaction included. */
    loadOrgAIConfig?: (
      reader: OrgAIConfigReader,
    ) => ReturnType<typeof loadOrgAIConfig>;
    configureTemplateFields?: typeof configureTemplateFields;
    consumeInvokeCapabilityRateLimit?: typeof consumeInvokeCapabilityRateLimit;
    isCapabilityFeatureEnabled?: (feature: string | undefined) => boolean;
    contextFidelityWaivers?: ReadonlyMap<string, string>;
    /** Replaces the shipped skill catalog, for a skill shape no shipped skill has yet. */
    listShippedSkillMetadata?: typeof listSkillMetadata;
    materializePlaybookRun?: typeof materializePlaybookRun;
    authorizeExtractionStart?: typeof authorizeExtractionStart;
    startWorkflow?: typeof startWorkflow;
    enqueueDocumentReviewRun?: typeof enqueueDocumentReviewRun;
    admitDocumentReview?: ModelActionAdmitter;
    loadLatestApprovedVersion?: typeof loadLatestApprovedVersion;
    createPlaybookTableRuns?: typeof createPlaybookTableRuns;
    createTimeEntryHandler?: typeof createTimeEntryHandler;
    readCaseLawCoverageHandler?: typeof readCaseLawCoverageHandler;
    /** Replaces the website-notes store reads and writes. */
    readBrowserSiteNotes?: typeof readBrowserSiteNotes;
    saveBrowserSiteNotes?: typeof saveBrowserSiteNotes;
    searchDecisionsHandler?: typeof searchDecisionsHandler;
    /**
     * The reader every public case-law read of a case-law search call goes
     * through, uncached, so the request work harness measures each statement.
     */
    caseLawPublicReadDb?: Parameters<
      typeof searchDecisionsHandler
    >[0]["caseLawDb"];
    /** The clock a public search is timed on; the engine queue's in tests. */
    publicSearchClock?: () => number;
    listCaseLawProvisionDecisions?: typeof listCaseLawProvisionDecisions;
    /** Reads a provision's citing set once per agent search. */
    readCaseLawProvisionScope?: (
      scope: Omit<
        Parameters<typeof readCaseLawProvisionScope>[1],
        "idSetMax" | "linkScanMax"
      >,
    ) => ReturnType<typeof readCaseLawProvisionScope>;
    /** The search provider, which decides whether a serving target is read. */
    legalSearchProvider?: LegalSearchEngine;
    /** The generation serving a country, as the search reads it. */
    readCaseLawServingTarget?: (
      country: string,
    ) => ReturnType<typeof readCaseLawServingTarget>;
    /** Whether any recorded link names the provision's act. */
    readProvisionWorkLinked?: (
      scope: Parameters<typeof readProvisionWorkLinked>[1],
    ) => ReturnType<typeof readProvisionWorkLinked>;
    corpusIndexQueryVariant?: CorpusIndexQueryVariant;
    /** Every court spelling one corpus country holds, for reading a court filter. */
    readCaseLawCourtNames?: (country: string) => Promise<readonly string[]>;
    /**
     * The counted court vocabulary a court filter reads, below the cache, so a
     * test drives the freshness and caching around it.
     */
    readCountedCaseLawCourtVocabulary?: (
      country: string,
    ) => Promise<CountedCourtVocabulary>;
    readAdmittedCaseLawCourtPage?: (request: {
      country: string;
      after: string | null;
      limit: number;
    }) => Promise<{ courts: string[]; more: boolean }>;
    readGatedDecisionCitations?: typeof readGatedDecisionCitations;
    readGatedDecisionCitationDigest?: typeof readGatedDecisionCitationDigest;
    admitLawRead?: typeof admitLawRead;
    resolveDecision?: typeof resolveDecision;
    readDecisionReviews?: typeof readDecisionReviews;
    resolveLawCitation?: typeof resolveLawCitation;
    readGatedDecisionWithDocument?: typeof readGatedDecisionWithDocument;
    readPublicDecisionSummaries?: typeof readPublicDecisionSummaries;
    readPreferredLanguageVersionIds?: typeof readPreferredLanguageVersionIds;
    readDecisionReaderSource?: typeof readDecisionReaderSource;
    readProvisionPreviewHandler?: typeof readProvisionPreviewHandler;
    readsSharedPublicLawCorpus?: typeof readsSharedPublicLawCorpus;
    searchLegislationHandler?: typeof searchLegislationHandler;
    searchServedSoftLaw?: typeof searchServedSoftLaw;
    readServedSoftLaw?: typeof readServedSoftLaw;
    resolveStatuteExpression?: typeof resolveStatuteExpression;
    resolveStatuteWorkVersion?: typeof resolveStatuteWorkVersion;
    readPublicLegislationHandler?: typeof readPublicLegislationHandler;
    listStatuteVersionsHandler?: typeof listStatuteVersionsHandler;
    readProvisionHistoryHandler?: typeof readProvisionHistoryHandler;
    readLegislationProvisionVersions?: typeof readLegislationProvisionVersions;
    readVersionBlocks?: typeof readVersionBlocks;
    resolveAnnotationTarget?: typeof resolveAnnotationTarget;
    /** Replaces the registered legal file readers, which open stored bytes in a worker. */
    legalFileReaders?: typeof LEGAL_FILE_READERS;
    readWorkspaceHandler?: typeof readWorkspaceHandler;
    readOverviewHandler?: typeof readOverviewHandler;
    readWorkspaceContactsHandler?: typeof readWorkspaceContactsHandler;
    readWorkspaceMembersHandler?: typeof readWorkspaceMembersHandler;
    getSearchReader?: typeof getSearchReader;
    describeStoredTemplate?: typeof describeStoredTemplate;
    executeRegistryLookup?: typeof executeRegistryLookup;
    infoSoudClient?: Parameters<typeof lookupInfoSoudCase>[1];
    runEntityCheck?: typeof runEntityCheck;
    runSanctionsCheck?: typeof runSanctionsCheck;
    searchConsolidatedLegislation?: typeof searchConsolidatedLegislation;
    getLawTextBlock?: typeof getLawTextBlock;
    withTimeout?: typeof withTimeout;
    anonymizeTextFields?: typeof anonymizeTextFields;
    loadAnonymizationAllowlistCanonicalsByWorkspace?: typeof loadAnonymizationAllowlistCanonicalsByWorkspace;
    loadAnonymizationGazetteerEntriesByWorkspace?: typeof loadAnonymizationGazetteerEntriesByWorkspace;
    templateDecideConditionsLogic?: typeof templateDecideConditionsLogic;
    decideTemplateConditions?: typeof decideTemplateConditions;
    fillStoredTemplateDocx?: typeof fillStoredTemplateDocx;
    fillStoredTemplateWithText?: typeof fillStoredTemplateWithText;
    fillStoredTemplateWithTextStrict?: typeof fillStoredTemplateWithTextStrict;
    createStoredTemplate?: typeof createStoredTemplate;
    renameStoredTemplate?: typeof renameStoredTemplate;
    writeStoredTemplate?: typeof writeStoredTemplate;
    safeOutboundFetchBytes?: typeof safeOutboundFetchBytes;
    recordTemplateFill?: typeof recordTemplateFill;
    reformatIntoTemplateDownload?: ReformatIntoTemplateDependencies;
    storeFileDelivery?: typeof storeFileDelivery;
    createEntityFromBufferOnce?: typeof createEntityFromBufferOnce;
    claimTemplatePersistenceRequest?: typeof claimTemplatePersistenceRequest;
    fingerprintTemplatePersistenceRequest?: typeof fingerprintTemplatePersistenceRequest;
    persistFilledTemplateDocument?: typeof persistFilledTemplateDocument;
    persistFilledTemplateVersion?: typeof persistFilledTemplateVersion;
    recordTemplatePersistenceReceipt?: typeof recordTemplatePersistenceReceipt;
    releaseTemplatePersistenceClaim?: typeof releaseTemplatePersistenceClaim;
  };
  auditExecution?: AuditExecutionContext;
  accessibleWorkspaceIds: SafeId<"workspace">[];
  accessibleWorkspaceIdSet: ReadonlySet<string>;
  /**
   * Status of every accessible (non-deleting) workspace, keyed by id. Write
   * tools gate on this to keep archived matters read-only, mirroring the HTTP
   * core's `authorizeWorkspace`, which 404s a workspace whose status the route
   * does not admit ("active" unless it admits archived matters).
   */
  accessibleWorkspaceStatusById: Map<string, AccessibleWorkspace["status"]>;
  /**
   * Every accessible (non-deleting) workspace with its status. The generic
   * capability path (capability executors) needs this to build the
   * `getAccessibleWorkspaces` resolver the safe-handler context carries; existing
   * tools resolve access through `accessibleWorkspaceIdSet` /
   * `accessibleWorkspaceStatusById` and do not read it.
   */
  accessibleWorkspaces: AccessibleWorkspace[];
  /** Resolved transport client IP used by shared gateway/REST abuse budgets. */
  clientIp?: string | null;
  credentialType?: "oauth" | "api-key" | "anonymous";
  clientId?: string | null;
  /** Credential classification copied from the authenticated MCP session. */
  sessionCredentialType?: McpCredentialType | undefined;
  /**
   * The credential's own permission set, when it carries one (machine API
   * keys). Authorization ANDs it with `memberRole` through
   * `hasEffectiveAuthority`; absent means the credential is bounded by its role
   * alone, which is the JWT bearer case.
   */
  credentialPermissions?: PermissionInput | undefined;
  /**
   * Who can confirm tools that need a person's go-ahead
   * (`mcp/tool-confirmation.ts`). Absent means the caller relays it.
   */
  toolConfirmation?: ToolConfirmation | undefined;
  /**
   * OAuth scopes granted to this session (the access token's `scope` claim).
   * capability executors gate each capability on its catalog scope against this
   * list; the session-authed chat projection has no OAuth scopes and passes an
   * empty list (it never dispatches the generic path).
   */
  grantedScopes: readonly string[];
  credential?: McpSession["credential"];
  /**
   * The cloud chat turn a call runs in, set by the chat projection; `null`
   * where that projection was not given one. Absent on the MCP transport.
   * Handlers read it through `resolveMcpChatFacts`.
   */
  chatTurn?: McpChatTurn | null | undefined;
  /** Reads the chat of the run an agent-run credential names. */
  readRunChatScope?: ReadRunChatScope | undefined;
  /** Whether that run may make a call its member approves (`memberApproval`). */
  admitRunCall?: AdmitAgentRunCall | undefined;
  /** Changes to the document that run has open, made by the page showing it. */
  runDocumentCalls?: RunDocumentCalls | undefined;
  /** The run such a call was admitted for, set for its handler alone. */
  runCall?: AdmittedAgentRunCall | undefined;
  /**
   * Registry slugs this org may actually call (credential/deployment available
   * AND enabled for the org). The `lookup_business_registry` list projection narrows its
   * `registry` enum to these and drops the tool when empty, mirroring the
   * in-app chat tool so the MCP surface never advertises a registry the
   * call cannot execute. Read from organization settings and registry
   * credential availability on first use, at most once per request: only
   * discovery narrows by it, so a `tools/call` never pays the settings read and
   * credential decryption behind it.
   *
   * Absent (a synthetic/test context) or an unavailable read leaves the full
   * enum advertised, and the call-time gate stays the backstop. Neither is
   * the same as a present empty list, which means the org can reach no
   * registry and the tool is dropped.
   */
  loadEnabledRegistrySlugs?:
    (() => Promise<ReadOutcome<readonly BusinessRegistrySlug[]>>) | undefined;
  /**
   * The web search provider, loaded on first use within this request only, so
   * a call that does no web search never reads or decrypts the stored key.
   * An error means the settings read failed; an unavailable result names why
   * web search is off (not configured, turned off, or an unreadable key).
   */
  loadWebSearchProvider?:
    (() => Promise<Result<McpWebSearchAvailability, SafeDbError>>) | undefined;
  memberRole: MemberRole;
  billingAccess?: boolean;
  organizationId: SafeId<"organization">;
  /**
   * Build an operation-local database scope whose private pinned-ID list can
   * grow only through its access-map-validating pin method. The generic
   * capability path uses this for its source/target authorization snapshot
   * without exposing a raw privilege-minting array.
   *
   * Session-authenticated chat projections do not dispatch generic
   * capabilities, so their synthetic contexts may omit this factory.
   */
  createOperationDatabaseScope?: (() => McpOperationDatabaseScope) | undefined;
  /** Pin one workspace only after an MCP access/status gate proves it. */
  pinServerValidatedWorkspaceId?:
    ((workspaceId: SafeId<"workspace">) => boolean) | undefined;
  /**
   * The originating gateway HTTP request. Present on the MCP transport path
   * (set by `resolveMcpSessionContext`); absent on the session-authed chat
   * projection, which never dispatches the generic capability path. Only
   * capability executors read it (to synthesize a safe-handler context).
   */
  request?: Request;
  recordAuditEvent: AuditRecorder;
  /**
   * Authority to reach a third-party service (a public register, the BOE API,
   * a court publisher). An MCP transport request holds one: the caller invoked
   * the tool directly. The chat script runner's context never does, so a read
   * a script calls cannot send to a third party; a handler that needs one is
   * declared with `withThirdPartyOutbound`.
   */
  thirdPartyOutboundPermit?: ThirdPartyOutboundPermit | undefined;
  userId: SafeId<"user">;
  userEmail: string;
};

/** Resources built with the caller context but kept outside its authority. */
export type McpRequestResources = McpRequestContext & {
  safeDb: SafeDb;
  scopedDb: ScopedDb;
};

/**
 * Bind how an MCP call was approved to what it records. Transport contexts
 * carry the request needed to rebuild the recorder; chat contexts already
 * receive a recorder whose approval was resolved by the chat gate.
 */
const bindMcpAuditApproval = <TContext extends McpRequestContext>(
  context: TContext,
  approval: NonNullable<AuditExecutionContext["approval"]>,
): TContext => {
  if (context.request === undefined) {
    return context;
  }

  const currentExecution = context.auditExecution;
  const auditExecution: AuditExecutionContext = {
    performer: currentExecution?.performer ?? {
      id: context.userId,
      type: "user",
    },
    trigger: currentExecution?.trigger ?? { type: "direct" },
    ...(currentExecution?.runId !== undefined
      ? { runId: currentExecution.runId }
      : {}),
    approval,
  };

  return {
    ...context,
    auditExecution,
    recordAuditEvent: createAuditRecorder({
      execution: auditExecution,
      organizationId: context.organizationId,
      request: context.request,
      server: null,
      userId: context.userId,
      workspaceId: null,
    }),
  };
};

/** Bind a confirmed MCP call to the authenticated user's approval. */
export const bindApprovedMcpAuditContext = <TContext extends McpRequestContext>(
  context: TContext,
): TContext =>
  bindMcpAuditApproval(context, { status: "approved", userId: context.userId });

/**
 * Let a run's call through: what it records says that the member approved it,
 * and in which request, or that the run's level asked for no approval.
 */
export const bindAdmittedRunCall = <TContext extends McpRequestContext>(
  context: TContext,
  runCall: AdmittedAgentRunCall,
): TContext => ({
  ...bindMcpAuditApproval(
    context,
    runCall.approval.type === "approved"
      ? {
          status: "approved",
          userId: context.userId,
          requestId: runCall.approval.requestId,
        }
      : { status: "not_required", reason: "full_auto" },
  ),
  runCall,
});

type LoadAccessibleMcpWorkspacesOptions = {
  organizationId: SafeId<"organization">;
  scopedDb: ScopedDb;
};

/**
 * Enumerate the workspace metadata MCP's current access maps require, from
 * the authorized-workspace owner in the credential's scoped transaction.
 */
export const loadAccessibleMcpWorkspaces = async ({
  organizationId,
  scopedDb,
}: LoadAccessibleMcpWorkspacesOptions): Promise<AccessibleWorkspace[]> => {
  const outcome = await scopedDb(
    async (tx) => await readAuthorizedWorkspaces(tx, { organizationId }),
  );
  if (outcome.isErr()) {
    const { error } = outcome;
    throw error;
  }
  return outcome.value.workspaces;
};

export type McpWebSearchAvailability =
  | { status: "available"; provider: WebSearchProvider }
  | {
      status: "unavailable";
      reason: "not-configured" | "key-unreadable";
    };

const MCP_WEB_SEARCH_KEY_RESOLUTION_SINK = failureSink({
  event: "mcp.web_search.key_resolution_failed",
  expected: [],
});

export const resolveEnabledMcpWebSearchProvider = async ({
  disabledNativeToolSlugs,
  organizationId,
  row,
  deploy,
}: {
  deploy?: WebSearchDeployConfig;
  disabledNativeToolSlugs: readonly string[] | undefined;
  organizationId: SafeId<"organization">;
  row: OrgWebSearchKeyRow | null | undefined;
}): Promise<McpWebSearchAvailability> => {
  if (disabledNativeToolSlugs?.includes("web-search")) {
    return { status: "unavailable", reason: "not-configured" };
  }
  const resolved = await resolveWebSearchProvidersResultFromOrgSettingsRow(
    organizationId,
    row,
    deploy,
  );
  if (resolved.isErr()) {
    observeFailure(resolved.error, {
      sink: MCP_WEB_SEARCH_KEY_RESOLUTION_SINK,
    });
    return { status: "unavailable", reason: "key-unreadable" };
  }
  if (resolved.value.webSearchProvider === null) {
    return { status: "unavailable", reason: "not-configured" };
  }
  return { status: "available", provider: resolved.value.webSearchProvider };
};

const credentialPermissionContext = (
  session: McpSession,
): Pick<McpRequestContext, "credentialPermissions"> =>
  session.credential?.type === "machine_api_key" ||
  session.credential?.type === "personal_api_key"
    ? { credentialPermissions: session.credential.permissions }
    : {};

export const providerFromMcpWebSearchAvailability = (
  availability: McpWebSearchAvailability,
): WebSearchProvider | null =>
  availability.status === "available" ? availability.provider : null;

/**
 * The web search provider one organization can use, from its settings row
 * (native tool overrides and the stored key) in one scoped read.
 */
const readMcpWebSearchProvider = async ({
  organizationId,
  safeDb,
}: {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
}): Promise<Result<McpWebSearchAvailability, SafeDbError>> => {
  const settings = await safeDb(
    async (tx) => await loadOrgWebSearchRow(tx, organizationId),
  );
  if (Result.isError(settings)) {
    return settings;
  }
  return Result.ok(
    await resolveEnabledMcpWebSearchProvider({
      disabledNativeToolSlugs: getDisabledNativeToolSlugsFromSettingsRow(
        settings.value ?? undefined,
      ),
      organizationId,
      row: settings.value,
    }),
  );
};

const resolveMcpWebHandoffIdentity = (session: McpSession) => {
  const credential = session.credential;
  if (credential?.type === "oauth_client") {
    return { credentialType: "oauth", clientId: credential.clientId } as const;
  }
  const credentialType =
    credential?.type === "machine_api_key" ||
    credential?.type === "personal_api_key"
      ? "api-key"
      : "anonymous";
  return { credentialType, clientId: null } as const;
};

const REGISTRY_NARROWING_SINK = failureSink({
  event: "mcp.registry_narrowing.read_failed",
  expected: [],
});

/**
 * The registries one organization can reach, from its settings and its stored
 * credentials, read in one scoped transaction.
 */
const readEnabledRegistrySlugs = async ({
  organizationId,
  safeDb,
}: {
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
}): Promise<ReadOutcome<readonly BusinessRegistrySlug[]>> => {
  const read = await safeDb(async (tx) => {
    const settings = await tx.query.organizationSettings.findFirst({
      where: { organizationId: { eq: organizationId } },
      columns: { practiceJurisdictions: true, nativeToolOverrides: true },
    });
    const dispatch = await getOrganizationRegistryDispatch({
      organizationId,
      // Same transaction: the credential read joins the settings read.
      scopedDb: async (run) => await run(tx),
    });
    return { dispatch, settings };
  });
  if (Result.isError(read)) {
    observeFailure(read.error, { sink: REGISTRY_NARROWING_SINK });
    return readUnavailable({ kind: "thrown", error: read.error });
  }
  const { dispatch, settings } = read.value;
  return readPresent(
    availableRegistryHandlersForOrg({
      disabledNativeToolSlugs: getDisabledNativeToolSlugsFromSettingsRow(
        settings ?? undefined,
      ),
      dispatch,
    }).map((handler) => handler.slug),
  );
};

type AdmitMcpMemberOptions = {
  session: McpSession;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  resolveAuthorization: ResolveCredentialMemberAuthorization;
  checkAccountOperation: typeof checkDemoAccountOperation;
  checkAccountOrganization: typeof checkReviewAccountOrganization;
  request: Request;
};

const refusedMcpCredentialOf = (
  credential: McpSession["credential"],
): "app_token" | "credential" | "server" => {
  switch (credential?.type) {
    case undefined:
    case "oauth_client":
    case "delegated_user":
      return "app_token";
    case "machine_api_key":
    case "personal_api_key":
      return "credential";
    case "agent_run":
      return "server";
    default:
      credential satisfies never;
      return panic("Unhandled MCP credential");
  }
};

/** The live membership a credential acts as, or why it may not act. */
const admitMcpMember = async ({
  session,
  organizationId,
  userId,
  resolveAuthorization,
  checkAccountOperation,
  checkAccountOrganization,
  request,
}: AdmitMcpMemberOptions) => {
  const authorization = await resolveAuthorization({
    organizationId,
    userId,
    ...(envBase.PUBLIC_LAW_DATABASE_URL === undefined
      ? { caseLawVisibility: "local" }
      : {}),
    // An app's token is covered by single sign-on only through the session
    // that granted it; a key, which has none, through the owner's identity.
    ...(session.credential?.type === "oauth_client"
      ? {
          appGrant: {
            sessionId: session.credential.grantSessionId ?? null,
            grantId: session.credential.grantId ?? null,
            autoConnectIssuerId: session.credential.autoConnectIssuerId ?? null,
          },
        }
      : {}),
    // Read in the same statement: an AI assistant's request costs no query
    // more than any other.
    aiClient: mcpCredentialAiClientLookup(session.credential),
  });
  if (!authorization || authorization.userDeleted) {
    return Result.err(
      new McpOrganizationAccessError({
        message: "User is not a member of this organization",
      }),
    );
  }
  // A machine key and an app's token alike: the key's owner is the member.
  if (twoFactorRefuses(authorization.twoFactorAccess)) {
    await recordTwoFactorRefusal({
      organizationId,
      userId,
      surface: "mcp",
      credential: refusedMcpCredentialOf(session.credential),
      request,
      server: null,
    });
    return Result.err(
      new McpOrganizationAccessError({
        message: TWO_FACTOR_SETUP_REQUIRED_MESSAGE,
        refusal: "two_factor_setup_required",
      }),
    );
  }
  // An AI assistant, by app or by key, of a member the organization does
  // not allow to connect one; stella's own apps and agent runs are never
  // asked (`mcpCredentialAiClientLookup`).
  if (aiClientRefuses(authorization.aiClientAccess)) {
    await recordAiClientRefusal({
      organizationId,
      userId,
      surface: "mcp",
      credential: refusedMcpCredentialOf(session.credential),
      request,
      server: null,
    });
    return Result.err(
      new McpOrganizationAccessError({
        message: AI_CLIENT_ACCESS_NOT_ALLOWED_MESSAGE,
        refusal: AI_CLIENT_ACCESS_NOT_ALLOWED_CODE,
      }),
    );
  }
  const accountOperation = checkAccountOperation(authorization.email);
  const accountAccess = Result.isError(accountOperation)
    ? accountOperation
    : checkAccountOrganization({
        email: authorization.email,
        organizationId,
      });
  if (Result.isError(accountAccess)) {
    return Result.err(
      new McpOrganizationAccessError({
        message: accountAccess.error.message,
      }),
    );
  }
  // OAuth access tokens issued before the member_id claim existed carry none
  // and open on live membership alone. Remove this allowance (require the
  // claim on OAuth client tokens) once every such token has expired, i.e.
  // one maximum access-token lifetime after the claim shipped.
  if (
    session.memberId !== undefined &&
    session.memberId !== authorization.memberId
  ) {
    return Result.err(
      new McpOrganizationAccessError({
        message: "Token was issued for a previous membership",
      }),
    );
  }
  return Result.ok(authorization);
};

/**
 * Whether an open stream's credential still acts as an admitted member: the
 * membership, account and two-factor decision each new request gets
 * (`admitMcpMember`), without building the request's resources. A refusal is
 * `false`; a read that fails rejects, so the caller can tell an outage apart.
 */
export const admitMcpStreamMember = async (
  session: AdmittedMcpSession,
  request: Request,
): Promise<boolean> => {
  const { organizationId, userId } = brandActorSessionIdentity({
    organizationId: session.organizationId,
    userId: session.userId,
  });
  const admitted = await admitMcpMember({
    session,
    organizationId,
    userId,
    resolveAuthorization: resolveCredentialMemberAdmission,
    checkAccountOperation: checkDemoAccountOperation,
    checkAccountOrganization: checkReviewAccountOrganization,
    request,
  });
  return Result.isOk(admitted);
};

/**
 * One MCP operation's databases. A workspace_ids claim is a signed attenuation
 * boundary, not just a tool-discovery hint: once intersected with live
 * authorization it is carried into RLS explicit mode, so root and list queries
 * cannot see another workspace through ordinary membership. Either scope runs
 * under the request's deadline.
 */
export const createMcpOperationDatabases = (
  database: RlsDatabase<Transaction>,
  {
    deadline,
    organizationId,
    serverValidatedWorkspaceIds,
    tokenWorkspaceIds,
    userId,
  }: {
    deadline: TransactionDeadline;
    organizationId: SafeId<"organization">;
    /** Membership pins, filled as the operation proves access to a workspace. */
    serverValidatedWorkspaceIds: readonly SafeId<"workspace">[];
    /** The token's attenuated workspaces; undefined when it carries no claim. */
    tokenWorkspaceIds: SafeId<"workspace">[] | undefined;
    userId: SafeId<"user">;
  },
): Pick<McpOperationDatabaseScope, "safeDb" | "scopedDb"> => {
  if (tokenWorkspaceIds !== undefined) {
    const explicitIdentity = {
      workspaceIds: tokenWorkspaceIds,
      organizationId,
      userId,
      deadline,
    };
    return {
      safeDb: createExplicitSafeDb(database, explicitIdentity),
      scopedDb: createExplicitScopedDb(database, explicitIdentity),
    };
  }
  const databaseIdentity = {
    organizationId,
    serverValidatedWorkspaceIds,
    userId,
    deadline,
  };
  return {
    safeDb: createMembershipSafeDb(database, databaseIdentity),
    scopedDb: createMembershipScopedDb(database, databaseIdentity),
  };
};

export const resolveMcpSessionContext = async (
  session: AdmittedMcpSession,
  {
    clientIp = null,
    request,
    // Admission, not the fail-closed lookup: the two-factor refusal is
    // answered below with what to do next.
    resolveAuthorization = resolveCredentialMemberAdmission,
    checkAccountOperation = checkDemoAccountOperation,
    checkAccountOrganization = checkReviewAccountOrganization,
  }: {
    clientIp?: string | null;
    request: Request;
    resolveAuthorization?: ResolveCredentialMemberAuthorization;
    checkAccountOperation?: typeof checkDemoAccountOperation;
    checkAccountOrganization?: typeof checkReviewAccountOrganization;
  },
): Promise<McpRequestResources> => {
  const { organizationId, userId } = brandActorSessionIdentity({
    organizationId: session.organizationId,
    userId: session.userId,
  });
  const admitted = await admitMcpMember({
    session,
    organizationId,
    userId,
    resolveAuthorization,
    checkAccountOperation,
    checkAccountOrganization,
    request,
  });
  if (Result.isError(admitted)) {
    throw admitted.error;
  }
  const authorization = admitted.value;
  if (!isMemberRole(authorization.role)) {
    panic("User has an invalid member role");
  }
  const auditExecution = resolveAgentAuditExecution({
    credential: session.credential,
    userId,
  });
  const memberRole = authorization.role;
  const bootstrapScopedDb = createMembershipScopedDb(rlsDb, {
    organizationId,
    serverValidatedWorkspaceIds: [],
    userId,
    deadline: TRANSACTION_DEADLINE.request,
  });
  const accessibleWorkspaces = await loadAccessibleMcpWorkspaces({
    organizationId,
    scopedDb: bootstrapScopedDb,
  });
  const usableWorkspaces = filterUsableMcpWorkspaces({
    accessibleWorkspaces,
    tokenWorkspaceIds: session.workspaceIds,
  });
  const usableWorkspaceIds = usableWorkspaces.map((workspace) =>
    brandPersistedWorkspaceId(workspace.id),
  );
  const workspaceAccessBoundary =
    createWorkspaceAccessBoundary(usableWorkspaceIds);
  const hasTokenWorkspaceAttenuation = session.workspaceIds !== undefined;
  const createOperationDatabaseScope = (): McpOperationDatabaseScope => {
    const serverValidatedWorkspaceIds: SafeId<"workspace">[] = [];
    const pinServerValidatedWorkspaceId =
      workspaceAccessBoundary.bindWorkspacePin((workspaceId) => {
        if (
          !hasTokenWorkspaceAttenuation &&
          !serverValidatedWorkspaceIds.includes(workspaceId)
        ) {
          serverValidatedWorkspaceIds.push(workspaceId);
        }
        return true;
      });
    return {
      pinServerValidatedWorkspaceId,
      ...createMcpOperationDatabases(rlsDb, {
        deadline: TRANSACTION_DEADLINE.request,
        organizationId,
        serverValidatedWorkspaceIds,
        tokenWorkspaceIds: hasTokenWorkspaceAttenuation
          ? workspaceAccessBoundary.operationWorkspaceIds()
          : undefined,
        userId,
      }),
    };
  };
  const requestDatabaseScope = createOperationDatabaseScope();
  // The membership read above already carries every feature-access fact, so
  // the snapshot is derived from it rather than read again.
  const featureAccessSnapshot = featureAccessSnapshotFromAuthorization({
    organizationId,
    userId,
    authorization,
  });

  // Read once, on first use within this request: settings and decrypted
  // registry credentials in one scoped transaction.
  let enabledRegistrySlugs:
    Promise<ReadOutcome<readonly BusinessRegistrySlug[]>> | undefined;
  const loadEnabledRegistrySlugs = async () => {
    enabledRegistrySlugs ??= readEnabledRegistrySlugs({
      organizationId,
      safeDb: requestDatabaseScope.safeDb,
    });
    return await enabledRegistrySlugs;
  };
  let webSearchAvailability:
    Promise<Result<McpWebSearchAvailability, SafeDbError>> | undefined;
  const loadWebSearchProvider = async () => {
    webSearchAvailability ??= readMcpWebSearchProvider({
      organizationId,
      safeDb: requestDatabaseScope.safeDb,
    });
    return await webSearchAvailability;
  };

  const webHandoffIdentity = resolveMcpWebHandoffIdentity(session);

  return {
    ...webHandoffIdentity,
    ...(authorization.caseLawVisibilityRevision === undefined
      ? {}
      : { caseLawVisibilityRevision: authorization.caseLawVisibilityRevision }),
    ...(auditExecution ? { auditExecution } : {}),
    ...(session.credential === undefined
      ? {}
      : { credential: session.credential }),
    accessibleWorkspaceIds: usableWorkspaceIds,
    accessibleWorkspaceIdSet: workspaceAccessBoundary.accessibleWorkspaceIdSet,
    accessibleWorkspaceStatusById: new Map(
      usableWorkspaces.map((workspace) => [workspace.id, workspace.status]),
    ),
    accessibleWorkspaces: usableWorkspaces,
    clientIp,
    ...(session.credential === undefined
      ? {}
      : { sessionCredentialType: session.credential.type }),
    createOperationDatabaseScope,
    featureAccessSnapshot,
    ...credentialPermissionContext(session),
    ...(session.credential?.type === "agent_run"
      ? {
          readRunChatScope: createRunChatScopeReader({
            reader: { organizationId, userId },
            readOpenRunChatThread: async (options) =>
              await getDesktopRunnerControl().control.readOpenRunChatThread(
                options,
              ),
            runId: session.credential.runId,
            safeDb: safeDbFromScoped(bootstrapScopedDb),
          }),
          admitRunCall: async (call) =>
            await getDesktopRunnerControl().control.admitRunCall(call),
          runDocumentCalls: createRunDocumentCalls({
            ...getDesktopRunnerControl(),
            owner: { organizationId, userId },
            runId: session.credential.runId,
          }),
          toolConfirmation: TOOL_CONFIRMATION.unavailable,
        }
      : {}),
    loadEnabledRegistrySlugs,
    loadWebSearchProvider,
    grantedScopes: Object.freeze([...session.scopes]),
    memberRole,
    billingAccess: authorization.billingAccess,
    organizationId,
    request,
    recordAuditEvent: createAuditRecorder({
      ...(auditExecution ? { execution: auditExecution } : {}),
      organizationId,
      request,
      server: null,
      userId,
      workspaceId: null,
    }),
    pinServerValidatedWorkspaceId:
      requestDatabaseScope.pinServerValidatedWorkspaceId,
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    safeDb: requestDatabaseScope.safeDb,
    scopedDb: requestDatabaseScope.scopedDb,
    userId,
    userEmail: authorization.email,
  };
};

export const getAccessibleWorkspaceId = ({
  accessibleWorkspaceIdSet,
  workspaceId,
}: {
  accessibleWorkspaceIdSet: ReadonlySet<string>;
  workspaceId: string;
}) =>
  accessibleWorkspaceIdSet.has(workspaceId)
    ? brandPersistedWorkspaceId(workspaceId)
    : null;
