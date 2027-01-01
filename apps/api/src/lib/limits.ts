// parser-output-unchanged: Public corpus address caps and global validation affect HTTP admission only.
import * as v from "valibot";

import {
  AGENT_SKILLS_CHAT_METADATA_MAX,
  CASE_LAW_RESEARCH_COLUMNS_PER_ORGANIZATION_MAX,
  CASE_LAW_RESEARCH_RUN_DECISIONS_MAX,
  CHAT_RICH_PART_LIMITS,
  CLAUSE_NUMBERING_LEVEL_LIMITS,
  ENTITIES_PER_WORKSPACE_MAX,
  ENTITY_NAME_MAX_LENGTH,
  PROPERTIES_PER_WORKSPACE_MAX,
  PROPERTY_DEPENDENCIES_PER_PROPERTY_MAX,
  VIEW_FILTERS_MAX,
  VIEW_SORTS_MAX,
  WORKSPACES_PER_ORGANIZATION_MAX,
} from "@stll/api-contract";
import { SKILL_PROPOSAL_SUMMARY_MAX_CHARS } from "@stll/api-contract/agent-skills";
import { TIME_MINIMUM_UNIT_MINUTES } from "@stll/api-contract/billing";
import {
  CASE_LAW_BROWSE_COURTS_MAX,
  CASE_LAW_BROWSE_LISTING_DEPTH,
} from "@stll/api-contract/case-law-browse-hubs";
import {
  CASE_LAW_RESULT_DEPTH_MAX,
  MCP_GATEWAY_CONNECTORS_MAX,
  MULTIPART_DOCUMENT_MAX_BYTES,
  READER_PAGE_MAX_CHARS,
  READER_PROVISION_ANCHOR_MAX_CHARS,
  READER_PROVISION_ANCHOR_MIN_CHARS,
  SEARCH_HISTORY_IMPORT_MAX,
  SEARCH_HISTORY_TITLE_MAX_LENGTH,
  SEARCH_QUERY_MAX_LENGTH,
  SKILL_RESOURCE_UPLOAD_MAX_BYTES,
  TIME_ENTRIES_APPROVAL_BATCH_MAX,
  UPLOAD_DOCUMENT_MAX_BYTES,
} from "@stll/api-contract/limits";
import { PUBLIC_STATUTE_SEARCH_PAGE_SIZE_MAX } from "@stll/api-contract/search";
import { SSE_HEARTBEAT_INTERVAL_MS } from "@stll/api-contract/sse-heartbeat";
import { BETTER_AUTH_ORGANIZATION_OPTIONS } from "@stll/auth-model";
import {
  CASE_LAW_HEADNOTE_KEYWORDS,
  CASE_LAW_HEADNOTE_MAX_CHARS,
  MCP_CASE_LAW_HEADNOTE_MAX_CHARS,
} from "@stll/case-law-ingestion-core/decision-headnote";
import { CHAT_CONTEXT_FILE_MAX_BYTES } from "@stll/chat-limits";
import { SKILL_PACKAGE_LIMITS } from "@stll/skills/format";
import { DAY_IN_MS } from "@stll/time";

import type { envPublicCorpus } from "@/api/env-public-corpus";
import { SITEMAP_RANGE_ROWS_CEILING } from "@/api/lib/case-law/sitemap-shard-budget";
import { REQUEST_WORK_LIMIT_MS } from "@/api/lib/load/request-time-limits";
import {
  API_RATE_LIMITS,
  MCP_RATE_LIMITS,
  OTP_DELIVERY_RATE_LIMITS,
} from "@/api/lib/rate-limit/budget-config";

export {
  AUTH_RATE_LIMITS,
  API_RATE_LIMITS,
} from "@/api/lib/rate-limit/budget-config";

const VERSIONS_PAGE_SIZE_DEFAULT = 50;
const SITEMAP_PROTOCOL_URL_LIMIT = 50_000;

