import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  and,
  asc,
  eq,
  getColumns,
  inArray,
  is,
  isNotNull,
  isNull,
  ne,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type { PgColumn } from "drizzle-orm/pg-core";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as v from "valibot";

import { compareCodeUnit } from "@stll/collation";
import { ZipArchive } from "@stll/docx-core/zip";
import { parseSource, walk } from "@stll/scripts/src/syntax-tree";

import * as schema from "@/api/db/schema";
import {
  buildDataExport,
  DATA_EXPORT_RECORD_BYTES_CAP,
  planDataExport,
} from "@/api/handlers/data-exports/build-export";
import type {
  ExportSink,
  ExportSource,
} from "@/api/handlers/data-exports/build-export";
import { createExportSource } from "@/api/handlers/data-exports/export-source";
import { partManifestSchema } from "@/api/handlers/data-exports/manifest-schema";
import type {
  ManifestRecordFile,
  PartManifest,
} from "@/api/handlers/data-exports/manifest-schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createRootMembershipScopedDb } from "@/api/lib/root-scoped-db";
import { seedDataExportCompleteness } from "@/api/tests/helpers/data-export-completeness";
import type { DataExportCompletenessFixture } from "@/api/tests/helpers/data-export-completeness";
import { applicationRoleDatabase } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const sourcePath = (fileName: string) => path.join(import.meta.dir, fileName);
const recordsPath = sourcePath("records.ts");
const exportSourcePath = sourcePath("export-source.ts");
const parseFile = (fileName: string) =>
  parseSource(fileName, readFileSync(fileName, "utf-8")).program;
const recordsAst = parseFile(recordsPath);
const exportSourceAst = parseFile(exportSourcePath);

const columnMapTableNames = (): string[] => {
  const tableNames = new Set<string>();
  walk(recordsAst, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.init?.type === "TSSatisfiesExpression" &&
      node.init.typeAnnotation.type === "TSTypeReference" &&
      node.init.typeAnnotation.typeName.type === "Identifier" &&
      node.init.typeAnnotation.typeName.name === "ColumnMap"
    ) {
      const tableType = node.init.typeAnnotation.typeArguments?.params.at(0);
      if (
        tableType?.type === "TSTypeQuery" &&
        tableType.exprName.type === "Identifier"
      ) {
        tableNames.add(tableType.exprName.name);
      }
    }
  });
  return [...tableNames].toSorted();
};

const sourceReadTableNames = (): string[] => {
  const tableNames = new Set<string>();
  walk(exportSourceAst, (node) => {
    if (
      node.type === "CallExpression" &&
      node.callee.type === "MemberExpression" &&
      !node.callee.computed &&
      node.callee.property.type === "Identifier" &&
      node.callee.property.name === "from"
    ) {
      const argument = node.arguments.at(0);
      if (argument?.type === "Identifier") {
        tableNames.add(argument.name);
      }
    }
  });
  return [...tableNames].toSorted();
};

type SchemaTableName = {
  [Name in keyof typeof schema]: (typeof schema)[Name] extends PgTable
    ? Name
    : never;
}[keyof typeof schema];

const RESEARCH_CORPUS_EXCLUSION =
  "Version 1 does not serialize reference corpora, research results or their processing state.";
const REQUEST_RECEIPT_EXCLUSION =
  "Request replay responses are short-lived coordination state, not portable organization records.";
const LIST_REVIEW_EXCLUSION =
  "List source review decisions belong to the list workflow, which version 1 does not serialize.";
const FORMAT_SCOPE_EXCLUSION =
  "Outside the version 1 document, task, contact, clause, template, time, expense and invoice record scope.";