export const LIMITS = {
  matterNumberPatternMinLength: 1,
  matterNumberPatternMaxLength: 128,
  matterNumberPaddingMin: 1,
  matterNumberPaddingMax: 6,
  timeMinimumUnitMinutesMin: TIME_MINIMUM_UNIT_MINUTES.min,
  timeMinimumUnitMinutesMax: TIME_MINIMUM_UNIT_MINUTES.max,
  timeEditWindowDaysMin: 0,
  legalListsPageSizeDefault: 50,
  legalListsPageSizeMax: 100,
  legalListsPerWorkspace: 200,
  legalListSectionsPerList: 200,
  legalListColumnsPerList: 100,
  legalListItemsPageSizeDefault: 100,
  legalListItemsPageSizeMax: 500,
  legalListSourcesPageSizeDefault: 50,
  legalListSourcesPageSizeMax: 200,
  legalListGenerationSourcesMax: 100,
  legalListGenerationCandidatesMax: 200,
  legalListGenerationCandidateSourcesMax: 10,
  legalListGenerationRunsPageSizeDefault: 20,
  legalListGenerationRunsPageSizeMax: 100,
  legalListVerificationRunsPageSizeDefault: 20,
  legalListVerificationRunsPageSizeMax: 50,
  legalListActivityPageSizeDefault: 50,
  legalListActivityPageSizeMax: 200,
  workspacesCount: WORKSPACES_PER_ORGANIZATION_MAX,
  workspaceNavigationPageSizeDefault: 100,
  workspaceNavigationPageSizeMax: 1000,
  propertiesCount: PROPERTIES_PER_WORKSPACE_MAX,
  /** Sorts one view layout or one list/window request may carry. Deliberately
   *  separate from `propertiesCount`: it also sizes the entity window cursor's
   *  byte budget, which must not grow with the column cap. */
  viewSortsCount: VIEW_SORTS_MAX,
  entitiesCount: ENTITIES_PER_WORKSPACE_MAX,
  entitiesPageSizeDefault: 100,
  entitiesPageSizeMax: 500,
  entitiesWindowSizeDefault: 200,
  entitiesWindowSizeMax: 500,
  /** Top-level filters one view layout or one list/window request may carry;
   *  also the fan-out of any one condition group. Together with the condition
   *  contract's nesting depth this bounds the size of one filter tree. */
  viewFiltersCount: VIEW_FILTERS_MAX,
  /** AI-column inputs one property may depend on: the cap on a create body
   *  and on an update that grows the stored list. */
  propertyDependenciesPerProperty: PROPERTY_DEPENDENCIES_PER_PROPERTY_MAX,
  workflowEntityBatchSize: 500,
  /** Documents one chat cross-document consistency review may send to the
   *  review model. Larger folders remain explicit in coverage as not checked. */
  folderConsistencyReviewDocumentsMax: 20,
  /** Named not-checked documents returned to the chat model. The full count
   *  remains available without allowing a large folder to flood context. */
  folderConsistencyCoverageDocumentsMax: 100,
  /** Descendant rows retained in one folder review snapshot. This mirrors the
   *  workspace's enforced entity cap; the query reads one extra sentinel. */
  folderConsistencySnapshotEntitiesMax: ENTITIES_PER_WORKSPACE_MAX,
  /** Maximum nesting the folder review snapshot follows. A deeper tree is
   *  reported as incomplete instead of turning recursion into an open bound. */
  folderConsistencyTraversalDepthMax: 32,
  /** Levels the move handler walks up an entity's parent chain to prove the
   *  target is not one of its own descendants. A chain still continuing at the
   *  cap refuses the move: a truncated walk cannot prove the absence of a
   *  cycle. */
  entityAncestorWalkDepthMax: 100,
  /** Per-replica concurrency for the legacy workflow worker. The topology
   *  expansion preserves today's budget while every tier still routes here. */
  workflowStandardWorkerConcurrency: 10,
  /** Per-replica budget for the rollout-prepared flex queue. No producer uses
   *  this queue until the separate routing PR lands. */
  workflowFlexWorkerConcurrency: 2,
  /** Per-queue cap for orphan-reconciliation live-job snapshots. Reaching the
   *  cap in either queue skips recovery rather than risking a false orphan. */
  workflowLiveJobScanLimit: 10_000,
  /** Generous cap on versions read for one entity's history panel (newest
   *  first). Versions accumulate one-per-finalize/upload/restore with no
   *  write-side cap; 1000 is far above realistic editing histories. Cursor
   *  pagination is the proper long-term fix. */
  versionsPerEntity: 1000,
  /** Page size for one entity's version-history listing (newest first).
   *  The reader loads the most recent page first and walks older pages via
   *  the `before` cursor, so a heavily-revised entity never loses access to
   *  older versions. */
  versionsPageSizeDefault: VERSIONS_PAGE_SIZE_DEFAULT,
  calendarTasksMax: 200,
  /** Default page size for the signed-in user's assigned tasks. */
  myTasksPageSizeDefault: 50,
  /** Max page size for the signed-in user's assigned tasks. */
  myTasksPageSizeMax: 100,
  /** Max active task assignments that account deletion will reassign in one pass. */
  accountDeletionTaskAssignmentsMax: 500,
  /** Max workspace member candidates returned for account-deletion task handoff. */
  accountDeletionTaskReassignmentCandidatesMax: 2000,
  /** Max entity-link rows returned per direction for one task. */
  taskEntityLinksPerDirectionMax: 200,
  entitySummariesPageSize: 200,
  /** Max per-user limit assignments returned for one organization. */
  usageAssignmentsMax: 1000,
  viewsCount: 20,
  viewTemplatesPerUser: 50,
  /** Per-org cap on saved playbook definitions. Per-playbook size is bounded
   *  by the positions schema's maxItems (200). */
  playbookDefinitionsCount: 100,
  playbookDefinitionsPageSizeDefault: 50,
  playbookDefinitionsPageSizeMax: 100,
  /** Inbox feed page sizes. */
  inboxPageSizeMax: 100,
  signalsPageSizeDefault: 30,
  signalsPageSizeMax: 100,
  /** Attachments per manual request. */
  signalRequestAttachmentsMax: 10,
  /** Notification bell page sizes. The first page fills the panel; older
   *  pages load on demand, so history is never drained at mount. */
  notificationsPageSizeDefault: 20,
  notificationsPageSizeMax: 50,
  /** Addresses one comment may mention. Caps both the lookup and the fan-out
   *  so a pasted address list cannot become a broadcast. */
  mentionTargetsMax: 10,
  /** People the comments of one unsaved document may wait to tell. */
  documentCommentMentionsMax: 200,
  /** Comments one page of a task's conversation returns. */
  taskCommentsPageSize: 100,
  /** Members one announcement may reach. A larger organization is refused
   *  outright rather than announced to a truncated audience. */
  announcementRecipientsMax: 5000,
  /** Per-org cap on the editable document-type taxonomy. The taxonomy is
   *  inherently bounded (a few dozen contract categories), so the list
   *  endpoint returns a plain ordered array rather than a paginated page. */
  documentTypesCount: 100,
  /** Former names one document type remembers. Documents keep the name they
   *  were classified with, so none is ever dropped: a rename past this is
   *  refused. */
  documentTypeFormerNamesCount: 20,
  /** Per-org cap on stored templates, enforced on create. */
  templatesCount: 50,
  templatesPageSizeDefault: 50,
  templatesPageSizeMax: 100,
  styleSetsCount: 100,
  styleSetsPageSizeDefault: 50,
  styleSetsPageSizeMax: 100,
  sellerProfilesPageSizeDefault: 50,
  sellerProfilesPageSizeMax: 100,
  settlementAccountsPageSizeDefault: 50,
  settlementAccountsPageSizeMax: 100,
  vatRatesPageSizeDefault: 50,
  vatRatesPageSizeMax: 100,
  numberSeriesPageSizeDefault: 50,
  numberSeriesPageSizeMax: 100,
  clauseCategoriesCount: 100,
  templateCategoriesCount: 100,
  templateRecipesCount: 100,
  templateRecipeFieldsMax: 50,
  /** Longest `pattern` a template manifest may carry for one field or field
   *  part. The manifest rides inside an uploaded DOCX, so the pattern is
   *  compiled and matched in-process at fill time; a longer one is skipped
   *  rather than compiled. */
  templateFieldPatternMaxLength: 200,
  /** Longest submitted value a manifest `pattern` is matched against. A longer
   *  value is rejected as a field error instead of being matched. */
  templateFieldPatternValueMaxLength: 1000,
  /** Longest block id a reformat role decision may name. */
  reformatRoleBlockIdMaxLength: 64,
  /** Role decisions one reformat call may carry. */
  reformatRoleDecisionsMax: 500,
  /** Checked under the collection tree's lock when one is created or moved. */
  libraryCollectionsPerOrganization: 500,
  libraryCollectionsPerWork: 100,
  /** One export or import may carry an entire organization’s library. */
  clausesPerOrganization: 500,
  clausesPageSizeDefault: 50,
  clausesPageSizeMax: 200,
  shortcutsPerUser: 100,
  agentSkillsPerUser: 100,
  agentSkillsPageSizeDefault: 100,
  agentSkillsPageSizeMax: 250,
  templatePacksPageSizeDefault: 50,
  templatePacksPageSizeMax: 100,
  /** Templates one install request may copy from a pack. */
  templatePackInstallTemplatesMax: 50,
  /** Flat skill catalogue every agent surface serves (the chat system prompt,
   *  template field generators, and the MCP skill tools): team skills
   *  (org-wide) plus the caller's private skills. Kept >=
   *  agentSkillsTeamPerOrganization + agentSkillsPerUser so the catalogue never
   *  truncates and silently hides a skill from the model. */
  agentSkillsChatMetadataMax: AGENT_SKILLS_CHAT_METADATA_MAX,
  /** Per-org cap on team-scoped skills, enforced on create/install. With
   *  agentSkillsPerUser it keeps team (org-wide) + the caller's private skills
   *  within agentSkillsChatMetadataMax (100 + 100 <= 200). Mirrors
   *  mcpCustomConnectorsPerOrgMax kept under its read cap. */
  agentSkillsTeamPerOrganization: 100,
  agentSkillDescriptionMaxChars: SKILL_PACKAGE_LIMITS.descriptionMaxChars,
  agentSkillCompatibilityMaxChars: SKILL_PACKAGE_LIMITS.compatibilityMaxChars,
  agentSkillLicenseMaxChars: SKILL_PACKAGE_LIMITS.licenseMaxChars,
  agentSkillMetadataEntriesMax: SKILL_PACKAGE_LIMITS.metadataEntriesMax,
  agentSkillMetadataKeyMaxChars: SKILL_PACKAGE_LIMITS.metadataKeyMaxChars,
  agentSkillMetadataValueMaxChars: SKILL_PACKAGE_LIMITS.metadataValueMaxChars,
  agentSkillVersionMaxChars: SKILL_PACKAGE_LIMITS.versionMaxChars,
  agentSkillBodyMaxChars: SKILL_PACKAGE_LIMITS.bodyMaxChars,
  agentSkillArchiveFilesMax: SKILL_PACKAGE_LIMITS.archiveFilesMax,
  agentSkillArchiveUncompressedMaxBytes:
    SKILL_PACKAGE_LIMITS.archiveUncompressedMaxBytes,
  agentSkillGithubDirectoriesMax: SKILL_PACKAGE_LIMITS.githubDirectoriesMax,
  agentSkillResourcesPerSkill: SKILL_PACKAGE_LIMITS.resourcesPerSkillMax,
  agentSkillResourcePathMaxChars: SKILL_PACKAGE_LIMITS.resourcePathMaxChars,
  agentSkillResourceMaxChars: SKILL_PACKAGE_LIMITS.resourceMaxChars,
  agentSkillResourceModelContextMaxChars:
    SKILL_PACKAGE_LIMITS.resourceModelContextMaxChars,
  /** Prose a proposal author writes to explain the change. */
  agentSkillProposalSummaryMaxChars: SKILL_PROPOSAL_SUMMARY_MAX_CHARS,
  /** Quoted source a comment anchors to, kept so the comment can be
   *  re-anchored once the text moves on. */
  agentSkillCommentAnchorTextMaxChars: 2000,
  agentSkillCommentBodyMaxChars: 5000,
  /** Comments returned for one skill, oldest first. */
  agentSkillCommentsPageSizeMax: 500,
  /** Revisions and proposals returned for one skill, newest first. */
  agentSkillRevisionsPageSizeMax: 100,
  agentSkillProposalsPageSizeMax: 100,
  mcpGatewayConnectorsMax: MCP_GATEWAY_CONNECTORS_MAX,
  /** Max connector rows returned by the connector catalogue listing
   *  (`GET /mcp/connectors` and the custom-MCP slice of `/catalogue`). */
  mcpConnectorsPageSizeMax: 100,
  /** Max custom MCP connectors an org can create. Kept well below
   *  `mcpConnectorsPageSizeMax` so the catalogue listing (curated + this org's
   *  custom connectors) never silently truncates a connector out of the
   *  management UI. */
  mcpCustomConnectorsPerOrgMax: 50,
  /** Max per-user MCP connection rows returned by the connections listing. */
  mcpConnectionsPageSizeMax: 100,
  /** Max OAuth consent rows ("connected apps") returned by the user's
   *  connections-settings listing. Naturally bounded per user (one row per
   *  authorized client), but still capped defensively. */
  oauthConnectionsPageSizeMax: 100,
  /** Default/max page sizes for the MCP `list_matters`-style list tools. */
  mcpListPageSizeDefault: 25,
  mcpListPageSizeMin: 1,
  mcpListPageSizeMax: 100,
  /** Default/max page sizes for the MCP search tools. */
  mcpSearchPageSizeDefault: 10,
  mcpSearchPageSizeMax: 20,
  /** Smallest page an MCP list or search tool takes. */
  mcpPageSizeMin: 1,
  /** Shortest value a required MCP text or list input takes: not empty. */
  mcpNonEmptyMin: 1,
  mcpAuditRangeBoundMaxChars: 40,
  /** HTTP block ids are capped in bytes. MCP bounds the supplied string. */
  mcpBoeBlockIdMaxChars: 128,
  /** BOE search fields common to the HTTP and MCP request schemas. */
  boeSearchTextMaxChars: 256,
  boeSearchCodeMaxChars: 32,
  boeDateLength: 8,
  softLawAuthorityMaxLength: 64,
  softLawJurisdictionMinLength: 2,
  softLawJurisdictionMaxLength: 3,
  isoDateLength: 10,
  /** Characters of a language code an MCP filter takes (`cs`, `pt-BR`). */
  mcpRegistryFilingTypeMaxChars: 120,
  mcpRegistryFilingIdMaxChars: 160,
  mcpRegistryAttachmentIdMaxChars: 100,
  /** Czech Collection of Deeds filing years are four-digit calendar years. */
  mcpRegistryFilingYearMin: 1900,
  mcpRegistryFilingYearMax: 9999,
  mcpLanguageCodeMaxChars: 8,
  /** Characters of an ISO calendar date an MCP filter takes (YYYY-MM-DD). */
  mcpIsoDateMaxChars: 10,
  /** Default page size for the OpenAI-compatible MCP search tool. */
  mcpCompatSearchPageSizeDefault: 8,
  /**
   * The corpus half of one OpenAI-compatible `search` page. That tool takes a
   * query and nothing else, so it cannot be told which corpus to prefer: it
   * asks each source for its own share and ranks matter hits, then decisions,
   * then statutes. Decisions get the larger share because a case-law question
   * is answered by reading several decisions, while a statute question is
   * usually answered by one act.
   */
  mcpCompatDecisionPageSizeDefault: 5,
  mcpCompatStatutePageSizeDefault: 3,
  mcpGatewayToolsPerConnectorMax: 100,
  mcpGatewayToolNameMaxChars: 128,
  mcpGatewayToolDescriptionMaxChars: 2000,
  mcpGatewayToolSchemaMaxChars: 20_000,
  get mcpGatewayRateLimitWindowMs() {
    return MCP_RATE_LIMITS.gateway.windowMs;
  },
  get mcpGatewayRateLimitMax() {
    return MCP_RATE_LIMITS.gateway.max;
  },
  /** Silence an event stream may carry before it writes a comment frame. The
   *  contract owns the value: readers derive from it how long a stream may
   *  stay silent before they hold it to be lost. */
  sseHeartbeatMs: SSE_HEARTBEAT_INTERVAL_MS,
  /** How long an event stream may outlive the credential that opened it: the
   *  interval of the sweep that ends every stream whose session or other
   *  credential no longer holds. */
  sseCredentialRecheckMs: 15_000,
  /** Event streams one session may hold open on one workspace or user feed
   *  per process. Opening another closes that session's oldest, so a client
   *  that reconnects keeps its newest stream. */
  sseStreamsPerSession: 32,
  /** Event streams one desktop edit session may hold open per process; one
   *  editor reads them, so a reconnect replaces the oldest. */
  desktopEditSessionStreams: 8,
  clauseVariantsPerClause: 10,
  clauseVersionsPerClause: 50,
  clauseAutosavesPerClause: 50,
  /** OOXML numbering levels are zero-based and bounded to nine levels. */
  clauseNumberingLevelMin: CLAUSE_NUMBERING_LEVEL_LIMITS.min,
  clauseNumberingLevelMax: CLAUSE_NUMBERING_LEVEL_LIMITS.max,
  clauseExpectedBodyTextChars: 10 * 1024 * 1024,
  clauseExpectedBodyParagraphs: 100_000,
  templateClausesPerTemplate: 50,
  templateVersionsPerTemplate: 50,
  /** Approval-snapshot history per playbook (one row per `approve` call, never
   *  trimmed). Mirrors `templateVersionsPerTemplate`; the listing is a plain
   *  bounded array (newest first), not cursor-paginated — see
   *  `playbooks/versions/list.ts`. */
  playbookDefinitionVersionsPerPlaybook: 50,
  rateTablesPerOwner: 50,
  rateTablesPageSizeDefault: 50,
  rateTablesPageSizeMax: 200,
  rateEntriesPerTable: 200,
  rateEntriesPageSizeDefault: 200,
  rateEntriesPageSizeMax: 500,
  timeEntriesPerWorkspace: 50_000,
  internalTimeEntriesPerUser: 50_000,
  timeEntriesPageSizeDefault: 100,
  timeEntriesPageSizeMax: 200,
  timeEntriesApprovalBatchMax: TIME_ENTRIES_APPROVAL_BATCH_MAX,
  /** Ceiling of the approval queue's pending count; the badge shows more as "999+". */
  timeApprovalPendingCountMax: 1000,
  timeEntryReturnCommentMaxLength: 2000,
  expensesPerWorkspace: 10_000,
  expensesPageSizeDefault: 100,
  expensesPageSizeMax: 200,
  billingCodesPerOwner: 500,
  billingCodesPageSizeDefault: 500,
  billingCodesPageSizeMax: 1000,
  overviewRecentEntities: 10,
  overviewUpcomingAgenda: 10,
  matterSearchPreviewAgendaItems: 3,
  matterSearchPreviewDocuments: 3,
  /** Initial number of mixed chat/entity rows shown beneath one matter in
   *  persistent sidebar chrome. Additional rows are cursor-paginated. */
  workspaceActivityPageSizeDefault: 3,
  workspaceActivityPageSizeMax: 10,
  activeTimersPerUser: 1,
  timeEntryMaxAgeDays: 90,
  /** Two activity signals closer than this belong to one suggested entry. */
  timeSuggestionMergeGapMinutes: 15,
  /** Engaged time assumed after the last observed signal of a cluster. */
  timeSuggestionTailMinutes: 5,
  /** Per-source cap on activity rows read for one day of suggestions. */
  timeSuggestionSignalsPerSourceMax: 1000,
  /** Longest span of work dates one personal time read covers: a week. */
  timeRangeDaysMax: 7,
  invoicesPerWorkspace: 10_000,
  clientInvoiceMatters: 50,
  invoiceSourceItemsPerKind: 500,
  invoicesPageSizeDefault: 50,
  invoicesPageSizeMax: 100,
  // An invoice read returns every line, so the count stays bounded.
  invoiceLinesPerInvoice: 1000,
  // An invoice read returns every payment, voided ones included.
  invoicePaymentsPerInvoice: 200,
  exportRowLimit: 10_000,
  /** Rows one statement of a complete time entry export fetches. */
  timeEntryExportPageRows: 5000,
  /** What one time entry export takes of `documentBytesInFlight`. A PDF of a
   *  full matter peaks near 190 MiB, about six times this, the same ratio the
   *  budget is sized for. */
  timeEntryExportBytesInFlight: 32 * 1024 * 1024,
  /** One reader's highlights and comments on one decision or statute
   *  version, read whole when the reader opens the document. */
  readerAnnotationsPageSizeDefault: 100,
  readerAnnotationsPageSizeMax: 100,
  /** Mark rows a downloaded copy of a matter document's PDF carries, read in
   *  one query; far above what readers leave on one document. */
  markedPdfMarkRowsMax: 10_000,
  decisionReaderPageMaxChars: READER_PAGE_MAX_CHARS,
  decisionReaderPageContentChars: 50_000,
  decisionReaderOpenTextChars: 8000,
  decisionReaderOutlineEntries: 40,
  decisionReaderCursorOffsetMin: 0,
  decisionReaderProvisionAnchorMinChars: READER_PROVISION_ANCHOR_MIN_CHARS,
  decisionReaderProvisionAnchorMaxChars: READER_PROVISION_ANCHOR_MAX_CHARS,
  // A reader cursor nests a provision page cursor (generation, span start and
  // an anchor up to the limit above) beside two digests; its maximal encoding
  // is under 900 characters.
  decisionReaderCursorMaxChars: 1024,
  /** Hard cap on rows (contracts) a single view-to-report export may span.
   *  A DD report drafts per-contract AI narrative, so the row count bounds
   *  the metered model calls; exceeding it at enqueue/build time is a typed
   *  error rather than a truncated report. */
  reportExportMaxRows: 500,
  /** Default and maximum receipt-history page sizes. History remains bounded
   *  even for matters with years of report exports. */
  reportExportsPageSizeDefault: 20,
  reportExportsPageSizeMax: 100,
  auditLogPageSizeDefault: 50,
  auditLogPageSizeMax: 200,
  matterActivityPageSizeDefault: 15,
  matterActivityPageSizeMax: 50,
  matterActivityActorPageSizeDefault: 50,
  matterActivityActorPageSizeMax: 100,
  contactsCount: 10_000,
  contactsPageSizeDefault: 50,
  contactsPageSizeMax: 100,
  /** Max rows in one reviewed contact import batch. */
  contactsImportRowsMax: 500,
  /** Max characters in one imported contact's notes cell. */
  contactsImportNotesMaxChars: 50_000,
  contactRelationshipsCount: 50,
  workspaceContactsCount: 100,
  /** Better Auth organization member cap and full-org read bound. */
  organizationMembersCount: BETTER_AUTH_ORGANIZATION_OPTIONS.membershipLimit,
  workspaceMembersCount: 500,
  workspaceMemberPreviewBatchMax: 10,
  workspaceMemberPreviewMembersMax: 4,
  /** Max governed obligations synchronously unassigned during member removal. */
  workspaceMemberRemovalWorkObligationsMax: 500,
  /** Rows read and audited per iteration of atomic member cleanup. */
  memberRemovalCleanupBatchSize: 500,
  practiceJurisdictionsPerOrganization: 12,
  entityNameMaxLength: ENTITY_NAME_MAX_LENGTH,
  workspaceContributors: 5,
  searchQueryMaxLength: SEARCH_QUERY_MAX_LENGTH,
  /** Characters of a provision citation a case-law search is narrowed by. */
  caseLawProvisionFilterMaxLength: 256,
  /**
   * Decisions citing one provision the engine is handed as an id-set filter.
   * Conservative until the engine's term-set cost is measured at scale; a
   * provision cited more widely is checked candidate by candidate instead.
   */
  caseLawProvisionIdSetMax: 2000,
  /**
   * Physical citation links one provision scope read examines before it
   * calls the provision broad. Larger than the id-set bound, so links of other
   * countries, levels or unpublished decisions do not make a narrow citing
   * set broad, and small because the walk runs on every provision-filtered
   * search, before any of the work that search is for.
   */
  caseLawProvisionScopeLinkScanMax: 4000,
  /**
   * Each statement of a provision scope read. Past it the provision is read
   * as broad, which the candidate-by-candidate path answers correctly, so a
   * cold index costs the request this much rather than its whole budget.
   */
  caseLawProvisionScopeStatementBudgetMs: 1500,
  /**
   * The withdrawal status read of a list a person waits for. Past it the list
   * is answered with its decision text hidden.
   */
  caseLawWithdrawalStatusListBudgetMs: 2000,
  /**
   * The same read with its wait for a connection. Longer than the statement
   * limit, so a statement that runs too long is reported as itself and not as
   * a spent budget.
   */
  caseLawWithdrawalStatusListWaitMs: 2500,
  /** Physical citation rows examined by one correlated provision probe. */
  caseLawProvisionLinkProbeMax: 128,
  /**
   * Rank-index rows a broad provision-list request examines, counted before
   * the request's own filters.
   */
  caseLawProvisionCandidateBudget: 5000,
  searchPageSizeDefault: 20,
  searchPageSizeMax: 100,
  /**
   * One page of the search palette's case-law section, split across the
   * countries it asks. Small: the section is a glance beside the matter
   * results, and the full case-law search pages further.
   */
  searchCaseLawSectionPageSizeDefault: 10,
  searchCaseLawSectionPageSizeMax: 20,
  /** Maximum visible text returned by any global-search preview response. */
  searchPreviewResponseCharacterLimit: 16_000,
  /** Messages surrounding the best match in a global-search chat preview. */
  searchChatPreviewMessageLimit: 6,
  searchChatCandidateThreadsMax: 100,
  searchChatCandidateBatchesMax: 16,
  searchChatCandidateSourceMessagesMax: 500,
  searchChatCandidateSourceBytesMax: 256 * 1024,
  searchChatCandidateBytesMax: 8 * 1024 * 1024,
  savedSearchesPerUser: 100,
  savedSearchesPageSizeDefault: 50,
  conflictChecksPageSizeDefault: 50,
  conflictChecksPageSizeMax: 100,
  savedSearchesPageSizeMax: 100,
  savedTimeNarrativesPerUser: 100,
  /**
   * Search history entries a list returns unless asked for more: the law
   * page shows the latest 20. A display bound only; storage keeps every
   * entry its user has not deleted, one row per distinct entry.
   */
  searchHistoryPageSizeDefault: 20,
  searchHistoryPageSizeMax: 100,
  /** Browser-kept entries one import call takes (three kinds of 50, twice). */
  searchHistoryImportMax: SEARCH_HISTORY_IMPORT_MAX,
  // Import clocks may differ by at most one day in either direction.
  searchHistoryClockSkewMaxMs: DAY_IN_MS,
  // Older deletion identities compact into an owner import cutoff.
  searchHistoryTombstonesMax: 128,
  searchHistoryTitleMaxLength: SEARCH_HISTORY_TITLE_MAX_LENGTH,
  searchHistoryPathMaxLength: 1024,
  /** Cap on the rolled-up message text indexed per chat thread for
   *  global search. Bounds the stored tsv so a long conversation
   *  cannot blow up the index; the headline only reads the first
   *  2000 chars anyway. */
  chatSearchTextMaxLength: 50_000,
  /** Cap on searchable text indexed for one chat message. */
  chatMessageSearchTextMaxLength: 8000,
  /** Default result count for the internal chat-history search tool. */
  chatHistorySearchPageSizeDefault: 6,
  /** Max result count for the internal chat-history search tool. */
  chatHistorySearchPageSizeMax: 10,
  /**
   * Subject decisions a chat-history search checks before ranking, most
   * recently active chats first; chats past it are still checked per hit.
   */
  chatHistorySearchSubjectDecisionsMax: 1000,
  /**
   * First messages read from each of a search page's chats with a generated
   * title and no subject, where a title's decision is named; a chat with
   * more reads its title as the marker.
   */
  chatHistorySearchTitleMessagesMax: 50,
  /**
   * Identifiers read from those messages of one chat; a chat with more
   * reads its title as the marker.
   */
  chatHistorySearchTitleReferencesMax: 2000,
  /** Max messages returned before or after a history expansion target. */
  chatHistoryExpansionSideMax: 5,
  extractedContentMaxChars: 500_000,
  /** Leading characters of a document handed to `ts_headline` for a result
   *  snippet. Every search branch bounds its document the same way: the cost
   *  of the highlight scales with the text passed in, and a full decision
   *  fulltext is orders of magnitude larger than the snippet it yields. */
  searchHeadlineDocumentMaxChars: 2000,
  /** Maximum encrypted OCR page-geometry payload before AES-GCM overhead. */
  documentOcrPayloadMaxBytes: 16 * 1024 * 1024,
  /** Maximum source PDF the local OCR provider will read and render: every
   *  stored PDF, so none is left without a text layer for being large. The
   *  document-processing task holds one source and renders one page at a
   *  time. */
  documentOcrSourceMaxBytes: UPLOAD_DOCUMENT_MAX_BYTES,
  /** Cursor page size for document- and matter-deletion OCR derivative
   *  cleanup. Also caps the storage keys recorded per cleanup request. */
  ocrDerivativeCleanupBatchSize: 1000,
  /** Cleanup-request pages one organization deletion may record. Each page
   *  holds up to `ocrDerivativeCleanupBatchSize` storage keys, so this bounds
   *  the enumeration that runs inside the transaction removing the
   *  organization. Reaching it rejects the deletion rather than dropping the
   *  remainder: an unrecorded page is an object nothing can name again. */
  organizationStorageTeardownPagesMax: 1000,
  /** Canvas pixels of a tiled HEIF photo (a grid, as phones write) whose
   *  preview is decoded tile by tile straight into the page image, so its
   *  memory is one tile plus `pdfRenderImagePixelsMax`, whatever the canvas.
   *  Decoding time grows with the canvas: 200 MP admits every phone camera
   *  (up to 16320 × 12240) within `pdfRenderTimeoutMs`. Admission and the
   *  decoder check it in place of the whole-image pixel budgets. */
  heifTiledCanvasPixelsMax: 200_000_000,
  /** Wall-clock ceiling for one thumbnail plus blur placeholder. */
  imageDerivativeTimeoutMs: 30_000,
  /** Hard timeout for the PDF worker rendering one image, text or CSV
   *  file as its preview PDF. */
  pdfRenderTimeoutMs: 60_000,
  /** Hard timeout for the PDF worker rendering a PDF's first page for its
   *  thumbnail. It runs inside a chat upload, which waits for it. */
  pdfThumbnailTimeoutMs: 10_000,
  /** The most resident memory the first-page render worker gets; past it
   *  the parent kills the worker and the file gets no thumbnail. Measured
   *  132 to 199 MB on 0.15 to 14 MB PDFs, above the chat file limit. */
  pdfThumbnailWorkerRssMaxBytes: 384 * 1024 * 1024,
  /** Bytes at the start of a plain text or CSV file that its preview lays
   *  out, cut back to the last line break inside them. Decoding, CSV parsing
   *  and the records held grow with this, not with the file: about 230
   *  pages of prose or 10,000 short CSV records. A longer file's preview
   *  ends with a note that it is shortened. */
  pdfRenderTextSourceBytesMax: 1024 * 1024,
  /** Pages a text or CSV preview lays out; past them it stops and ends with
   *  the shortened note. Bounds what a file of very short lines, or a wide
   *  table split into many column bands, can make of the source budget. */
  pdfRenderTextPagesMax: 200,
  /** Laid-out pages a text preview holds before writing them out with one
   *  subset of each font and collecting their layout. A text render's peak
   *  grows with these, about 1.8 MB a page, then stays: 50 pages share a
   *  subset at a peak near 230 MB. */
  pdfRenderTextPagesPerFontRun: 50,
  /** Bytes an image Bun's pipeline renders may decode to: width × height ×
   *  four (RGBA), or eight for a 16-bit PNG. A larger image is too large to
   *  preview. The pipeline holds the decoded image and the buffers it scales
   *  it down through, so this is a render's peak: 96 MiB is a 25 MP 8-bit
   *  image or a 12.5 MP 16-bit one, which peak near 390 MB. */
  pdfRenderImageDecodedBytesMax: 96 * 1024 * 1024,
  /** Pixels of a rendered image page from Bun's pipeline: a larger image
   *  is scaled down to fit before its pixels are copied out for the PDF.
   *  8 MP (3464 × 2309) is about what a 4K screen shows. Scaling holds
   *  buffers in proportion to this. */
  pdfRenderImagePixelsMax: 8_000_000,
  /** Bytes one TIFF page may decode to: width × height × its own samples,
   *  plus four for the RGBA they are converted to. A larger page makes the
   *  file too large to preview. TIFF pages are not scaled, so this admits
   *  more than `pdfRenderImageDecodedBytesMax` for the same peak: 160 MiB is
   *  a 600 dpi A4 scan or a 24 MP colour page. */
  pdfRenderTiffPageDecodedBytesMax: 160 * 1024 * 1024,
  /** Pages of a multi-page TIFF its preview shows; a longer file's preview
   *  ends with the shortened note. Pages are decoded one at a time, so this
   *  bounds time and the PDF held, not the peak: at the largest page budget
   *  (about 0.6 s a page) 50 pages finish in half of `pdfRenderTimeoutMs`. */
  pdfRenderImagePagesMax: 50,
  /** The most resident memory one PDF render worker gets; its actual
   *  ceiling is what its container has left, up to this (see
   *  `pdf-render-budget.ts`). The parent kills a worker past its ceiling
   *  (`SubprocessError` with a `memory` termination), and the file gets no
   *  preview. The source bounds above, scaled with the ceiling, keep every
   *  measured input well under it; this is the backstop for one they
   *  missed. */
  pdfRenderWorkerRssMaxBytes: 512 * 1024 * 1024,
  /** What a render worker holds before its file adds anything: the runtime,
   *  the renderer and its fonts, measured rendering a one-line text file
   *  (111 to 116 MB). Budgets scale with the ceiling above this. */
  pdfRenderWorkerBaseRssBytes: 112 * 1024 * 1024,
  /** Room a scaled-down budget leaves under its ceiling. The memory a
   *  source budget takes is not proportional at the low end (a text render holds its fonts
   *  and a run of pages whatever its budget), so shares are taken of the
   *  room above the base less this. */
  pdfRenderWorkerMarginBytes: 40 * 1024 * 1024,
  /** The smallest ceiling a render starts under. Below it the container has
   *  too little left and the render waits (`busy`) rather than risk it. */
  pdfRenderWorkerRssMinBytes: 160 * 1024 * 1024,
  /** Room the parent keeps to grow while its render runs, beyond its RSS
   *  when the render starts and the PDF it reads back. */
  pdfRenderParentGrowthBytes: 64 * 1024 * 1024,
  /** Largest stored source (bytes) a PDF or thumbnail derivative is built
   *  from. Checked against the recorded size before the object is read and
   *  again against the store's declared length, so a refused file is never
   *  held. The worker keeps one copy of the source; the converter's own
   *  working set grows with it, so this bounds both. Larger files keep their
   *  original as the preview and record `failed`/`too-large`. */
  fileDerivativeSourceMaxBytes: 25 * 1024 * 1024,
  /** Maximum PDF bytes a derivative conversion may return or native
   * extraction may read. Matches the largest accepted document upload. */
  fileDerivativePdfMaxBytes: 50 * 1024 * 1024,
  /** Derivative jobs one API process runs at once. Each conversion holds a
   *  whole source plus its output and, for images, a decoded surface: the
   *  largest single allocations the process makes. Running them one at a time
   *  keeps that peak to one file's worth. */
  fileDerivativeWorkerConcurrency: 1,
  /** Fraction of the process's effective memory limit (the smallest finite
   *  cgroup limit on its group and ancestors, read once at startup) at or
   *  above which the derivative worker defers a job instead of starting it.
   *  Relative, so it follows the memory actually available; the rest is
   *  headroom for request traffic and the conversion itself. */
  fileDerivativeDeferMemoryFraction: 0.7,
  /** The defer threshold (process RSS) where no finite memory limit applies
   *  or none can be read. */
  fileDerivativeDeferRssFallbackBytes: 1280 * 1024 * 1024,
  /** How long after the operating system's last memory-pressure signal the
   *  derivative worker keeps deferring jobs. */
  fileDerivativeMemoryPressureHoldMs: 60_000,
  /** Delay before a deferred derivative job is offered again. Deferral does
   *  not consume one of the job's attempts. */
  fileDerivativeDeferDelayMs: 30_000,
  /** Hard timeout for adding a searchable text layer to one PDF. */
  ocrPdfGenerationTimeoutMs: 2 * 60_000,
  /** Hard timeout for comparing a PDF's text with what its pages show. */
  visiblePdfTimeoutMs: 2 * 60_000,
  /** Hard timeout (ms) for the sandboxed extraction subprocess. */
  extractionTimeoutMs: 30_000,
  /** Searching one document's text for the organization's listed terms. With
   *  `extractionTimeoutMs` for reading the text and
   *  `workPoolDocumentMaskMaxWaitMs` for a slot, it ends within the 60 s a
   *  proxy waits for an answer. */
  documentMaskSearchTimeoutMs: 20_000,
  /** Resident memory of one such search. */
  documentMaskWorkerRssMaxBytes: 384 * 1024 * 1024,
  /** Hard timeout for durable background document extraction. */
  documentProcessingExtractionTimeoutMs: 2 * 60_000,
  /**
   * Largest file the API process extracts itself. Parsing runs in a subprocess
   * but the bytes pass through this process, so the bound protects its memory;
   * larger files wait for the scheduled batch worker.
   */
  documentProcessingInlineMaxBytes: 5 * 1024 * 1024,
  /** Runs one inline extraction tick takes, one after another. */
  documentProcessingInlineBatchSize: 5,
  /** Wall-clock ceiling for one document-processing object-storage read. */
  documentProcessingObjectReadTimeoutMs: 30_000,
  /** Wall-clock ceiling (ms) for the live DOCX-to-Markdown read path in
   *  `read_content_across_matters`: derived from `REQUEST_WORK_LIMIT_MS` (55 s)
   *  minus 5 s for loading the file from object storage, so interactive reads
   *  always answer before the 60 s edge response limit. */
  docxMarkdownConversionTimeoutMs: REQUEST_WORK_LIMIT_MS - 5000,
  /** Bounded process-local Markdown and session-redacted window sources. */
  mcpWindowTextCacheMaxBytes: 64 * 1024 * 1024,
  mcpWindowAnonymizationCacheMaxBytes: 64 * 1024 * 1024,
  /** Wall-clock ceiling for writing one generated chat export to object storage. */
  chatExportObjectIoTimeoutMs: 30_000,
  templateFillsRetentionDays: 365,
  caseLawMatterLinksPerWorkspace: 1000,
  legislationMatterLinksPerWorkspace: 1000,
  /** An empty coverage country reads as unset: all jurisdictions. */
  caseLawCoverageCountryMinLength: 1,
  /**
   * Question columns one organization may ADD. Enforced on create alone: the
   * columns that predate the organization-owned model were capped per research
   * table, and one member could own many tables, so an organization can arrive
   * holding more than this.
   */
  caseLawResearchColumnsPerOrganization:
    CASE_LAW_RESEARCH_COLUMNS_PER_ORGANIZATION_MAX,
  /**
   * Question columns one organization may HOLD: the ceiling every read,
   * reorder and run covers, sized for the grandfathered sets the cap above
   * never applied to. Truncating a read here would hide a column from the
   * results table and make a reorder, which must name every column once,
   * impossible to satisfy. Creation is refused past the cap, so the held set
   * only ever shrinks towards it.
   */
  caseLawResearchColumnsPerOrganizationMax: 500,
  /** Decisions one run request may queue; the client batches beyond it. */
  caseLawResearchRunDecisionsMax: CASE_LAW_RESEARCH_RUN_DECISIONS_MAX,
  /** Decisions answered concurrently inside one run. */
  caseLawResearchRunConcurrency: 3,
  /** Decisions one answers lookup may name; the client asks for what it shows. */
  caseLawResearchAnswersLookupDecisionsMax: 500,
  /** A pending cell older than this is a run that died and may be re-queued. */
  caseLawResearchPendingStaleMs: 10 * 60 * 1000,
  /** Decision text sent whole to the model; longer texts are retrieved by passage. */
  caseLawResearchAnswerTextBudgetChars: 60_000,
  /** Passages retrieved for one over-budget decision, and the cap on each. */
  caseLawResearchAnswerPassagesMax: 12,
  caseLawResearchAnswerPassageChars: 1500,
  /** Rationale kept beside an answer. */
  caseLawResearchAnswerRationaleChars: 600,
  caseLawDecisionCitationPageSize: 50,
  /** Documents in a case file, after language-version deduplication. */
  caseLawCaseFilePageSize: 50,
  /**
   * Judges one decision may name. A bench and its dissenters are a handful of
   * people; a decision listing more of them is a parser defect, and the read
   * bounds what it renders rather than carrying it.
   */
  caseLawDecisionJudgesMax: 64,
  /**
   * Consolidations one page of provision previews may read. Each is a whole
   * stored AST, so this bounds the memory and the storage round trips one
   * decision's citations can ask for; references past it are returned with
   * no preview and read their own when a reader opens them.
   */
  caseLawProvisionPreviewVersionsMax: 8,
  /** Citations one agent-facing read returns when it names no size of its own. */
  caseLawAgentCitationPageSizeDefault: 20,
  /** Citing paragraph sent with a citation, centred on the citation itself. */
  caseLawCitationPassageChars: 1200,
  /** The same passage in a compact citation read: a cue, not a quotation. */
  caseLawCitationCompactPassageChars: 240,
  /** Length of the words a citation read filters its citing paragraphs by. */
  caseLawCitationPassageQueryChars: 256,
  /** Decision ASTs fetched at once while resolving one page of passages. */
  caseLawCitationPassageConcurrency: 6,
  /**
   * Phrasings one case-law search may carry. An agent reformulates rather
   * than pages, so the tool takes the reformulations up front and merges
   * their pages; past a handful the merged page stops being one question.
   */
  caseLawSearchQueriesMax: 5,
  /** Characters of one court name a case-law search filter takes. */
  caseLawCourtNameMaxChars: 512,
  /** Courts one case-law search may filter by at once. */
  caseLawCourtsFilterMax: 16,
  /** Characters of a publisher category or decision type filter value. */
  caseLawFilterValueMaxChars: 128,
  /** Decisions one batch read may ask for. */
  caseLawDecisionBatchMax: 20,
  /**
   * Citing decisions a decision read names in its citation summary; the rest
   * are paged by the citation read.
   */
  caseLawTopCitingDecisions: 5,
  /** The page a decision read starts on; pages count from one. */
  caseLawDecisionFirstPage: 1,
  /**
   * Characters a caller may pass back as a decision's text version. The
   * token itself is shorter; the bound leaves room to change it.
   */
  caseLawDecisionTextVersionMaxLength: 24,
  /** Characters of one docket register, such as "Cdo". */
  caseLawDocketRegisterMaxChars: 16,
  /** Registers one search may list. */
  caseLawDocketRegistersFilterMax: 8,
  /** Bounds of the senate number a docket opens with. */
  caseLawSenateMin: 1,
  caseLawSenateMax: 999,
  /**
   * Characters of one case reference. A docket, an ECLI or a reporter
   * citation; anything longer is prose and belongs in a text search.
   */
  caseLawIdentifierMaxLength: 256,
  caseLawQuoteMaxChars: 4000,
  caseLawQuoteMaxTokens: 128,
  caseLawQuoteMaxSegments: 16,
  caseLawQuoteMaxOccurrences: 20,
  caseLawQuoteMaxPassageParagraphs: 32,
  caseLawQuoteMaxHeadingDepth: 8,
  /** Characters of the cursor a `query` read issues. */
  caseLawDecisionQueryCursorMaxLength: 128,
  /**
   * Decisions listed when a reference names more than one. Past a handful the
   * reference names a list of decisions rather than a decision, and the
   * caller should search instead of choosing.
   */
  caseLawLookupCandidatesMax: 5,
  caseLawLookupSubjectMaxChars: 400,
  caseLawSearchPageSizeDefault: 20,
  caseLawSearchPageSizeMax: 100,
  /**
   * Words one query can hold: every word takes at least one character and a
   * separator. Bounds the per-hit matched and missing word lists.
   */
  caseLawSearchTermsMax: Math.ceil(SEARCH_QUERY_MAX_LENGTH / 2),
  /**
   * Distinct required words a search checks one by one: the partial-match
   * phase and the per-word decision counts each spend one engine
   * aggregation per word. A query with more required words than this runs
   * neither, so no hit reports a word it never checked.
   */
  caseLawSearchTermCountsMax: 24,
  caseLawResultDepthMax: CASE_LAW_RESULT_DEPTH_MAX,
  /** Max language variants for one decision's languageGroupKey. Bounds the
   *  alternate-language reads (decision detail + sitemap hreflang) so a
   *  malformed/over-merged group key cannot load an unbounded set. */
  caseLawLanguageAlternatesPerGroupMax: 30,
  /** Max URL entries in one sitemap file by protocol. */
  caseLawSitemapUrlLimit: SITEMAP_PROTOCOL_URL_LIMIT,
  /**
   * URLs one case-law sitemap file lists at most: the decisions one read may
   * serve (`case-law/sitemap-shard-budget.ts`), far below the protocol's
   * ceiling. XML serialization separately enforces the byte ceiling.
   */
  caseLawSitemapShardUrlLimit: SITEMAP_RANGE_ROWS_CEILING,
  /** Max child sitemap entries in one sitemap index by protocol. */
  caseLawSitemapIndexEntryLimit: 50_000,
  caseLawSourceFacetCountCap: 1000,
  /**
   * Case-law sources one row lock holds at most. Sources are one row per
   * adapter key, so a predicate over them matches far fewer.
   */
  caseLawSourceLockCap: 1000,
  caseLawFacetLimit: 20,
  /**
   * Named courts one coverage source reports before cutting the tail.
   * Poland holds 434 courts (the largest European jurisdiction in the corpus),
   * so 1000 covers every current jurisdiction with over 2x headroom while
   * bounding the stored snapshot and per-country public answer; any excess is
   * stated explicitly in `courtsOmitted` rather than silently clipped.
   */
  caseLawCoverageSourceCourtsMax: 1000,
  /**
   * Buckets a facet aggregation asks the engine for, before the display cap.
   * Deliberately above any jurisdiction's value count (CZE spells 116 courts),
   * because the engine ranks buckets by passage volume before the decision
   * count is known: asking only for the display cap lets a court, source or
   * type with a long docket crowd out one with more decisions, and an apex
   * court's presence must not depend on how much the district courts
   * published.
   */
  caseLawFacetCandidateBuckets: 512,
  /**
   * Year buckets one search facet may list. A year facet is a timeline rather
   * than a top-20 list — a reader narrowing to the 1990s has to find the
   * 1990s in it — so it is bounded by how many years a corpus can span, not
   * by how many values fit a filter rail.
   */
  caseLawYearFacetLimit: 200,
  /** One-row budget for the headnote a list row shows under the case number. */
  caseLawHeadnoteMaxChars: CASE_LAW_HEADNOTE_MAX_CHARS,
  mcpCaseLawHeadnoteMaxChars: MCP_CASE_LAW_HEADNOTE_MAX_CHARS,
  mcpCaseLawSearchPageMaxChars: 60_000,
  /**
   * Terms of a publisher's classification one row draws as tags. A subject
   * index runs to dozens of terms on some sources, and a row is a hook, not
   * the index.
   */
  caseLawHeadnoteKeywords: CASE_LAW_HEADNOTE_KEYWORDS,
  /** Courts on the browse page's "newest decisions" shelf, by corpus size. */
  caseLawLatestCourts: 4,
  caseLawLatestPerCourt: 5,
  /** Courts the crawlable browse tree names per jurisdiction. */
  caseLawBrowseCourtsMax: CASE_LAW_BROWSE_COURTS_MAX,
  /** Decisions one browse period lists; a capped count stops one past it. */
  caseLawBrowseListingDepth: CASE_LAW_BROWSE_LISTING_DEPTH,
  legislationListPageSizeDefault: 20,
  legislationListPageSizeMax: 100,
  publicStatuteSearchPageSizeMax: PUBLIC_STATUTE_SEARCH_PAGE_SIZE_MAX,
  legislationSearchTextBytes: {
    documentId: 36,
    eli: 512 * 4,
    slug: 256 * 4,
    title: 4096,
    country: 3 * 4,
    language: 8 * 4,
    documentType: 128 * 4,
    status: 32 * 4,
    effectiveDate: 32,
    versionValidFrom: 10,
    versionValidTo: 10,
    sourceUrl: 2048 * 4,
    headline: 4096,
  },
  /** Kinds of act a statute facet response carries for one jurisdiction. */
  legislationDocumentTypeBucketLimit: 1000,
  /** Rows per list on the law home's legislation shelf. */
  legislationShelfPerList: 5,
  /** Days either side of today the legislation shelf looks at. */
  legislationShelfWindowDays: 30,
  /** Consolidated versions of one work returned per page. */
  legislationVersionsPageSizeDefault: 50,
  legislationVersionsPageSizeMax: 200,
  /**
   * Versions inspected per page of one provision's history. Each one costs a
   * document-AST read, so the page stays far below the version page size.
   */
  legislationProvisionHistoryPageSizeDefault: 5,
  legislationProvisionHistoryPageSizeMax: 20,
  /**
   * Headings in the outline a statute read returns. A consolidated code runs
   * to thousands of provisions, so the outline is the way in rather than the
   * whole structure; a read says when it was cut.
   */
  legislationOutlineHeadingsMax: 200,
  /**
   * Provisions one page of a statute `query` lists. Each carries a short
   * snippet, so a page stays well inside one text window.
   */
  legislationQueryProvisionsMax: 25,
  /** Characters of wording each provision a statute `query` lists carries. */
  legislationQuerySnippetChars: 240,
  /** Governing wording entries one provision read carries beside its text. */
  legislationGoverningTextMax: 32,
  /**
   * Places with missing words one read names; it counts all of them. An act
   * may print hundreds of figures, and a reader needs their number and the
   * nearest ones rather than the whole list.
   */
  legislationTextGapPlacesMax: 12,
  /** Gaps outside a provision's own text that one of its wordings carries. */
  legislationOtherTextGapsMax: 1000,
  /**
   * Headings a provision read names to place the provision in its act. Codes
   * nest part, title, chapter, division and subdivision above a section, so
   * a deeper path keeps the outermost heading and the nearest ones.
   */
  legislationProvisionHeadingPathMax: 6,
  /**
   * Characters of a European Legislation Identifier a tool input accepts. An
   * ELI is a path the publisher mints (`/eli/cz/sb/2012/89`), so the bound is
   * a wire cap rather than a grammar; every surface that takes one (the
   * legislation tools and the compat id vocabulary) reads it from here.
   */
  legislationEliMaxChars: 512,
  /** Characters of a publisher provision anchor (`par_1729-odst_2-pism_a`). */
  legislationAnchorMaxChars: 256,
  /** Characters of the shortest consolidation language code (`cs`). */
  legislationLanguageMinChars: 2,
  /**
   * Characters of one provision's text. A provision is a section, not a
   * statute, so this sits far below the document text window: a batch read
   * carries up to twenty of them at once.
   */
  legislationProvisionTextChars: 6000,
  /**
   * Consolidations whose AST is fetched at once while answering one batch
   * provision read. Each is an object-storage hop, so the fan-out is bounded
   * rather than one request per item.
   */
  legislationProvisionReadConcurrency: 6,
  /** Estimated heap retained for parsed decisions and compact section references. */
  caseLawDecisionAstCacheMaxHeapBytes: 96 * 1024 * 1024,
  caseLawDecisionSectionCacheMaxHeapBytes: 16 * 1024 * 1024,
  /**
   * Estimated heap the process keeps for parsed consolidation ASTs between
   * requests. A large code's consolidation parses to roughly 10 MiB, so this
   * holds about one page of provision history plus the act being read.
   */
  legislationAstCacheMaxHeapBytes: 96 * 1024 * 1024,
  /** Provisions one batch read may ask for, each up to the text budget above. */
  legislationProvisionBatchMax: 20,
  /**
   * Works one batched point-in-time resolve may ask for. A decision reader
   * links every act its text cites, and a plenary decision can cite dozens;
   * each is one indexed probe of the Work key, joined in a single statement.
   */
  legislationResolveWorksMax: 200,
  /** Works (one canonical URL each) in one statute sitemap shard. */
  statuteSitemapShardUrlLimit: 5000,
  /** Max child sitemap entries in one sitemap index by protocol. */
  statuteSitemapIndexEntryLimit: 50_000,
  caseLawPolarityRulesPerLanguage: 500,
  // corpus index two-stage search: lexical candidates fetched per index window
  // before the citation-authority rerank.
  corpusIndexSearchCandidateLimit: 300,
  /**
   * Rank at which the rank-derived lexical score has decayed by a factor of e
   * (`corpusIndexLexicalScore`). Equal to the scan's round size, but its own
   * constant: a cursor encodes scores computed from it, so resizing a round
   * must not move them.
   */
  corpusIndexLexicalRankDecay: 300,
  // Max corpus-index lexical candidates scanned across windows for one
  // cursor request.
  corpusIndexSearchScanLimit: 10_000,
  /**
   * Engine round trips one corpus-index search may spend accumulating
   * candidates. The scan normally ends as soon as no unseen candidate can
   * out-blend the page, but a query whose lexical scores separate slowly
   * reaches that point only deep into the hit list, and every further round
   * is another sequential engine round trip the reader waits through. This
   * caps that wait: a scan that reaches it answers from what it has, and
   * stops advertising candidates a rescan could never get back to.
   */
  corpusIndexSearchMaxRounds: 3,
  /** Bound per-document passage searches and their per-split fan-out. */
  corpusIndexHighlightConcurrency: 8,
  /**
   * Corpus search reads one API process sends the engine at once
   * (`corpus-index-admission.ts`). Sized to the search node's cores across
   * the API replicas: past that, reads only slow each other down.
   */
  corpusIndexSearchConcurrency: 3,
  /**
   * Reads one process holds queued behind those; a read past this is
   * refused at once as the index being unavailable, retryable, rather than
   * left to wait out a queue it would not reach the front of in time. Ten
   * agent searches' worth of first rounds (five phrasings, a scan and an
   * aggregation each).
   */
  corpusIndexSearchQueueMax: 100,
  /** Longest any queued read waits; its own timeout normally ends it first. */
  corpusIndexSearchQueueMaxWaitMs: 30_000,
  /**
   * Folded groups (the acts of a legislation search) a cursor may carry past
   * capped scan windows, so none is shown again from a deeper member. A
   * continuation that would carry more is not offered, which keeps the
   * cursor's size bounded.
   */
  corpusIndexSearchMaxExcludedGroups: 200,
  /** Max UTF-8 bytes in one corpus-index NDJSON ingest request. A batch is
   *  sized in rows, but a passage-granular family turns one row into as many
   *  documents as it has passages, so the serialized body is not bounded by
   *  the row count; this bounds the string held in memory and sent as one
   *  request. Split only at row boundaries, so one very long document can
   *  exceed it (see splitIngestRequests). */
  corpusIndexIngestMaxBytes: 8 * 1024 * 1024,
  /** Wall-clock ceiling (ms) for a single corpus object read/write/delete.
   *  Corpus payloads are individual court decisions or statute texts (a few
   *  MB at most), so an operation that outlives this is a stalled socket, not
   *  a slow-but-live transfer. Bounds every corpus S3 call so a wedged
   *  transfer can never freeze a daemon loop. */
  corpusObjectIoTimeoutMs: 60_000,
  /** Max decompressed bytes for one corpus object. Real payloads are a few
   *  MB; anything past this ceiling is a corrupt or hostile object, and
   *  rejecting it here keeps a giant string away from JSON.parse and the
   *  chunker, whose cost scales with input size on the daemon's thread. */
  corpusPayloadMaxDecompressedBytes: 128 * 1024 * 1024,
  infoSoudEventsMax: 200,
  infoSoudHearingsMax: 50,
  infoSoudRelatedCasesMax: 50,
  infoSoudAgendaImportItemsMax: 1000,
  infoSoudTrackedCasesSyncBatch: 50,
  /** Obligations the work-attention scout reads per tick. The sweep is a
   *  keyset cycle over open governed work, so the page size bounds one tick's
   *  cost rather than the corpus it eventually covers. */
  workAttentionObligationsPage: 500,
  agendaAttendeesMax: 500,
  /** Max chat context file attachment size per file. */
  chatContextFileMaxChars: 16_000,
  /** Max total chars across all text attachments per message. */
  chatContextTextMaxChars: 32_000,
  /** Max number of file attachments per chat message. */
  chatContextFilesPerMessage: 5,
  /** Max encoded inline audio/video payload stored in one chat part. Large
   * generated media should use a URL instead of inflating every history read. */
  chatRichMediaInlineMaxChars: CHAT_RICH_PART_LIMITS.inlineMediaMaxChars,
  chatRichMediaMimeTypeMaxChars: CHAT_RICH_PART_LIMITS.mediaMimeTypeMaxChars,
  chatRichMediaUrlMaxChars: CHAT_RICH_PART_LIMITS.mediaUrlMaxChars,
  chatRichPartIdentifierMaxChars: CHAT_RICH_PART_LIMITS.identifierMaxChars,
  /** Max number of rich presentation parts stored in one message. */
  chatRichPartsPerMessageMax: 16,
  /** Max serialized UTF-8 bytes across rich presentation parts in one
   * message. Keeps one generated media payload valid while bounding JSONB
   * row size and repeated history transfer cost. */
  chatRichPartsTotalMaxBytes: 5 * 1024 * 1024,
  /** Blocks one chat turn may send of the open Word document it edits. */
  chatDocxSnapshotBlocksMax: 20_000,
  /** Characters of one such block; a paragraph, not a document. */
  chatDocxSnapshotBlockTextMaxChars: 100_000,
  /** Max text or base64 payload stored for one sandboxed MCP App resource. */
  chatUiResourceContentMaxChars:
    CHAT_RICH_PART_LIMITS.uiResourceContentMaxChars,
  /** Max length of the routing URI on one persisted MCP App resource. */
  chatUiResourceUriMaxChars: CHAT_RICH_PART_LIMITS.uiResourceUriMaxChars,
  /** Default page size for the user's chat thread history. */
  chatThreadListPageSizeDefault: 50,
  /** Max page size for the user's chat thread history. */
  chatThreadListPageSizeMax: 100,
  /** Default page size for the caller's unfinished chat runs. */
  chatActiveRunsPageSizeDefault: 100,
  /** Max page size for the caller's unfinished chat runs. */
  chatActiveRunsPageSizeMax: 100,
  /** Default page size for one chat thread's message history. The reader
   *  loads the most recent page first and fetches older pages on demand
   *  as the user scrolls up, so a long conversation never loads in full. */
  chatMessagesPageSizeDefault: 50,
  /** Max page size for one chat thread's message history. */
  chatMessagesPageSizeMax: 100,
  /** Hard cap on the per-send message window loaded for a chat turn. Threads
   *  that never form a compaction checkpoint (e.g. anonymized threads) rely on
   *  this so a send cannot load an unbounded history; sized well above the
   *  compaction trigger so a checkpointed thread's window is unaffected. */
  chatSendHistoryWindowMax: 500,
  /** Most values one anonymized chat keeps a placeholder for. Every request of
   *  the chat reads them all and looks them up in what it sends, which at this
   *  many takes a few seconds of work. A chat at the limit takes no new
   *  value. */
  chatThreadPlaceholdersMax: 100_000,
  /** Most of them one read returns. Room above the limit, which only a new
   *  value is held to: messages may list more than a chat now takes. */
  chatThreadPlaceholdersReadMax: 200_000,
  /** Most values one result of a connected service is remembered for. Those
   *  past it stay placeholders when they are sent to that service. */
  chatPlaceholderOriginsPerResultMax: 5000,
  /** Most different placeholders one call's arguments are looked up for. */
  chatPlaceholderOriginsPerCallMax: 5000,
  /**
   * Longest tool call id a new call gets (UTF-8 bytes). Providers and local
   * harnesses mint these ids and promise no character set; a path carries one,
   * and each byte percent-encodes to at most three.
   */
  chatToolCallIdBytesMax: 256,
  /** Largest arguments of one call an approval window shows (bytes). */
  chatWaitingCallInputBytesMax: 1_048_576,
  /** Max DOCX size for stamp injection (bytes): every stored DOCX, so a
   *  download is never left without its reference for being large. Stamping
   *  rewrites the archive the same way finalizing an upload strips one. */
  docxStampMaxBytes: UPLOAD_DOCUMENT_MAX_BYTES,
  /** Max inflated size of a footer, or of a part a DOCX describes itself with
   *  (custom properties, relationships, content types), that stamping reads.
   *  Real ones of the latter hold up to some 15 KB; this holds about 19,000
   *  linked addresses. */
  docxStampPackagePartMaxBytes: 4 * 1024 * 1024,
  /** Max inflated size of all footers, with their relationships, that one
   *  stamp operation parses. The largest in 4,385 public documents hold 82 KB. */
  docxStampFootersMaxBytes: 4 * 1024 * 1024,
  /** Max inflated size of the parts one stamp operation only looks through:
   *  all footers, for a stamp, and the parts beside the document and its
   *  footers, for bookmark numbers. Real ones hold up to 0.9 MB. */
  docxStampSearchedPartsMaxBytes: 16 * 1024 * 1024,
  /** Stored document bytes the whole-file work of one API process may hold
   *  at once: upload finalization, which reads, scans and may rewrite the
   *  file (peaking near six copies), and list verification's whole-document
   *  parse (about five). Exactly one maximum-size document, so the largest
   *  file fits the budget alone and its peak bounds every mix of smaller ones:
   *  about 1.2 GiB, inside the API container's share of the task. */
  documentBytesInFlight: UPLOAD_DOCUMENT_MAX_BYTES,
  /** How long whole-file work waits for that budget before it fails as
   *  retryable. A finalization waits before the upload is claimed, so the wait
   *  never counts against the claim timeout. */
  documentBytesAdmissionWaitMs: 20_000,
  workPoolHeavySidecarSlots: 1,
  workPoolHeavySidecarBytes: 150 * 1024 * 1024,
  workPoolHeavySidecarMaxWaiters: 0,
  workPoolHeavySidecarMaxWaitMs: 0,
  workPoolHeavySidecarDeadlineMs: 120_000,
  /** CPU-heavy file scans one API process runs at once; other replicas keep
   *  independent capacity. A single file above the byte budget runs alone. */
  workPoolFileScanSlots: 1,
  workPoolFileScanBytes: 150 * 1024 * 1024,
  /** Scans that may wait for a slot, and how long, before the request fails
   *  as retryable. */
  workPoolFileScanMaxWaiters: 32,
  workPoolFileScanMaxWaitMs: 20_000,
  workPoolFileScanDeadlineMs: 120_000,
  /** PDF render workers (image, text and CSV previews) one process runs at
   *  once. Each may reach `pdfRenderWorkerRssMaxBytes`, outside the process's
   *  own memory but inside its container's limit, so one at a time keeps
   *  that to one ceiling per container. Renders are bounded to seconds, so
   *  callers queue rather than fail. */
  workPoolPdfRenderSlots: 1,
  /** Renders that may wait for the slot. Each waiter holds its source
   *  (at most `fileDerivativeSourceMaxBytes`) while it waits. */
  workPoolPdfRenderMaxWaiters: 8,
  /** How long a render waits for the slot before it fails as retryable:
   *  one render's timeout, so the head of the queue always gets its turn. */
  workPoolPdfRenderMaxWaitMs: 60_000,
  /** Searches for listed terms one process runs at once, apart from the
   *  short file readings of the sidecar pool, which a long list would
   *  otherwise keep from starting. */
  workPoolDocumentMaskSlots: 1,
  /** Searches that may wait for the slot, each holding its text (at most
   *  `extractedContentMaxChars`), and how long, before the request fails as
   *  retryable. */
  workPoolDocumentMaskMaxWaiters: 8,
  workPoolDocumentMaskMaxWaitMs: 10_000,
  /** Chat scripts one API process runs at once. Each is a process that may
   *  reach `chatScriptWorkerRssMaxBytes` inside the API container's limit. */
  workPoolChatScriptSlots: 2,
  /** Users whose next script may wait for a slot, and how long, before the
   *  script is refused as busy. */
  workPoolChatScriptMaxWaiters: 8,
  workPoolChatScriptMaxWaitMs: 15_000,
  /** How long a script may hold its slot. The run's own start and total limits
   *  end it first. */
  workPoolChatScriptDeadlineMs: 150_000,
  /** Scripts of one user that may wait behind that user's running one, each
   *  up to `workPoolChatScriptMaxWaitMs`: the parallel subagents of one call. */
  chatScriptMaxWaitersPerUser: 7,
  /** Resident memory of one script process: the engine's own memory ceiling
   *  plus the runtime around it. */
  chatScriptWorkerRssMaxBytes: 256 * 1024 * 1024,
  /** Shared resident-memory ceiling for bounded DOCX parser child workers in
   *  one API process (1 persistent light worker at a time in Part 1). */
  childWorkerRssBudgetBytes: 768 * 1024 * 1024,
  /** Single-document DOCX parser worker (persistent light lane): 1 child at a
   *  time, soft-recycled above 256 MiB after a call completes, idle-recycled
   *  after 60 s. All Part 1 tuning constants live here in one place.
   *
   *  Prod API task memory budget (4,096 MiB total, environments/production/main.tf):
   *    1,024 MiB gotenberg + 1,024 MiB file-derivative-worker + 2,048 MiB API
   *    container (API process ~600 MiB derived from 7-day prod whole-task peak
   *    39.2% = 1,605 MiB incl. sidecars; verified against API-container-only
   *    CloudWatch peak before release) + 768 MiB light child = 3,412 MiB < 4,096 MiB.
   *
   *  Web client retry patience: react-query retries queries up to 3 times
   *  (15 s server wait x (1 + 3 retries) + 3 x 1 s Retry-After = 63 s > 45 s
   *  longest single reading operation). Mutations are intentionally not
   *  auto-retried (react-query.ts): a POST waits 15 s once and returns 503
   *  `service_busy` while preserving what the user typed. */
  docxLightInteractiveMaxWaitMs: 15_000,
  /** Shared interactive deadline (queue + worker start + reading), derived
   *  from `REQUEST_WORK_LIMIT_MS` (55 s) minus 5 s room for loading the file:
   *  reading gets `min(45 s, remaining)`. Background keeps 60 s + 45 s. */
  docxLightInteractiveTotalDeadlineMs: REQUEST_WORK_LIMIT_MS - 5000,
  docxLightBackgroundMaxWaitMs: 60_000,
  docxLightInteractiveMaxWaiters: 32,
  docxLightBackgroundMaxWaiters: 128,
  docxLightTimeoutMs: 45_000,
  docxLightOpenCheckTimeoutMs: 30_000,
  docxLightOpenCheckTimeoutTtlMs: 3 * 60_000,
  docxLightWorkerRssMaxBytes: 768 * 1024 * 1024,
  docxLightWorkerSoftRecycleRssBytes: 256 * 1024 * 1024,
  docxLightWorkerIdleMs: 60_000,
  docxLightMaxOutputBytes: 64 * 1024 * 1024,
  /** Max distinct footer parts one DOCX stamp operation may update. */
  docxStampFooterPartsMax: 64,
  /** Max org-wide custom blacklist terms for anonymization. */
  anonymizationBlacklistEntriesPerOrganization: 1000,
  /** Max workspace-scoped custom blacklist terms for anonymization. */
  anonymizationBlacklistEntriesPerWorkspace: 1000,
  /** Max variants per org-wide custom blacklist term. */
  anonymizationBlacklistVariantsPerEntry: 20,
  /** Max workspace-scoped anonymization allowlist (never-mask) entries. */
  anonymizationAllowlistEntriesPerWorkspace: 1000,
  /** Recent sessions scanned to detect a new-device/new-IP login. */
  newDeviceLoginSessionScanLimit: 10,
} as const;