const TABLE_CLASSIFICATIONS = {
  accountAuditLogs: FORMAT_SCOPE_EXCLUSION,
  accountDeletionEffectChunks: FORMAT_SCOPE_EXCLUSION,
  accountDeletionRemainders: FORMAT_SCOPE_EXCLUSION,
  accountDeletionRequests: FORMAT_SCOPE_EXCLUSION,
  accountExports: FORMAT_SCOPE_EXCLUSION,
  actionCostCalls: FORMAT_SCOPE_EXCLUSION,
  actionCostRecords: FORMAT_SCOPE_EXCLUSION,
  agentSkillCitations: FORMAT_SCOPE_EXCLUSION,
  agentSkillComments: FORMAT_SCOPE_EXCLUSION,
  agentSkillDraftFiles: FORMAT_SCOPE_EXCLUSION,
  agentSkillDrafts: FORMAT_SCOPE_EXCLUSION,
  agentSkillLawCallDays: FORMAT_SCOPE_EXCLUSION,
  agentSkillLawJobs: FORMAT_SCOPE_EXCLUSION,
  agentSkillLawMemberSettings: FORMAT_SCOPE_EXCLUSION,
  agentSkillOriginalCleanupRequests: FORMAT_SCOPE_EXCLUSION,
  agentSkillProposals: FORMAT_SCOPE_EXCLUSION,
  agentSkillResources: FORMAT_SCOPE_EXCLUSION,
  agentSkillRevisions: FORMAT_SCOPE_EXCLUSION,
  agentSkillGrants: FORMAT_SCOPE_EXCLUSION,
  agentSkills: FORMAT_SCOPE_EXCLUSION,
  aiMemories: FORMAT_SCOPE_EXCLUSION,
  anonymizationAllowlistEntries: FORMAT_SCOPE_EXCLUSION,
  anonymizationBlacklistEntries: FORMAT_SCOPE_EXCLUSION,
  chatRunOnUserChoices: FORMAT_SCOPE_EXCLUSION,
  citationStyleUserChoices: FORMAT_SCOPE_EXCLUSION,
  dictationVocabularyTerms: FORMAT_SCOPE_EXCLUSION,
  auditLogs: FORMAT_SCOPE_EXCLUSION,
  bilingualTranslationRows: FORMAT_SCOPE_EXCLUSION,
  bilingualTranslationRuns: FORMAT_SCOPE_EXCLUSION,
  billingArrangements: FORMAT_SCOPE_EXCLUSION,
  billingCodes: FORMAT_SCOPE_EXCLUSION,
  billingDraftUserSettings: FORMAT_SCOPE_EXCLUSION,
  billingGuidelineFiles: FORMAT_SCOPE_EXCLUSION,
  bufferObjectCleanupIntents: FORMAT_SCOPE_EXCLUSION,
  businessRegistryCredentials: FORMAT_SCOPE_EXCLUSION,
  caseLawAnalysisFailures: RESEARCH_CORPUS_EXCLUSION,
  caseLawBrowseFacetCounts: RESEARCH_CORPUS_EXCLUSION,
  caseLawBulkLoadExceptions: RESEARCH_CORPUS_EXCLUSION,
  caseLawBulkLoadShards: RESEARCH_CORPUS_EXCLUSION,
  caseLawCalendarCounts: RESEARCH_CORPUS_EXCLUSION,
  caseLawCalendarDeltas: RESEARCH_CORPUS_EXCLUSION,
  caseLawCalendarProjections: RESEARCH_CORPUS_EXCLUSION,
  caseLawCalendarSeedState: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationArrivals: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationAuthoritySweep: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationDoctrineReviews: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationHostReopens: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationKeyReopens: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationResolutionCensus: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationResolutionCensusRuns: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationResolutionProgress: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitationReviews: RESEARCH_CORPUS_EXCLUSION,
  caseLawCitations: RESEARCH_CORPUS_EXCLUSION,
  caseLawCompletenessCensus: RESEARCH_CORPUS_EXCLUSION,
  caseLawCorpusJurisdictions: RESEARCH_CORPUS_EXCLUSION,
  caseLawCorpusPackRefs: RESEARCH_CORPUS_EXCLUSION,
  caseLawCorpusTombstones: RESEARCH_CORPUS_EXCLUSION,
  caseLawCorpusUploadIntents: RESEARCH_CORPUS_EXCLUSION,
  caseLawCourtDirectoryRanks: RESEARCH_CORPUS_EXCLUSION,
  caseLawCourtWeights: RESEARCH_CORPUS_EXCLUSION,
  caseLawCoverageSlices: RESEARCH_CORPUS_EXCLUSION,
  caseLawCoverageSummaries: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionAliasMovedIdentities: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionAliases: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionAnchorRedirects: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionCitationStats: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionCitationStatsState: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionFallbackIdentities: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionIdentifierBackfills: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionIdentifiers: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionJudges: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionMassime: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionReviews: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionSourceIdentities: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisionSupplements: RESEARCH_CORPUS_EXCLUSION,
  caseLawDecisions: RESEARCH_CORPUS_EXCLUSION,
  caseLawFtsConfigs: RESEARCH_CORPUS_EXCLUSION,
  caseLawHeldDecisionAttachments: RESEARCH_CORPUS_EXCLUSION,
  caseLawIndexJobs: RESEARCH_CORPUS_EXCLUSION,
  caseLawIngestionEvents: RESEARCH_CORPUS_EXCLUSION,
  caseLawIngestionFailureEvidence: RESEARCH_CORPUS_EXCLUSION,
  caseLawIsirStruckOffProceedings: RESEARCH_CORPUS_EXCLUSION,
  caseLawRemovedDecisions: RESEARCH_CORPUS_EXCLUSION,
  caseLawIsirAttachmentRaw: RESEARCH_CORPUS_EXCLUSION,
  caseLawIsirAttachmentRawScans: RESEARCH_CORPUS_EXCLUSION,
  caseLawIngestionFailures: RESEARCH_CORPUS_EXCLUSION,
  caseLawJudges: RESEARCH_CORPUS_EXCLUSION,
  caseLawMatterLinks: RESEARCH_CORPUS_EXCLUSION,
  caseLawPolarityRules: RESEARCH_CORPUS_EXCLUSION,
  caseLawPopulationCounts: RESEARCH_CORPUS_EXCLUSION,
  caseLawPopulationDeltas: RESEARCH_CORPUS_EXCLUSION,
  caseLawPopulationProjections: RESEARCH_CORPUS_EXCLUSION,
  caseLawPopulationSeedState: RESEARCH_CORPUS_EXCLUSION,
  caseLawProvisionAdmission: RESEARCH_CORPUS_EXCLUSION,
  caseLawProvisionCitations: RESEARCH_CORPUS_EXCLUSION,
  caseLawProvisionExtractionRevisions: RESEARCH_CORPUS_EXCLUSION,
  caseLawProvisionExtractionRevisionsRegistry: RESEARCH_CORPUS_EXCLUSION,
  caseLawProvisionExtractionScopes: RESEARCH_CORPUS_EXCLUSION,
  caseLawProvisionExtractions: RESEARCH_CORPUS_EXCLUSION,
  caseLawProvisionRepairCursors: RESEARCH_CORPUS_EXCLUSION,
  caseLawProvisionScopeTransitions: RESEARCH_CORPUS_EXCLUSION,
  caseLawRankingSignalChanges: RESEARCH_CORPUS_EXCLUSION,
  caseLawDroppedCopies: RESEARCH_CORPUS_EXCLUSION,
  caseLawSavedStates: RESEARCH_CORPUS_EXCLUSION,
  caseLawRereadRuns: RESEARCH_CORPUS_EXCLUSION,
  caseLawRereadItems: RESEARCH_CORPUS_EXCLUSION,
  caseLawRawSweeps: RESEARCH_CORPUS_EXCLUSION,
  caseLawReconciliationItems: RESEARCH_CORPUS_EXCLUSION,
  caseLawReconciliationWalkPages: RESEARCH_CORPUS_EXCLUSION,
  caseLawReconciliationWalks: RESEARCH_CORPUS_EXCLUSION,
  caseLawRemovalReconciliationItems: RESEARCH_CORPUS_EXCLUSION,
  caseLawWithdrawalHolds: RESEARCH_CORPUS_EXCLUSION,
  caseLawReplayAuditEvents: RESEARCH_CORPUS_EXCLUSION,
  caseLawReplayBatches: RESEARCH_CORPUS_EXCLUSION,
  caseLawReplayBlocked: RESEARCH_CORPUS_EXCLUSION,
  caseLawReplayDailyRows: RESEARCH_CORPUS_EXCLUSION,
  caseLawReplayEvidenceDailyRows: RESEARCH_CORPUS_EXCLUSION,
  caseLawFailureEvidenceRetryRecords: RESEARCH_CORPUS_EXCLUSION,
  caseLawReplaySourceProgress: RESEARCH_CORPUS_EXCLUSION,
  caseLawWholeSourceRolloverCharges: RESEARCH_CORPUS_EXCLUSION,
  caseLawResearchAnswers: RESEARCH_CORPUS_EXCLUSION,
  caseLawResearchColumns: RESEARCH_CORPUS_EXCLUSION,
  caseLawSearchBackfillFailures: RESEARCH_CORPUS_EXCLUSION,
  caseLawSearchDocumentPreviewPassages: RESEARCH_CORPUS_EXCLUSION,
  caseLawSearchDocuments: RESEARCH_CORPUS_EXCLUSION,
  caseLawSitemapChanges: RESEARCH_CORPUS_EXCLUSION,
  caseLawSitemapCountryGenerations: RESEARCH_CORPUS_EXCLUSION,
  caseLawVisibilityRevision: RESEARCH_CORPUS_EXCLUSION,
  caseLawSitemapDrainProgress: RESEARCH_CORPUS_EXCLUSION,
  caseLawSitemapRefreshCursor: RESEARCH_CORPUS_EXCLUSION,
  caseLawSitemapShardCounts: RESEARCH_CORPUS_EXCLUSION,
  caseLawSitemapShardFiles: RESEARCH_CORPUS_EXCLUSION,
  caseLawSitemapShards: RESEARCH_CORPUS_EXCLUSION,
  caseLawSitemapTouches: RESEARCH_CORPUS_EXCLUSION,
  caseLawSourceArrivals: RESEARCH_CORPUS_EXCLUSION,
  caseLawSources: RESEARCH_CORPUS_EXCLUSION,
  caseLawStatuteCitationCountState: RESEARCH_CORPUS_EXCLUSION,
  caseLawStatuteCitationCounts: RESEARCH_CORPUS_EXCLUSION,
  caseLawStatuteCitationMemberships: RESEARCH_CORPUS_EXCLUSION,
  cellMetadata: FORMAT_SCOPE_EXCLUSION,
  chatAgentPermissions: FORMAT_SCOPE_EXCLUSION,
  chatBrowserSiteGrants: FORMAT_SCOPE_EXCLUSION,
  chatBrowserSiteNotes: FORMAT_SCOPE_EXCLUSION,
  chatCommandReceipts: FORMAT_SCOPE_EXCLUSION,
  chatContentV3BackfillReceipts: FORMAT_SCOPE_EXCLUSION,
  chatLimitReminders: FORMAT_SCOPE_EXCLUSION,
  chatLocalRunStepContents: FORMAT_SCOPE_EXCLUSION,
  chatKeptQueuedMessages: FORMAT_SCOPE_EXCLUSION,
  chatMessageRevisions: FORMAT_SCOPE_EXCLUSION,
  chatMessageRewrites: FORMAT_SCOPE_EXCLUSION,
  chatMessageSearchDocuments: FORMAT_SCOPE_EXCLUSION,
  chatMessages: FORMAT_SCOPE_EXCLUSION,
  chatPlaceholderOrigins: FORMAT_SCOPE_EXCLUSION,
  chatQueueHolds: FORMAT_SCOPE_EXCLUSION,
  chatQueuedMessages: FORMAT_SCOPE_EXCLUSION,
  chatRunLogEntries: FORMAT_SCOPE_EXCLUSION,
  chatRunLogs: FORMAT_SCOPE_EXCLUSION,
  chatSecrets: FORMAT_SCOPE_EXCLUSION,
  chatSubagentRuns: FORMAT_SCOPE_EXCLUSION,
  chatThreadCompactions: FORMAT_SCOPE_EXCLUSION,
  chatThreadNames: FORMAT_SCOPE_EXCLUSION,
  chatThreadPlaceholders: FORMAT_SCOPE_EXCLUSION,
  chatThreadSearchDocuments: FORMAT_SCOPE_EXCLUSION,
  chatThreadSearchPreviewPassages: FORMAT_SCOPE_EXCLUSION,
  chatThreadReaderStates: FORMAT_SCOPE_EXCLUSION,
  chatFileDocuments: FORMAT_SCOPE_EXCLUSION,
  chatThreadShares: FORMAT_SCOPE_EXCLUSION,
  chatThreads: FORMAT_SCOPE_EXCLUSION,
  chatToolGrants: FORMAT_SCOPE_EXCLUSION,
  chatWaitingCallInputs: FORMAT_SCOPE_EXCLUSION,
  chatTurns: FORMAT_SCOPE_EXCLUSION,
  clauseCategories: "included",
  clauseVariants: "included",
  clauseVersions: "included",
  clauses: "included",
  clipboardPinEnvelopes: FORMAT_SCOPE_EXCLUSION,
  conflictCheckMatters: FORMAT_SCOPE_EXCLUSION,
  conflictChecks: FORMAT_SCOPE_EXCLUSION,
  contactExtractionUploads: FORMAT_SCOPE_EXCLUSION,
  contactImportRequests: FORMAT_SCOPE_EXCLUSION,
  contactRelationships: "included",
  contactSearchDocumentPreviewPassages: FORMAT_SCOPE_EXCLUSION,
  contactSearchDocuments: FORMAT_SCOPE_EXCLUSION,
  contacts: "included",
  corpusAddressHoldReports: RESEARCH_CORPUS_EXCLUSION,
  corpusAddressHolds: RESEARCH_CORPUS_EXCLUSION,
  corpusChangeLog: RESEARCH_CORPUS_EXCLUSION,
  corpusGenerationRoutes: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexGenerationFlips: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexGenerationRouteModes: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexGenerationSeedingPasses: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexGenerations: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexGroupEnrollments: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexGroupWithdrawals: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexJurisdictionServing: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexProjectionDeleteTasks: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexProjectionIntents: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexProjectionRevisions: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexProjectionStates: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexRouteDateWalks: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexRouteProofs: RESEARCH_CORPUS_EXCLUSION,
  corpusIndexRouteSeedings: RESEARCH_CORPUS_EXCLUSION,
  correspondence: FORMAT_SCOPE_EXCLUSION,
  correspondenceAllowedSenderMatters: FORMAT_SCOPE_EXCLUSION,
  correspondenceAllowedSenders: FORMAT_SCOPE_EXCLUSION,
  correspondenceAttachments: FORMAT_SCOPE_EXCLUSION,
  correspondenceCoverings: FORMAT_SCOPE_EXCLUSION,
  correspondenceDropLogs: FORMAT_SCOPE_EXCLUSION,
  correspondenceFilers: FORMAT_SCOPE_EXCLUSION,
  correspondenceSources: FORMAT_SCOPE_EXCLUSION,
  databaseBackfillStates: FORMAT_SCOPE_EXCLUSION,
  desktopDeviceProofReplays: FORMAT_SCOPE_EXCLUSION,
  desktopEditHandoffs: FORMAT_SCOPE_EXCLUSION,
  desktopEditSessions: FORMAT_SCOPE_EXCLUSION,
  desktopPresence: FORMAT_SCOPE_EXCLUSION,
  desktopRunnerAppCalls: FORMAT_SCOPE_EXCLUSION,
  desktopRunnerCommands: FORMAT_SCOPE_EXCLUSION,
  desktopRunnerEvents: FORMAT_SCOPE_EXCLUSION,
  desktopRunnerDocumentCalls: FORMAT_SCOPE_EXCLUSION,
  desktopRunnerFolderRestores: FORMAT_SCOPE_EXCLUSION,
  desktopRunnerRuns: FORMAT_SCOPE_EXCLUSION,
  desktopRunnerToolGrants: FORMAT_SCOPE_EXCLUSION,
  desktopRunners: FORMAT_SCOPE_EXCLUSION,
  desktopTimeEntryBatches: FORMAT_SCOPE_EXCLUSION,
  dictationLearnedFixes: FORMAT_SCOPE_EXCLUSION,
  documentCitations: FORMAT_SCOPE_EXCLUSION,
  documentCounters: FORMAT_SCOPE_EXCLUSION,
  documentNamingRuns: FORMAT_SCOPE_EXCLUSION,
  documentProcessingRuns: FORMAT_SCOPE_EXCLUSION,
  documentReferenceCounters: FORMAT_SCOPE_EXCLUSION,
  documentReviewFindingDecisions: FORMAT_SCOPE_EXCLUSION,
  documentReviewFindings: FORMAT_SCOPE_EXCLUSION,
  documentReviewParties: FORMAT_SCOPE_EXCLUSION,
  documentReviewReferencePassages: FORMAT_SCOPE_EXCLUSION,
  documentReviewRuns: FORMAT_SCOPE_EXCLUSION,
  documentTranslationRuns: FORMAT_SCOPE_EXCLUSION,
  documentTranslationUnits: FORMAT_SCOPE_EXCLUSION,
  documentTypes: FORMAT_SCOPE_EXCLUSION,
  documentUnderstandingRecords: FORMAT_SCOPE_EXCLUSION,
  docxSuggestions: FORMAT_SCOPE_EXCLUSION,
  emailDeliveryFailures: FORMAT_SCOPE_EXCLUSION,
  entities: "included",
  entityDeletionCleanupRequests: FORMAT_SCOPE_EXCLUSION,
  entityDeletionEffectChunks: FORMAT_SCOPE_EXCLUSION,
  entityLinks: FORMAT_SCOPE_EXCLUSION,
  entityVersionAiSummaries: FORMAT_SCOPE_EXCLUSION,
  entityVersionMinhashBands: FORMAT_SCOPE_EXCLUSION,
  entityVersionMinhashSignatures: FORMAT_SCOPE_EXCLUSION,
  entityVersions: "included",
  entityViews: FORMAT_SCOPE_EXCLUSION,
  euCompletionApprovals: RESEARCH_CORPUS_EXCLUSION,
  euCompletionControls: RESEARCH_CORPUS_EXCLUSION,
  euCompletionReceipts: RESEARCH_CORPUS_EXCLUSION,
  euCompletionRequestHours: RESEARCH_CORPUS_EXCLUSION,
  expenses: "included",
  extractedContent: FORMAT_SCOPE_EXCLUSION,
  extractionRuns: FORMAT_SCOPE_EXCLUSION,
  featureEnrolments: FORMAT_SCOPE_EXCLUSION,
  feedbackReports: FORMAT_SCOPE_EXCLUSION,
  fields: "included",
  fileChatThreads: FORMAT_SCOPE_EXCLUSION,
  fileComparisonUploads: FORMAT_SCOPE_EXCLUSION,
  flowDefinitions: FORMAT_SCOPE_EXCLUSION,
  flowRunSteps: FORMAT_SCOPE_EXCLUSION,
  flowRuns: FORMAT_SCOPE_EXCLUSION,
  folioCollabContributions: FORMAT_SCOPE_EXCLUSION,
  folioCollabPublications: FORMAT_SCOPE_EXCLUSION,
  folioCollabRoomRecords: FORMAT_SCOPE_EXCLUSION,
  folioCollabRoomTokens: FORMAT_SCOPE_EXCLUSION,
  folioCollabRooms: FORMAT_SCOPE_EXCLUSION,
  hostedCheckoutClaims: FORMAT_SCOPE_EXCLUSION,
  hostedCustomerErasures: FORMAT_SCOPE_EXCLUSION,
  hostedUsageWebhookEvents: FORMAT_SCOPE_EXCLUSION,
  inboxItemMarks: FORMAT_SCOPE_EXCLUSION,
  infoSoudTrackedCases: FORMAT_SCOPE_EXCLUSION,
  invoiceLines: "included",
  invoicePayments: "included",
  invoiceAdvanceDeductions: "included",
  invoiceSends: FORMAT_SCOPE_EXCLUSION,
  invoices: "included",
  justifications: FORMAT_SCOPE_EXCLUSION,
  keptTranscriptDeletions: FORMAT_SCOPE_EXCLUSION,
  legalGraphEdges: FORMAT_SCOPE_EXCLUSION,
  legalHolds: FORMAT_SCOPE_EXCLUSION,
  matterDeletionRemainders: FORMAT_SCOPE_EXCLUSION,
  legalListClaimCarryOutcomes: FORMAT_SCOPE_EXCLUSION,
  legalListClaimReviewEvents: FORMAT_SCOPE_EXCLUSION,
  legalListClaims: FORMAT_SCOPE_EXCLUSION,
  legalListColumns: FORMAT_SCOPE_EXCLUSION,
  legalListFactDetails: FORMAT_SCOPE_EXCLUSION,
  legalListGenerationCandidateSources: FORMAT_SCOPE_EXCLUSION,
  legalListGenerationCandidates: FORMAT_SCOPE_EXCLUSION,
  legalListGenerationRuns: FORMAT_SCOPE_EXCLUSION,
  legalListGenerationSources: FORMAT_SCOPE_EXCLUSION,
  commentMentions: FORMAT_SCOPE_EXCLUSION,
  documentCommentMentions: FORMAT_SCOPE_EXCLUSION,
  comments: FORMAT_SCOPE_EXCLUSION,
  legalListItemComments: FORMAT_SCOPE_EXCLUSION,
  legalListItemReviews: FORMAT_SCOPE_EXCLUSION,
  legalListItemSourceDecisions: LIST_REVIEW_EXCLUSION,
  legalListItemSources: FORMAT_SCOPE_EXCLUSION,
  legalListItems: FORMAT_SCOPE_EXCLUSION,
  legalListSections: FORMAT_SCOPE_EXCLUSION,
  legalListSourceDocuments: FORMAT_SCOPE_EXCLUSION,
  legalListVerificationBlocks: FORMAT_SCOPE_EXCLUSION,
  legalListVerificationReadReceipts: FORMAT_SCOPE_EXCLUSION,
  legalListVerificationRuns: FORMAT_SCOPE_EXCLUSION,
  legalLists: FORMAT_SCOPE_EXCLUSION,
  legalReaderAnnotations: FORMAT_SCOPE_EXCLUSION,
  legalReaderAnswerMessages: FORMAT_SCOPE_EXCLUSION,
  legalReaderAnswers: FORMAT_SCOPE_EXCLUSION,
  legislationAmendmentSnapshots: RESEARCH_CORPUS_EXCLUSION,
  legislationAmendments: RESEARCH_CORPUS_EXCLUSION,
  legislationCorrectionPlaces: RESEARCH_CORPUS_EXCLUSION,
  legislationCorrigenda: RESEARCH_CORPUS_EXCLUSION,
  legislationDocuments: RESEARCH_CORPUS_EXCLUSION,
  legislationFacetCounts: RESEARCH_CORPUS_EXCLUSION,
  legislationFacetRefreshes: RESEARCH_CORPUS_EXCLUSION,
  legislationIndexJobs: RESEARCH_CORPUS_EXCLUSION,
  legislationMatterLinks: RESEARCH_CORPUS_EXCLUSION,
  legislationSearchDocuments: RESEARCH_CORPUS_EXCLUSION,
  legislationSources: RESEARCH_CORPUS_EXCLUSION,
  legislationWorkChanges: RESEARCH_CORPUS_EXCLUSION,
  legislationWorkIdentifiers: RESEARCH_CORPUS_EXCLUSION,
  legislationWorkNames: RESEARCH_CORPUS_EXCLUSION,
  libraryCitationOccurrences: FORMAT_SCOPE_EXCLUSION,
  libraryCollectionWorks: FORMAT_SCOPE_EXCLUSION,
  libraryCollections: FORMAT_SCOPE_EXCLUSION,
  libraryEditions: FORMAT_SCOPE_EXCLUSION,
  libraryEditorialCoverages: FORMAT_SCOPE_EXCLUSION,
  libraryIngestionJobs: FORMAT_SCOPE_EXCLUSION,
  libraryRevisionParts: FORMAT_SCOPE_EXCLUSION,
  libraryRevisions: FORMAT_SCOPE_EXCLUSION,
  librarySections: FORMAT_SCOPE_EXCLUSION,
  librarySourceFiles: FORMAT_SCOPE_EXCLUSION,
  libraryUsageEvents: FORMAT_SCOPE_EXCLUSION,
  libraryUsageItems: FORMAT_SCOPE_EXCLUSION,
  libraryWorks: FORMAT_SCOPE_EXCLUSION,
  matterCounters: FORMAT_SCOPE_EXCLUSION,
  matterDeadlines: FORMAT_SCOPE_EXCLUSION,
  matterInboundAddresses: FORMAT_SCOPE_EXCLUSION,
  mcpConnectorAuthorizationReviews: FORMAT_SCOPE_EXCLUSION,
  mcpConnectors: FORMAT_SCOPE_EXCLUSION,
  mcpOAuthClients: FORMAT_SCOPE_EXCLUSION,
  mcpOAuthState: FORMAT_SCOPE_EXCLUSION,
  mcpUserConnections: FORMAT_SCOPE_EXCLUSION,
  mcpWebHandoff: FORMAT_SCOPE_EXCLUSION,
  modelRunBudgets: FORMAT_SCOPE_EXCLUSION,
  notificationMutes: FORMAT_SCOPE_EXCLUSION,
  notifications: FORMAT_SCOPE_EXCLUSION,
  numberSeries: FORMAT_SCOPE_EXCLUSION,
  numberSeriesAllocations: FORMAT_SCOPE_EXCLUSION,
  numberSeriesCounters: FORMAT_SCOPE_EXCLUSION,
  oauthGrantRevocations: FORMAT_SCOPE_EXCLUSION,
  recordingTranscriptionRuns: FORMAT_SCOPE_EXCLUSION,
  sessionSignIns: FORMAT_SCOPE_EXCLUSION,
  officeFileEvidence: FORMAT_SCOPE_EXCLUSION,
  organizationAccessStates: FORMAT_SCOPE_EXCLUSION,
  organizationConfiguredAccess: FORMAT_SCOPE_EXCLUSION,
  organizationCreationRequests: FORMAT_SCOPE_EXCLUSION,
  organizationDataExports: FORMAT_SCOPE_EXCLUSION,
  organizationFileObjects: FORMAT_SCOPE_EXCLUSION,
  organizationFileUsage: FORMAT_SCOPE_EXCLUSION,
  organizationGroups: FORMAT_SCOPE_EXCLUSION,
  organizationGroupMembers: FORMAT_SCOPE_EXCLUSION,
  organizationLetterheads: FORMAT_SCOPE_EXCLUSION,
  organizationProfessionalUseAcceptances: FORMAT_SCOPE_EXCLUSION,
  organizationSettings: FORMAT_SCOPE_EXCLUSION,
  // Supplier keys never enter exports. Service choices follow organizationSettings.
  organizationToolCredentials: FORMAT_SCOPE_EXCLUSION,
  outboundActions: FORMAT_SCOPE_EXCLUSION,
  owedWork: FORMAT_SCOPE_EXCLUSION,
  pdfHiddenTextChecks: FORMAT_SCOPE_EXCLUSION,
  pdfSigningSessions: FORMAT_SCOPE_EXCLUSION,
  pendingUploads: FORMAT_SCOPE_EXCLUSION,
  playbookDefinitionVersions: FORMAT_SCOPE_EXCLUSION,
  playbookDefinitions: FORMAT_SCOPE_EXCLUSION,
  properties: FORMAT_SCOPE_EXCLUSION,
  propertyDependencies: FORMAT_SCOPE_EXCLUSION,
  pushDevices: FORMAT_SCOPE_EXCLUSION,
  rateEntries: FORMAT_SCOPE_EXCLUSION,
  rateTables: FORMAT_SCOPE_EXCLUSION,
  referenceRateChanges: RESEARCH_CORPUS_EXCLUSION,
  referenceRateSeries: RESEARCH_CORPUS_EXCLUSION,
  registrationDailyBudget: FORMAT_SCOPE_EXCLUSION,
  reportExports: FORMAT_SCOPE_EXCLUSION,
  requestIdempotencyReceipts: REQUEST_RECEIPT_EXCLUSION,
  sanctionsContactMarks: FORMAT_SCOPE_EXCLUSION,
  sanctionsContactMatches: FORMAT_SCOPE_EXCLUSION,
  sanctionsContactScreenings: FORMAT_SCOPE_EXCLUSION,
  sanctionsEditionEntries: RESEARCH_CORPUS_EXCLUSION,
  sanctionsEditionFanouts: RESEARCH_CORPUS_EXCLUSION,
  sanctionsEditions: RESEARCH_CORPUS_EXCLUSION,
  sanctionsEntryPayloads: RESEARCH_CORPUS_EXCLUSION,
  sanctionsMonitoringBackfills: FORMAT_SCOPE_EXCLUSION,
  sanctionsOrganizationMarks: FORMAT_SCOPE_EXCLUSION,
  sanctionsScreeningEvents: FORMAT_SCOPE_EXCLUSION,
  sanctionsSources: RESEARCH_CORPUS_EXCLUSION,
  savedSearches: FORMAT_SCOPE_EXCLUSION,
  savedTimeNarratives: FORMAT_SCOPE_EXCLUSION,
  skillBlindTests: FORMAT_SCOPE_EXCLUSION,
  skillBuilds: FORMAT_SCOPE_EXCLUSION,
  schedulerJobRuns: FORMAT_SCOPE_EXCLUSION,
  schedulerJobs: FORMAT_SCOPE_EXCLUSION,
  scoutRuns: FORMAT_SCOPE_EXCLUSION,
  searchDocumentPreviewPassages: FORMAT_SCOPE_EXCLUSION,
  searchDocuments: FORMAT_SCOPE_EXCLUSION,
  searchHistoryCountryClears: FORMAT_SCOPE_EXCLUSION,
  searchHistoryEntries: FORMAT_SCOPE_EXCLUSION,
  searchHistoryOwners: FORMAT_SCOPE_EXCLUSION,
  searchHistoryTombstones: FORMAT_SCOPE_EXCLUSION,
  searchProjectionRepairQueue: FORMAT_SCOPE_EXCLUSION,
  securityEmailLog: FORMAT_SCOPE_EXCLUSION,
  sellerProfiles: "included",
  settlementAccounts: "included",
  serviceOAuthClients: FORMAT_SCOPE_EXCLUSION,
  sharepointConnections: FORMAT_SCOPE_EXCLUSION,
  sharepointFileLinks: FORMAT_SCOPE_EXCLUSION,
  sharepointOAuthState: FORMAT_SCOPE_EXCLUSION,
  sharepointPushAttempts: FORMAT_SCOPE_EXCLUSION,
  sharepointSyncConflicts: FORMAT_SCOPE_EXCLUSION,
  sharepointWriteRuns: FORMAT_SCOPE_EXCLUSION,
  signalEvents: FORMAT_SCOPE_EXCLUSION,
  signals: FORMAT_SCOPE_EXCLUSION,
  aiExecutionRecords: FORMAT_SCOPE_EXCLUSION,
  softLawDocumentLocators: RESEARCH_CORPUS_EXCLUSION,
  softLawDocumentVersions: RESEARCH_CORPUS_EXCLUSION,
  softLawDocuments: RESEARCH_CORPUS_EXCLUSION,
  softLawIngestionAttempts: RESEARCH_CORPUS_EXCLUSION,
  softLawSources: RESEARCH_CORPUS_EXCLUSION,
  statuteSitemapShards: RESEARCH_CORPUS_EXCLUSION,
  styleSets: FORMAT_SCOPE_EXCLUSION,
  syntheticSessionControl: FORMAT_SCOPE_EXCLUSION,
  systemAuditRuns: FORMAT_SCOPE_EXCLUSION,
  taskAssignees: "included",
  templateCategories: "included",
  templateChatThreads: FORMAT_SCOPE_EXCLUSION,
  templateClauses: FORMAT_SCOPE_EXCLUSION,
  templateDeletionCleanupRequests: FORMAT_SCOPE_EXCLUSION,
  templateFills: FORMAT_SCOPE_EXCLUSION,
  templateLookupFormatUserDefaults: FORMAT_SCOPE_EXCLUSION,
  templateLookupFormats: FORMAT_SCOPE_EXCLUSION,
  templatePersistenceRequests: FORMAT_SCOPE_EXCLUSION,
  templateRecipes: FORMAT_SCOPE_EXCLUSION,
  templateVersions: "included",
  templates: "included",
  timeDailyTargets: FORMAT_SCOPE_EXCLUSION,
  timeEntries: "included",
  timeEntrySuggestions: FORMAT_SCOPE_EXCLUSION,
  timeEntryTimerStates: FORMAT_SCOPE_EXCLUSION,
  timeTimerConfirmations: FORMAT_SCOPE_EXCLUSION,
  timeTimers: FORMAT_SCOPE_EXCLUSION,
  timerActivityDevices: FORMAT_SCOPE_EXCLUSION,
  unsavedDocumentCopies:
    "Private recovery drafts are visible only to their author, outside the organization archive.",
  usageAllocations: FORMAT_SCOPE_EXCLUSION,
  usageEntitlements: FORMAT_SCOPE_EXCLUSION,
  usageEvents: FORMAT_SCOPE_EXCLUSION,
  usageLaneCounters: FORMAT_SCOPE_EXCLUSION,
  usagePolicies: FORMAT_SCOPE_EXCLUSION,
  usageSeatAssignments: FORMAT_SCOPE_EXCLUSION,
  userFiles: FORMAT_SCOPE_EXCLUSION,
  userProfessionalUseAcceptances: FORMAT_SCOPE_EXCLUSION,
  vatRates: FORMAT_SCOPE_EXCLUSION,
  waitingExtractionStarts: FORMAT_SCOPE_EXCLUSION,
  workObligationEvents: FORMAT_SCOPE_EXCLUSION,
  workObligations: FORMAT_SCOPE_EXCLUSION,
  workspaceContacts: "included",
  workspaceMembers: FORMAT_SCOPE_EXCLUSION,
  workspaceSearchDocumentPreviewPassages: FORMAT_SCOPE_EXCLUSION,
  workspaceSearchDocuments: FORMAT_SCOPE_EXCLUSION,
  workspaceViewTemplates: FORMAT_SCOPE_EXCLUSION,
  workspaceViews: FORMAT_SCOPE_EXCLUSION,
  workspaces: "included",
} as const satisfies Record<SchemaTableName, string>;

const recordRowsSchema = v.array(v.record(v.string(), v.unknown()));
type JsonRow = Record<string, unknown>;

const required = <Value>(
  value: Value | null | undefined,
  label: string,
): Value => {
  if (value === null || value === undefined) {
    throw new Error(`Archive is missing ${label}`);
  }
  return value;
};

const rowIds = (rows: readonly JsonRow[]): string[] =>
  rows.map((row) => v.parse(v.string(), row["id"])).toSorted();

const nestedRows = (rows: readonly JsonRow[], key: string): JsonRow[] =>
  rows.flatMap((row) => v.parse(recordRowsSchema, row[key]));

const sortIds = (values: readonly string[]): string[] => [...values].toSorted();

const composite = (row: JsonRow, keys: readonly string[]) =>
  keys.map((key) => v.parse(v.string(), row[key])).join("\u0000");

const memorySink = () => {
  const parts = new Map<string, Uint8Array[]>();
  const sink: ExportSink = {
    openPart: (fileName) => {
      const chunks: Uint8Array[] = [];
      parts.set(fileName, chunks);
      return {
        write: async (chunk) => {
          chunks.push(chunk);
        },
        close: async () => {},
      };
    },
  };
  return { parts, sink };
};

const foundFile = (data: Uint8Array) => ({
  type: "found" as const,
  sizeBytes: data.byteLength,
  chunks: (async function* () {
    yield data;
  })(),
});