export const FILE_SIZE_LIMIT_BYTES = {
  /** A stored document: a presigned upload, a download a tool fetches, and
   *  the bound every reader of a stored file reads it under. */
  document: UPLOAD_DOCUMENT_MAX_BYTES,
  /** A document sent as a multipart form field through the API, which reads
   *  the form whole; larger documents use a presigned upload. */
  multipartDocument: MULTIPART_DOCUMENT_MAX_BYTES,
  /** Structured data imports (clause JSON, contact sheets). */
  dataImport: 10 * 1024 * 1024,
  /** Agent skill packs (`SKILL.md` or a ZIP folder). */
  skillPack: 50 * 1024 * 1024,
  /** One file uploaded into an existing skill as a resource. */
  skillResource: SKILL_RESOURCE_UPLOAD_MAX_BYTES,
  /** Chat context file attachments. */
  chatContextFile: CHAT_CONTEXT_FILE_MAX_BYTES,
} as const;

/**
 * Longer-lived limits for new-account OTP requests. Rate-limited requests are
 * acknowledged without sending an OTP, keeping account state out of the HTTP
 * response while preserving existing users' login capacity.
 */
export const NEW_ACCOUNT_OTP_RATE_LIMITS = {
  get email() {
    return OTP_DELIVERY_RATE_LIMITS.newAccountEmail;
  },
  get ip() {
    return OTP_DELIVERY_RATE_LIMITS.newAccountAddress;
  },
};