const readRecordTable = async (
  zip: ZipArchive,
  ref: ManifestRecordFile,
): Promise<JsonRow[]> => {
  const file = required(zip.entry(ref.json), ref.json);
  const rows = v.parse(recordRowsSchema, JSON.parse(await file.text()));
  expect(rows).toHaveLength(ref.count);
  return rows;
};

const buildArchive = async (fixture: DataExportCompletenessFixture) => {
  const db = createRootMembershipScopedDb(
    { organizationId: fixture.organizationId, userId: fixture.userId },
    applicationRoleDatabase(fixture.db),
  );
  const baseSource = createExportSource({
    db,
    organizationId: fixture.organizationId,
    signal: new AbortController().signal,
    pace: async () => {},
  });
  const source: ExportSource = {
    ...baseSource,
    readFile: async (ref) => {
      const data =
        ref.type === "document"
          ? fixture.documentFileBytes.get(ref.fileId)
          : new Uint8Array(32);
      return data === undefined ? { type: "missing" } : foundFile(data);
    },
  };
  const plan = (
    await planDataExport({
      source,
      partTargetBytes: Number.MAX_SAFE_INTEGER,
      recordBytesCap: DATA_EXPORT_RECORD_BYTES_CAP,
      scope: { versions: "all" },
      pace: async () => {},
    })
  ).unwrap();
  expect(plan.parts).toHaveLength(1);
  expect(plan.mattersTotal).toBe(2);

  const memory = memorySink();
  const built = await buildDataExport({
    exportId: "00000000-0000-4000-8000-000000000001",
    organization: {
      id: fixture.organizationId,
      name: "Export completeness organization",
    },
    requestedBy: fixture.userId,
    createdAt: new Date("2026-10-29T00:00:00.000Z"),
    scope: { versions: "all" },
    plan,
    completedParts: [],
    source,
    sink: memory.sink,
    pace: async () => {},
    signal: new AbortController().signal,
    onPartComplete: async () => {},
    beforePart: async () => {},
    now: () => new Date("2026-10-29T00:01:00.000Z"),
  });
  const manifest = built.unwrap();
  expect(manifest.parts).toHaveLength(1);
  const [, chunks] = required([...memory.parts.entries()].at(0), "built part");
  const zip = await ZipArchive.read(Buffer.concat(chunks));
  const plannedPart = required(plan.parts.at(0), "first planned part");
  const partFile = required(
    zip.entry(plannedPart.paths.manifest),
    plannedPart.paths.manifest,
  );
  const part = v.parse(partManifestSchema, JSON.parse(await partFile.text()));
  return { plan, part, zip };
};

type ArchiveMatterRows = {
  matter: PartManifest["matters"][number];
  matterRecord: { id: string; contacts: JsonRow[] };
  tasks: JsonRow[];
  timeEntries: JsonRow[];
  expenses: JsonRow[];
  invoices: JsonRow[];
};

type InvoiceChildren = Record<
  "lines" | "payments" | "advanceDeductions",
  JsonRow[]
>;

type ArchiveRows = {
  invoices: JsonRow[];
  part: PartManifest;
  actualIds: Record<string, readonly string[]>;
  templateVersionIds: string[];
  documentFileIds: string[];
  documentVersionCount: number;
  sellerProfiles: JsonRow[];
  settlementAccounts: JsonRow[];
  clauseCategories: JsonRow[];
  templateCategories: JsonRow[];
};

const readArchiveRows = async (
  zip: ZipArchive,
  part: PartManifest,
  userId: DataExportCompletenessFixture["userId"],
): Promise<ArchiveRows> => {
  const organization = required(
    part.organizationRecords,
    "organization records",
  );
  const organizationRows = {
    contacts: await readRecordTable(zip, organization.contacts),
    contactRelationships: await readRecordTable(
      zip,
      organization.contactRelationships,
    ),
    clauses: await readRecordTable(zip, organization.clauses),
    templates: await readRecordTable(zip, organization.templates),
    unassignedTimeEntries: await readRecordTable(
      zip,
      organization.unassignedTimeEntries,
    ),
    invoices: await readRecordTable(zip, organization.invoices),
    sellerProfiles: await readRecordTable(zip, organization.sellerProfiles),
    settlementAccounts: await readRecordTable(
      zip,
      organization.settlementAccounts,
    ),
    clauseCategories: await readRecordTable(zip, organization.clauseCategories),
    templateCategories: await readRecordTable(
      zip,
      organization.templateCategories,
    ),
  };
  const matters: ArchiveMatterRows[] = await Promise.all(
    part.matters.map(async (matter) => ({
      matter,
      matterRecord: v.parse(
        v.object({ id: v.string(), contacts: recordRowsSchema }),
        JSON.parse(
          await required(
            zip.entry(matter.records.matter),
            "matter record",
          ).text(),
        ),
      ),
      tasks: await readRecordTable(zip, matter.records.tasks),
      timeEntries: await readRecordTable(zip, matter.records.timeEntries),
      expenses: await readRecordTable(zip, matter.records.expenses),
      invoices: await readRecordTable(zip, matter.records.invoices),
    })),
  );
  const invoiceRows = [
    ...organizationRows.invoices,
    ...matters.flatMap(({ invoices: rows }) => rows),
  ];
  const taskRows = matters.flatMap(({ tasks }) => tasks);
  const expenseRows = matters.flatMap(({ expenses }) => expenses);
  const documents = part.matters.flatMap((matter) => matter.documents);
  const versions = documents.flatMap((document) => document.versions);
  const fileRefs = versions.flatMap((version) => version.files);
  const clauses = organizationRows.clauses;
  const attributedClause = required(
    clauses.find((row) => row["title"] === "Categorized clause"),
    "clause with an attributed edit",
  );
  expect(attributedClause).toMatchObject({
    bodyUpdatedBy: userId,
    bodyUpdatedAt: "2026-01-02T10:00:00.000Z",
  });
  const history = nestedRows([attributedClause], "versions");
  expect(history.find((row) => row["version"] === -1)).toMatchObject({
    kind: "autosave",
    bodyUpdatedBy: userId,
    bodyUpdatedAt: "2026-01-02T09:00:00.000Z",
    body: [{ text: "Earlier working text" }],
  });
  const templates = organizationRows.templates;
  const taskAssignees = nestedRows(taskRows, "assignees");
  const matterContacts = matters.flatMap(
    ({ matterRecord }) => matterRecord.contacts,
  );
  const actualIds: Record<string, readonly string[]> = {
    workspaces: part.matters.map((matter) => matter.id),
    fields: fileRefs.map((file) => file.fieldId),
    entities: [
      ...rowIds(taskRows),
      ...part.matters.flatMap((matter) =>
        matter.folders.map((folder) => folder.id),
      ),
      ...documents.map((document) => document.id),
    ],
    entityVersions: versions.map((version) => version.id),
    workspaceContacts: rowIds(matterContacts),
    taskAssignees: taskAssignees.map((row) =>
      composite(row, ["entityId", "userId", "role"]),
    ),
    timeEntries: rowIds([
      ...organizationRows.unassignedTimeEntries,
      ...matters.flatMap(({ timeEntries: rows }) => rows),
    ]),
    expenses: rowIds(expenseRows),
    invoices: rowIds(invoiceRows),
    invoiceLines: rowIds(nestedRows(invoiceRows, "lines")),
    invoicePayments: rowIds(nestedRows(invoiceRows, "payments")),
    invoiceAdvanceDeductions: rowIds(
      nestedRows(invoiceRows, "advanceDeductions"),
    ),
    contacts: rowIds(organizationRows.contacts),
    contactRelationships: rowIds(organizationRows.contactRelationships),
    clauses: rowIds(clauses),
    templates: rowIds(templates),
    sellerProfiles: rowIds(organizationRows.sellerProfiles),
    settlementAccounts: rowIds(organizationRows.settlementAccounts),
    clauseCategories: rowIds(organizationRows.clauseCategories),
    templateCategories: rowIds(organizationRows.templateCategories),
    clauseVersions: rowIds(nestedRows(clauses, "versions")),
    clauseVariants: rowIds(nestedRows(clauses, "variants")),
    templateVersions: rowIds(nestedRows(templates, "versions")),
  };
  return {
    part,
    invoices: invoiceRows,
    actualIds,
    templateVersionIds: organization.templateFiles.map(
      (file) => file.templateVersionId,
    ),
    documentFileIds: fileRefs.map((file) => file.fileId),
    documentVersionCount: versions.length,
    sellerProfiles: organizationRows.sellerProfiles,
    settlementAccounts: organizationRows.settlementAccounts,
    clauseCategories: organizationRows.clauseCategories,
    templateCategories: organizationRows.templateCategories,
  };
};