/**
 * Fixed production response delay for sign-in email-OTP requests. Delivery and
 * suppression continue independently so provider latency cannot reveal account
 * state through the HTTP response.
 */
export const EMAIL_OTP_MIN_RESPONSE_DURATION_MS = 1000;

export type PublicCorpusLimitsConfiguration = typeof envPublicCorpus;

/**
 * Requests one address may make a minute to routes that answer from a stored
 * body (`answersFromStoredBody`), served, unknown and malformed alike. Each
 * costs one primary-key read. The web server fetches sitemap files for every
 * crawler from one address, so this lets one full pass over the decision
 * sitemap finish within an hour, while it caps what requests for files that do
 * not exist can cost.
 */
const PUBLIC_CORPUS_STORED_BODY_ADDRESS_MAX = 300;

/** Derive fleet request budgets from pool permits and assumed p95 latency.
 * Defaults are initial estimates: tune replica count, latency and overrides
 * against the first week's observations. Search may make 2–3 engine calls
 * per request; these budgets count requests, not individual engine calls. */
export const getPublicCorpusLimits = (
  configuration: PublicCorpusLimitsConfiguration,
) => {
  const dedicatedPool = configuration.PUBLIC_LAW_DATABASE_URL !== undefined;
  const rootReservation = Math.min(
    configuration.DATABASE_ROOT_POOL_MAX,
    configuration.PUBLIC_CORPUS_RESERVED_CONNECTIONS ??
      Math.max(1, Math.floor(configuration.DATABASE_ROOT_POOL_MAX / 4)),
  );
  const pool = dedicatedPool
    ? configuration.PUBLIC_LAW_DATABASE_POOL_MAX
    : rootReservation;
  const replicas = configuration.PUBLIC_CORPUS_ASSUMED_REPLICAS;
  const totalConcurrency = dedicatedPool ? 3 * pool : rootReservation;
  const searchConcurrency = Math.min(2 * pool, totalConcurrency);
  const aggregateConcurrency = dedicatedPool
    ? pool
    : Math.max(1, Math.floor(rootReservation / 2));
  type GlobalBudgetOptions = {
    permits: number;
    p95Seconds: number;
    override: number | undefined;
  };
  const globalBudget = ({
    permits,
    p95Seconds,
    override,
  }: GlobalBudgetOptions) => {
    const max =
      override ??
      Math.max(1, Math.floor((replicas * permits * 60) / p95Seconds));
    v.parse(
      v.pipe(
        v.number(),
        v.minValue(
          2,
          "Public corpus global request budgets must be at least 2",
        ),
      ),
      max,
    );
    return { duration: 60_000, max, localMax: Math.floor(max / replicas) };
  };
  const searchGlobal = globalBudget({
    permits: searchConcurrency,
    p95Seconds: configuration.PUBLIC_CORPUS_SEARCH_P95_SECONDS,
    override: configuration.PUBLIC_CORPUS_SEARCH_GLOBAL_MAX,
  });
  const aggregateGlobal = globalBudget({
    permits: aggregateConcurrency,
    p95Seconds: configuration.PUBLIC_CORPUS_AGGREGATE_P95_SECONDS,
    override: configuration.PUBLIC_CORPUS_AGGREGATE_GLOBAL_MAX,
  });
  const sitemapGlobal = globalBudget({
    permits: totalConcurrency,
    p95Seconds: configuration.PUBLIC_CORPUS_SITEMAP_P95_SECONDS,
    override: configuration.PUBLIC_CORPUS_SITEMAP_GLOBAL_MAX,
  });
  type AddressBudgetOptions = { configuredMax: number; globalMax: number };
  const addressBudget = ({
    configuredMax,
    globalMax,
  }: AddressBudgetOptions) => ({
    duration: 60_000,
    max: Math.min(configuredMax, Math.floor(globalMax / 2)),
  });
  return {
    totalConcurrency,
    // Its own bucket: the web server's address also spends `browse` for every
    // visitor's page, which sitemap traffic must never exhaust.
    storedBody: {
      address: {
        duration: 60_000,
        max: PUBLIC_CORPUS_STORED_BODY_ADDRESS_MAX,
      },
    },
    classes: {
      search: {
        concurrency: searchConcurrency,
        address: addressBudget({
          configuredMax: configuration.PUBLIC_CORPUS_SEARCH_ADDRESS_MAX,
          globalMax: searchGlobal.max,
        }),
        global: searchGlobal,
      },
      aggregate: {
        concurrency: aggregateConcurrency,
        address: addressBudget({
          configuredMax: 60,
          globalMax: aggregateGlobal.max,
        }),
        global: aggregateGlobal,
      },
      sitemap: {
        // Shared crawler origins keep an address quota independent of fleet capacity.
        address: {
          duration: 60_000,
          max: Math.min(600, sitemapGlobal.max - 1),
        },
        global: sitemapGlobal,
      },
      browse: { address: API_RATE_LIMITS.api },
    },
  };
};