type DatabaseRows = {
  children: InvoiceChildren;
  eligibleMatterIds: string[];
  expectedIds: Record<string, readonly string[]>;
  templateVersionIds: string[];
  documentFileIds: string[];
  documentVersionCount: number;
};

const readDocumentDatabaseRows = async (
  db: TestDatabase,
  eligibleMatterIds: readonly SafeId<"workspace">[],
) => {
  const documentRows = await db
    .select({ id: schema.entities.id })
    .from(schema.entities)
    .where(
      and(
        inArray(schema.entities.workspaceId, eligibleMatterIds),
        inArray(schema.entities.kind, ["document", "message"]),
      ),
    );
  const documentEntityIds = documentRows.map((row) => row.id);
  const entityVersionRows = await db
    .select({ id: schema.entityVersions.id })
    .from(schema.entityVersions)
    .where(inArray(schema.entityVersions.entityId, documentEntityIds));
  const fieldRows = await db
    .select({
      id: schema.fields.id,
      entityVersionId: schema.fields.entityVersionId,
      content: schema.fields.content,
    })
    .from(schema.fields)
    .where(
      inArray(
        schema.fields.entityVersionId,
        entityVersionRows.map((row) => row.id),
      ),
    );
  const fileFieldRows = fieldRows.filter((row) => row.content.type === "file");
  return { entityVersionRows, fileFieldRows };
};

const readOrganizationCategoryRows = async (
  db: TestDatabase,
  organizationId: SafeId<"organization">,
) => {
  const [
    sellerProfiles,
    settlementAccounts,
    clauseCategories,
    templateCategories,
  ] = await Promise.all([
    db
      .select({ id: schema.sellerProfiles.id })
      .from(schema.sellerProfiles)
      .where(eq(schema.sellerProfiles.organizationId, organizationId)),
    db
      .select({ id: schema.settlementAccounts.id })
      .from(schema.settlementAccounts)
      .where(eq(schema.settlementAccounts.organizationId, organizationId)),
    db
      .select({ id: schema.clauseCategories.id })
      .from(schema.clauseCategories)
      .where(eq(schema.clauseCategories.organizationId, organizationId)),
    db
      .select({ id: schema.templateCategories.id })
      .from(schema.templateCategories)
      .where(eq(schema.templateCategories.organizationId, organizationId)),
  ]);
  return {
    sellerProfiles,
    settlementAccounts,
    clauseCategories,
    templateCategories,
  };
};

const readDatabaseRows = async (
  db: TestDatabase,
  fixture: DataExportCompletenessFixture,
): Promise<DatabaseRows> => {
  const eligibleMatterRows = await db
    .select({ id: schema.workspaces.id })
    .from(schema.workspaces)
    .where(
      and(
        eq(schema.workspaces.organizationId, fixture.organizationId),
        isNotNull(schema.workspaces.clientId),
        ne(schema.workspaces.status, "deleting"),
      ),
    );
  const eligibleMatterIds = eligibleMatterRows.map((row) => row.id);
  expect(eligibleMatterIds).toHaveLength(2);
  const organizationInvoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, fixture.organizationId),
        isNull(schema.invoices.workspaceId),
      ),
    );
  const matterInvoices = await db
    .select({ id: schema.invoices.id })
    .from(schema.invoices)
    .where(
      and(
        eq(schema.invoices.organizationId, fixture.organizationId),
        inArray(schema.invoices.workspaceId, eligibleMatterIds),
      ),
    );
  const allInvoiceIds = [
    ...organizationInvoices.map((row) => row.id),
    ...matterInvoices.map((row) => row.id),
  ];
  const {
    sellerProfiles,
    settlementAccounts,
    clauseCategories,
    templateCategories,
  } = await readOrganizationCategoryRows(db, fixture.organizationId);
  const [
    invoiceLineRows,
    invoicePaymentRows,
    invoiceAdvanceDeductionRows,
    contactRows,
    relationshipRows,
    clauseRows,
    clauseVersionRows,
    clauseVariantRows,
    templateRows,
    templateVersionRows,
    unassignedTimeRows,
    matterTimeRows,
    expenseRows,
    entityRows,
    matterContactRows,
    taskAssigneeRows,
  ] = await Promise.all([
    db
      .select()
      .from(schema.invoiceLines)
      .where(
        and(
          eq(schema.invoiceLines.organizationId, fixture.organizationId),
          inArray(schema.invoiceLines.invoiceId, allInvoiceIds),
        ),
      ),
    db
      .select()
      .from(schema.invoicePayments)
      .where(
        and(
          eq(schema.invoicePayments.organizationId, fixture.organizationId),
          inArray(schema.invoicePayments.invoiceId, allInvoiceIds),
        ),
      ),
    db
      .select()
      .from(schema.invoiceAdvanceDeductions)
      .where(
        and(
          eq(
            schema.invoiceAdvanceDeductions.organizationId,
            fixture.organizationId,
          ),
          inArray(schema.invoiceAdvanceDeductions.invoiceId, allInvoiceIds),
        ),
      ),
    db
      .select({ id: schema.contacts.id })
      .from(schema.contacts)
      .where(eq(schema.contacts.organizationId, fixture.organizationId)),
    db
      .select({ id: schema.contactRelationships.id })
      .from(schema.contactRelationships)
      .where(
        eq(schema.contactRelationships.organizationId, fixture.organizationId),
      ),
    db
      .select({ id: schema.clauses.id })
      .from(schema.clauses)
      .where(eq(schema.clauses.organizationId, fixture.organizationId)),
    db
      .select({ id: schema.clauseVersions.id })
      .from(schema.clauseVersions)
      .where(eq(schema.clauseVersions.organizationId, fixture.organizationId)),
    db
      .select({ id: schema.clauseVariants.id })
      .from(schema.clauseVariants)
      .where(eq(schema.clauseVariants.organizationId, fixture.organizationId)),
    db
      .select({ id: schema.templates.id })
      .from(schema.templates)
      .where(eq(schema.templates.organizationId, fixture.organizationId)),
    db
      .select({ id: schema.templateVersions.id })
      .from(schema.templateVersions)
      .where(
        eq(schema.templateVersions.organizationId, fixture.organizationId),
      ),
    db
      .select({ id: schema.timeEntries.id })
      .from(schema.timeEntries)
      .where(
        and(
          eq(schema.timeEntries.organizationId, fixture.organizationId),
          isNull(schema.timeEntries.workspaceId),
        ),
      ),
    db
      .select({ id: schema.timeEntries.id })
      .from(schema.timeEntries)
      .where(
        and(
          eq(schema.timeEntries.organizationId, fixture.organizationId),
          inArray(schema.timeEntries.workspaceId, eligibleMatterIds),
        ),
      ),
    db
      .select({ id: schema.expenses.id })
      .from(schema.expenses)
      .where(
        and(
          eq(schema.expenses.organizationId, fixture.organizationId),
          inArray(schema.expenses.workspaceId, eligibleMatterIds),
        ),
      ),
    db
      .select({ id: schema.entities.id })
      .from(schema.entities)
      .where(
        and(
          inArray(schema.entities.workspaceId, eligibleMatterIds),
          ne(schema.entities.kind, "link"),
        ),
      ),
    db
      .select({ id: schema.workspaceContacts.id })
      .from(schema.workspaceContacts)
      .where(inArray(schema.workspaceContacts.workspaceId, eligibleMatterIds)),
    db
      .select({
        entityId: schema.taskAssignees.entityId,
        userId: schema.taskAssignees.userId,
        role: schema.taskAssignees.role,
      })
      .from(schema.taskAssignees)
      .where(inArray(schema.taskAssignees.workspaceId, eligibleMatterIds)),
  ]);
  const { entityVersionRows, fileFieldRows } = await readDocumentDatabaseRows(
    db,
    eligibleMatterIds,
  );
  const expectedIds: Record<string, readonly string[]> = {
    workspaces: eligibleMatterIds,
    fields: fileFieldRows.map((row) => row.id),
    entities: entityRows.map((row) => row.id),
    entityVersions: entityVersionRows.map((row) => row.id),
    workspaceContacts: matterContactRows.map((row) => row.id),
    taskAssignees: taskAssigneeRows.map(
      (row) => `${row.entityId}\u0000${row.userId}\u0000${row.role}`,
    ),
    timeEntries: [...unassignedTimeRows, ...matterTimeRows].map(
      (row) => row.id,
    ),
    expenses: expenseRows.map((row) => row.id),
    invoices: allInvoiceIds,
    invoiceLines: invoiceLineRows.map((row) => row.id),
    invoicePayments: invoicePaymentRows.map((row) => row.id),
    invoiceAdvanceDeductions: invoiceAdvanceDeductionRows.map((row) => row.id),
    contacts: contactRows.map((row) => row.id),
    contactRelationships: relationshipRows.map((row) => row.id),
    clauses: clauseRows.map((row) => row.id),
    templates: templateRows.map((row) => row.id),
    sellerProfiles: sellerProfiles.map((row) => row.id),
    settlementAccounts: settlementAccounts.map((row) => row.id),
    clauseCategories: clauseCategories.map((row) => row.id),
    templateCategories: templateCategories.map((row) => row.id),
    clauseVersions: clauseVersionRows.map((row) => row.id),
    clauseVariants: clauseVariantRows.map((row) => row.id),
    templateVersions: templateVersionRows.map((row) => row.id),
  };
  return {
    eligibleMatterIds,
    children: {
      lines: invoiceLineRows,
      payments: invoicePaymentRows,
      advanceDeductions: invoiceAdvanceDeductionRows,
    },
    expectedIds,
    templateVersionIds: templateVersionRows.map((row) => row.id),
    documentFileIds: fileFieldRows.flatMap((row) =>
      row.content.type === "file" ? [row.content.id] : [],
    ),
    documentVersionCount: entityVersionRows.length,
  };
};

type ScopeForTableOptions = {
  table: PgTable;
  fixture: DataExportCompletenessFixture;
  matterIds: readonly string[];
};

const scopeForTable = ({
  table,
  fixture,
  matterIds,
}: ScopeForTableOptions): SQL => {
  const columns = Object.values(getColumns(table));
  const predicates: SQL[] = [];
  const organizationColumn = columns.find(
    (column) => column.name === "organization_id",
  );
  const workspaceColumn = columns.find(
    (column) => column.name === "workspace_id",
  );
  if (organizationColumn !== undefined) {
    predicates.push(sql`${organizationColumn} = ${fixture.organizationId}`);
  } else if (workspaceColumn !== undefined) {
    const ids = sql.join(
      matterIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const matterScope = sql`${workspaceColumn} IN (${ids})`;
    predicates.push(matterScope);
  }
  if (predicates.length === 0) {
    throw new Error(`No tenant scope for ${getTableConfig(table).name}`);
  }
  return sql.join(predicates, sql` AND `);
};

type AssertNullableForeignKeyCoverageOptions = {
  db: TestDatabase;
  fixture: DataExportCompletenessFixture;
  sourceTables: readonly string[];
  matterIds: readonly string[];
};

const assertNullableForeignKeyCoverage = async ({
  db,
  fixture,
  sourceTables,
  matterIds,
}: AssertNullableForeignKeyCoverageOptions): Promise<void> => {
  const exports = new Map(Object.entries(schema));
  for (const tableName of sourceTables) {
    const value = exports.get(tableName);
    if (value === undefined || !is(value, PgTable)) {
      throw new Error(`Missing schema table ${tableName}`);
    }
    const table = value;
    const nullableForeignKeyColumns = new Map<string, PgColumn>();
    for (const foreignKey of getTableConfig(table).foreignKeys) {
      for (const column of foreignKey.reference().columns) {
        if (!column.notNull) {
          nullableForeignKeyColumns.set(column.name, column);
        }
      }
    }
    const scope = scopeForTable({ table, fixture, matterIds });
    for (const [columnName, column] of nullableForeignKeyColumns) {
      const rows = await db
        .select({
          nullCount: sql<number>`count(*) FILTER (WHERE ${column} IS NULL)::integer`,
          nonNullCount: sql<number>`count(*) FILTER (WHERE ${column} IS NOT NULL)::integer`,
        })
        .from(table)
        .where(scope);
      const { nullCount, nonNullCount } = required(
        rows.at(0),
        "nullable parent counts",
      );
      expect(
        nullCount,
        `${tableName}.${columnName} NULL fixture`,
      ).toBeGreaterThan(0);
      expect(
        nonNullCount,
        `${tableName}.${columnName} non-NULL fixture`,
      ).toBeGreaterThan(0);
    }
  }
};

type AssertArchiveCompletenessOptions = {
  archive: ArchiveRows;
  database: DatabaseRows;
  sourceTables: readonly string[];
  fixture: DataExportCompletenessFixture;
};

// An ID census alone cannot detect a dropped reference or a child filed
// under the wrong invoice. Compare the stored values independently of the
// exporter. Only the organization scope is omitted from these three tables.
const assertInvoiceChildren = (
  invoices: JsonRow[],
  children: InvoiceChildren,
) => {
  for (const [kind, rows] of Object.entries(children)) {
    const byId = new Map(rows.map((row) => [row["id"], row]));
    for (const invoice of invoices) {
      for (const child of nestedRows([invoice], kind)) {
        const stored = required(byId.get(child["id"]), kind);
        expect(stored["invoiceId"]).toBe(invoice["id"]);
        const expected = Object.fromEntries(
          Object.entries(stored)
            .filter(([key]) => key !== "organizationId")
            .map(([key, value]) => [
              key,
              value instanceof Date ? value.toISOString() : value,
            ]),
        );
        expect(child, kind).toStrictEqual(expected);
      }
    }
  }
};

const assertArchiveCompleteness = ({
  archive,
  database,
  sourceTables,
  fixture,
}: AssertArchiveCompletenessOptions): void => {
  assertInvoiceChildren(archive.invoices, database.children);
  expect(archive.part.matters.map((matter) => matter.id).toSorted()).toEqual(
    database.eligibleMatterIds.toSorted(),
  );
  expect(archive.part.matters.map((matter) => matter.id)).not.toContain(
    fixture.personalMatterId,
  );
  expect(Object.keys(database.expectedIds).toSorted()).toEqual([
    ...sourceTables,
  ]);
  expect(Object.keys(archive.actualIds).toSorted()).toEqual([...sourceTables]);
  for (const tableName of sourceTables) {
    const expected = database.expectedIds[tableName];
    const actual = archive.actualIds[tableName];
    expect(expected, `${tableName} has database rows`).toBeDefined();
    expect(actual, `${tableName} has archive rows`).toBeDefined();
    if (expected === undefined || actual === undefined) {
      throw new Error(`Missing completeness coverage for ${tableName}`);
    }
    expect(expected.length, `${tableName} fixture rows`).toBeGreaterThan(0);
    expect(sortIds(actual), `${tableName} archived IDs`).toEqual(
      sortIds(expected),
    );
  }
  expect(archive.templateVersionIds.toSorted()).toEqual(
    database.templateVersionIds.toSorted(),
  );
  expect(archive.documentFileIds.toSorted()).toEqual(
    database.documentFileIds.toSorted(),
  );
  expect(archive.documentVersionCount).toBe(database.documentVersionCount);
  expect(archive.sellerProfiles).toContainEqual(
    expect.objectContaining({ legalName: "Export Seller" }),
  );
  expect(archive.clauseCategories).toContainEqual(
    expect.objectContaining({ name: "Export clause category" }),
  );
  expect(archive.templateCategories).toContainEqual(
    expect.objectContaining({ name: "Export template category" }),
  );
  expect(archive.part.organizationRecords).not.toBeNull();
};

let testDb: TestDatabase;
let fixture: DataExportCompletenessFixture | undefined;

beforeAll(async () => {
  testDb = await getTestDb();
  fixture = await seedDataExportCompleteness(testDb);
});

afterAll(async () => {
  if (fixture !== undefined) {
    await fixture.cleanup();
  }
  await releaseTestDb();
});

describe("database-backed export archive completeness", () => {
  test("every source table row is present once in the organization or matter archive", async () => {
    const mapTableNames = columnMapTableNames();
    const activeFixture = required(fixture, "database fixture");
    const sourceTables = sourceReadTableNames();
    const expectedSourceTables = [
      ...new Set([...mapTableNames, "entityVersions", "fields"]),
    ].toSorted();
    expect(sourceTables).toEqual(expectedSourceTables);
    const schemaTables = new Set(
      Object.entries(schema)
        .filter(([, value]) => is(value, PgTable))
        .map(([name]) => name),
    );
    expect(sourceTables.every((name) => schemaTables.has(name))).toBe(true);
    expect(Object.keys(TABLE_CLASSIFICATIONS).toSorted()).toEqual(
      [...schemaTables].toSorted(),
    );
    expect(
      Object.entries(TABLE_CLASSIFICATIONS)
        .filter(([, disposition]) => disposition === "included")
        .map(([name]) => name)
        .toSorted(),
    ).toEqual(sourceTables);

    const { plan, part, zip } = await buildArchive(activeFixture);
    const firstPlannedPart = required(plan.parts.at(0), "first planned part");
    expect(part.matters.map((matter) => matter.id).toSorted()).toEqual(
      firstPlannedPart.matterIds.toSorted(),
    );
    const [archiveRows, databaseRows] = await Promise.all([
      readArchiveRows(zip, part, activeFixture.userId),
      readDatabaseRows(testDb, activeFixture),
    ]);
    assertArchiveCompleteness({
      archive: archiveRows,
      database: databaseRows,
      sourceTables,
      fixture: activeFixture,
    });
    await assertNullableForeignKeyCoverage({
      db: testDb,
      fixture: activeFixture,
      sourceTables,
      matterIds: databaseRows.eligibleMatterIds,
    });
  });
  test("seller and category references retain every stored row across page boundaries", async () => {
    const activeFixture = required(fixture, "database fixture");
    const referenceRows = Array.from({ length: 501 }, (_, index) => ({
      organizationId: activeFixture.organizationId,
      name: `Export reference ${index}`,
    }));
    await testDb.insert(schema.sellerProfiles).values(
      referenceRows.map(({ organizationId, name }) => ({
        id: createSafeId<"sellerProfile">(),
        organizationId,
        legalName: name,
        defaultCurrency: "EUR",
      })),
    );
    await testDb.insert(schema.clauseCategories).values(
      referenceRows.map((row) => ({
        ...row,
        id: createSafeId<"clauseCategory">(),
      })),
    );
    await testDb.insert(schema.templateCategories).values(
      referenceRows.map((row) => ({
        ...row,
        id: createSafeId<"templateCategory">(),
      })),
    );
    const { zip, part } = await buildArchive(activeFixture);
    const organization = required(
      part.organizationRecords,
      "organization records",
    );
    const [
      sellerRows,
      clauseRows,
      templateRows,
      expectedSellers,
      expectedClauses,
      expectedTemplates,
    ] = await Promise.all([
      readRecordTable(zip, organization.sellerProfiles),
      readRecordTable(zip, organization.clauseCategories),
      readRecordTable(zip, organization.templateCategories),
      testDb
        .select({
          id: schema.sellerProfiles.id,
          legalName: schema.sellerProfiles.legalName,
          defaultCurrency: schema.sellerProfiles.defaultCurrency,
        })
        .from(schema.sellerProfiles)
        .where(
          eq(
            schema.sellerProfiles.organizationId,
            activeFixture.organizationId,
          ),
        )
        .orderBy(asc(schema.sellerProfiles.id)),
      testDb
        .select({
          id: schema.clauseCategories.id,
          name: schema.clauseCategories.name,
          parentId: schema.clauseCategories.parentId,
        })
        .from(schema.clauseCategories)
        .where(
          eq(
            schema.clauseCategories.organizationId,
            activeFixture.organizationId,
          ),
        )
        .orderBy(asc(schema.clauseCategories.id)),
      testDb
        .select({
          id: schema.templateCategories.id,
          name: schema.templateCategories.name,
          parentId: schema.templateCategories.parentId,
        })
        .from(schema.templateCategories)
        .where(
          eq(
            schema.templateCategories.organizationId,
            activeFixture.organizationId,
          ),
        )
        .orderBy(asc(schema.templateCategories.id)),
    ]);
    const sellers = v.parse(
      v.array(
        v.object({
          id: v.string(),
          legalName: v.string(),
          defaultCurrency: v.string(),
        }),
      ),
      sellerRows,
    );
    const categorySchema = v.array(
      v.object({
        id: v.string(),
        name: v.string(),
        parentId: v.nullable(v.string()),
      }),
    );
    const clauses = v.parse(categorySchema, clauseRows);
    const templates = v.parse(categorySchema, templateRows);
    expect(expectedSellers.length).toBeGreaterThan(0);
    expect(expectedClauses.length).toBeGreaterThan(0);
    expect(expectedTemplates.length).toBeGreaterThan(0);
    expect(sellers.toSorted((a, b) => compareCodeUnit(a.id, b.id))).toEqual(
      expectedSellers,
    );
    expect(clauses.toSorted((a, b) => compareCodeUnit(a.id, b.id))).toEqual(
      expectedClauses,
    );
    expect(templates.toSorted((a, b) => compareCodeUnit(a.id, b.id))).toEqual(
      expectedTemplates,
    );
  });
});
