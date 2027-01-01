import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ResourceType } from "@stll/api-contract";

import type { SafeIdType } from "@/api/lib/branded-types";

type NonResourceReason =
  | "association"
  | "collaboration"
  | "credential"
  | "event"
  | "job"
  | "policy"
  | "projection"
  | "session"
  | "singleton"
  | "subresource"
  | "workflow";

type IdentityDisposition =
  | { type: "resource"; resourceType: ResourceType }
  | { type: "alias"; resourceType: ResourceType }
  | { type: "non_resource"; reason: NonResourceReason };

/**
 * Total census of Stella's branded IDs. A branded database identifier is not
 * automatically a product resource; additions must make that decision here.
 */
export const RESOURCE_IDENTITY_DISPOSITION = {
  accountDeletionRequest: { type: "non_resource", reason: "workflow" },
  agentSkill: { type: "resource", resourceType: RESOURCE_TYPE.AGENT_SKILL },
  agentSkillComment: {
    type: "resource",
    resourceType: RESOURCE_TYPE.AGENT_SKILL_COMMENT,
  },
  agentSkillProposal: {
    type: "resource",
    resourceType: RESOURCE_TYPE.AGENT_SKILL_PROPOSAL,
  },
  agentSkillResource: {
    type: "resource",
    resourceType: RESOURCE_TYPE.AGENT_SKILL_RESOURCE,
  },
  agentSkillRevision: {
    type: "resource",
    resourceType: RESOURCE_TYPE.AGENT_SKILL_REVISION,
  },
  aiMemory: { type: "resource", resourceType: RESOURCE_TYPE.AI_MEMORY },
  anonymizationAllowlistEntry: {
    type: "non_resource",
    reason: "subresource",
  },
  anonymizationBlacklistEntry: {
    type: "non_resource",
    reason: "subresource",
  },
  auditLog: { type: "non_resource", reason: "event" },
  billingCode: {
    type: "resource",
    resourceType: RESOURCE_TYPE.BILLING_CODE,
  },
  caseLawCitation: { type: "non_resource", reason: "association" },
  caseLawCitationReview: { type: "non_resource", reason: "association" },
  caseLawCitationDoctrineReview: {
    type: "non_resource",
    reason: "association",
  },
  caseLawCitationResolutionCensusRun: {
    type: "non_resource",
    reason: "projection",
  },
  caseLawCoverageSlice: { type: "non_resource", reason: "projection" },
  caseLawCourtWeight: { type: "non_resource", reason: "policy" },
  caseLawDecision: {
    type: "resource",
    resourceType: RESOURCE_TYPE.CASE_LAW_DECISION,
  },
  caseLawCorpusUploadIntent: { type: "non_resource", reason: "workflow" },
  caseLawIndexJob: { type: "non_resource", reason: "job" },
  caseLawIngestionEvent: { type: "non_resource", reason: "event" },
  caseLawIngestionFailure: { type: "non_resource", reason: "event" },
  // A roster row of a court, addressed only as the subject of a portrait.
  caseLawJudge: { type: "non_resource", reason: "subresource" },
  caseLawMatterLink: { type: "non_resource", reason: "association" },
  legislationMatterLink: { type: "non_resource", reason: "association" },
  caseLawPolarityRule: { type: "non_resource", reason: "policy" },
  caseLawProvisionCitation: { type: "non_resource", reason: "association" },
  caseLawReconciliationItem: { type: "non_resource", reason: "workflow" },
  caseLawReconciliationWalk: { type: "non_resource", reason: "workflow" },
  caseLawRemovalReconciliationItem: {
    type: "non_resource",
    reason: "workflow",
  },
  caseLawRereadRun: { type: "non_resource", reason: "workflow" },
  // Which owner holds a withdrawn decision's text back; never addressed by a client.
  caseLawWithdrawalHold: { type: "non_resource", reason: "workflow" },
  // Which run owns a pending answer cell; a lease, never addressed by a client.
  caseLawResearchAnswerClaim: { type: "non_resource", reason: "workflow" },
  // A question the organization asks of every decision it looks at;
  // addressable by chat and MCP only once it becomes a resource type in a
  // later change.
  caseLawResearchColumn: { type: "non_resource", reason: "workflow" },
  caseLawSource: {
    type: "resource",
    resourceType: RESOURCE_TYPE.CASE_LAW_SOURCE,
  },
  caseLawSourceIngestionLease: { type: "non_resource", reason: "job" },
  caseLawWholeSourceRolloverCharge: {
    type: "non_resource",
    reason: "workflow",
  },
  chatMessage: {
    type: "resource",
    resourceType: RESOURCE_TYPE.CHAT_MESSAGE,
  },
  chatMessageRevision: { type: "non_resource", reason: "subresource" },
  chatMessageRewrite: { type: "non_resource", reason: "subresource" },
  chatTurn: { type: "non_resource", reason: "workflow" },
  chatWaitingCallInput: { type: "non_resource", reason: "workflow" },
  chatSubagentRun: { type: "non_resource", reason: "workflow" },
  chatSubagentRunLease: { type: "non_resource", reason: "workflow" },
  chatThreadCompaction: { type: "non_resource", reason: "projection" },
  chatThread: {
    type: "resource",
    resourceType: RESOURCE_TYPE.CHAT_THREAD,
  },
  // A share of a thread: who besides its owner may read it, and how.
  chatThreadShare: { type: "non_resource", reason: "policy" },
  aiExecutionRecord: { type: "non_resource", reason: "event" },
  // A stored approval grant: the caller's own standing tool-approval policy.
  chatToolGrant: { type: "non_resource", reason: "policy" },
  // What an agent on the caller's computers does without asking: their own
  // standing policy.
  chatAgentPermission: { type: "non_resource", reason: "policy" },
  // A stored browser site approval: the caller's own standing policy.
  chatBrowserSiteGrant: { type: "non_resource", reason: "policy" },
  // The agent's own notes about a website's mechanics, never matter content.
  chatBrowserSiteNote: { type: "non_resource", reason: "workflow" },
  fileChatThread: { type: "non_resource", reason: "association" },
  templateChatThread: { type: "non_resource", reason: "association" },
  templateDeletionCleanupRequest: { type: "non_resource", reason: "job" },
  agentSkillOriginalCleanupRequest: { type: "non_resource", reason: "job" },
  templateLookupFormat: {
    type: "resource",
    resourceType: RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT,
  },
  clause: { type: "resource", resourceType: RESOURCE_TYPE.CLAUSE },
  clauseCategory: {
    type: "resource",
    resourceType: RESOURCE_TYPE.CLAUSE_CATEGORY,
  },
  clauseVariant: {
    type: "resource",
    resourceType: RESOURCE_TYPE.CLAUSE_VARIANT,
  },
  clauseVersion: {
    type: "resource",
    resourceType: RESOURCE_TYPE.CLAUSE_VERSION,
  },
  // A firm's compliance record of one check, and its link to a matter.
  conflictCheck: { type: "non_resource", reason: "workflow" },
  conflictCheckMatter: { type: "non_resource", reason: "association" },
  contact: { type: "resource", resourceType: RESOURCE_TYPE.CONTACT },
  correspondence: {
    type: "resource",
    resourceType: RESOURCE_TYPE.CORRESPONDENCE,
  },
  correspondenceFiler: { type: "non_resource", reason: "association" },
  correspondenceAttachment: { type: "non_resource", reason: "association" },
  matterInboundAddress: { type: "non_resource", reason: "credential" },
  // A deadline lives on its matter; it has no portable ResourceRef kind.
  matterDeadline: { type: "non_resource", reason: "subresource" },
  correspondenceAllowedSender: { type: "non_resource", reason: "policy" },
  correspondenceAllowedSenderMatter: {
    type: "non_resource",
    reason: "association",
  },
  correspondenceDropLog: { type: "non_resource", reason: "event" },
  contactExtractionUpload: { type: "non_resource", reason: "workflow" },
  libraryImportUpload: { type: "non_resource", reason: "workflow" },
  sellerLogoUpload: { type: "non_resource", reason: "workflow" },
  contactImportRequest: { type: "non_resource", reason: "workflow" },
  contactRelationship: { type: "non_resource", reason: "association" },
  corpusIndexProjectionIntent: { type: "non_resource", reason: "workflow" },
  // The receipt of one serving flip of a public corpus family.
  corpusIndexGenerationFlip: { type: "non_resource", reason: "event" },
  hostedCheckoutClaim: { type: "non_resource", reason: "workflow" },
  usageAllocation: { type: "non_resource", reason: "policy" },
  usageLaneCounter: { type: "non_resource", reason: "event" },
  usageSeatAssignment: { type: "non_resource", reason: "policy" },
  usagePolicy: { type: "non_resource", reason: "policy" },
  usageEntitlement: { type: "non_resource", reason: "policy" },
  usageEvent: { type: "non_resource", reason: "event" },
  desktopEditHandoff: { type: "non_resource", reason: "workflow" },
  desktopEditSession: { type: "non_resource", reason: "session" },
  // One word of the organization's dictation list, a setting.
  dictationVocabularyTerm: { type: "non_resource", reason: "policy" },
  docxSuggestion: { type: "non_resource", reason: "subresource" },
  document: { type: "alias", resourceType: RESOURCE_TYPE.ENTITY },
  documentCounter: { type: "non_resource", reason: "projection" },
  documentReferenceCounter: { type: "non_resource", reason: "projection" },
  entityDeletionCleanupRequest: { type: "non_resource", reason: "job" },
  accountDeletionEffectChunk: { type: "non_resource", reason: "job" },
  entityDeletionEffectChunk: { type: "non_resource", reason: "job" },
  effectLease: { type: "non_resource", reason: "job" },
  documentProcessingRun: { type: "non_resource", reason: "job" },
  // A review run is background execution provenance, like `extractionRun` and
  // `documentProcessingRun`; a finding is only ever addressed through the run
  // that produced it, so it is that run's subresource rather than a noun.
  bilingualTranslationRow: { type: "non_resource", reason: "subresource" },
  bilingualTranslationRun: { type: "non_resource", reason: "job" },
  documentTranslationRun: { type: "non_resource", reason: "job" },
  recordingTranscriptionRun: { type: "non_resource", reason: "job" },
  documentTranslationUnit: { type: "non_resource", reason: "subresource" },
  documentReviewFinding: { type: "non_resource", reason: "subresource" },
  documentReviewFindingDecision: {
    type: "non_resource",
    reason: "subresource",
  },
  // Detected parties are recomputed from the entity version and its prompt
  // version, like `entityVersionAiSummary`: nothing addresses one directly.
  documentReviewParty: { type: "non_resource", reason: "projection" },
  // The words of a reference block, keyed by the version and block they were
  // read from; the document itself is the resource.
  documentReviewReferencePassage: {
    type: "non_resource",
    reason: "projection",
  },
  documentReviewRun: { type: "non_resource", reason: "job" },
  // Rebuilt from the file of one entity version; the document is the resource.
  documentUnderstandingRecord: { type: "non_resource", reason: "projection" },
  documentType: {
    type: "resource",
    resourceType: RESOURCE_TYPE.DOCUMENT_TYPE,
  },
  entity: { type: "resource", resourceType: RESOURCE_TYPE.ENTITY },
  entityVersionAiSummary: { type: "non_resource", reason: "projection" },
  entityVersion: {
    type: "resource",
    resourceType: RESOURCE_TYPE.ENTITY_VERSION,
  },
  expense: { type: "resource", resourceType: RESOURCE_TYPE.EXPENSE },
  extractionRun: { type: "non_resource", reason: "job" },
  field: { type: "resource", resourceType: RESOURCE_TYPE.FIELD },
  flowDefinition: {
    type: "resource",
    resourceType: RESOURCE_TYPE.FLOW_DEFINITION,
  },
  flowRun: { type: "resource", resourceType: RESOURCE_TYPE.FLOW_RUN },
  flowRunStep: { type: "non_resource", reason: "subresource" },
  folioCollabRoom: { type: "non_resource", reason: "collaboration" },
  folioCollabRoomToken: { type: "non_resource", reason: "credential" },
  folder: { type: "alias", resourceType: RESOURCE_TYPE.ENTITY },
  infoSoudTrackedCase: { type: "non_resource", reason: "workflow" },
  invoice: { type: "resource", resourceType: RESOURCE_TYPE.INVOICE },
  invoiceLine: { type: "non_resource", reason: "subresource" },
  invoiceSend: { type: "non_resource", reason: "subresource" },
  invoicePayment: { type: "non_resource", reason: "subresource" },
  invoiceAdvanceDeduction: { type: "non_resource", reason: "subresource" },
  justification: { type: "non_resource", reason: "subresource" },
  legislationDocument: {
    type: "resource",
    resourceType: RESOURCE_TYPE.LEGISLATION_DOCUMENT,
  },
  legislationIndexJob: { type: "non_resource", reason: "job" },
  legislationSource: {
    type: "resource",
    resourceType: RESOURCE_TYPE.LEGISLATION_SOURCE,
  },
  legislationWorkName: { type: "non_resource", reason: "projection" },
  legalList: { type: "resource", resourceType: RESOURCE_TYPE.LEGAL_LIST },
  legalListColumn: { type: "non_resource", reason: "subresource" },
  legalListGenerationCandidate: { type: "non_resource", reason: "workflow" },
  legalListGenerationCandidateSource: {
    type: "non_resource",
    reason: "association",
  },
  legalListGenerationRun: { type: "non_resource", reason: "job" },
  legalListVerificationRun: {
    type: "resource",
    resourceType: RESOURCE_TYPE.LEGAL_LIST_VERIFICATION,
  },
  legalListClaim: { type: "non_resource", reason: "subresource" },
  legalListClaimReviewEvent: { type: "non_resource", reason: "subresource" },
  legalGraphEdge: { type: "non_resource", reason: "subresource" },
  legalListGenerationSource: {
    type: "non_resource",
    reason: "association",
  },
  comment: { type: "non_resource", reason: "subresource" },
  commentMention: { type: "non_resource", reason: "association" },
  documentCommentMention: { type: "non_resource", reason: "association" },
  inboxItemMark: { type: "non_resource", reason: "association" },
  legalListItemComment: { type: "non_resource", reason: "subresource" },
  legalListItemReview: { type: "non_resource", reason: "subresource" },
  legalListItemSource: { type: "non_resource", reason: "subresource" },
  legalListItemSourceDecision: {
    type: "non_resource",
    reason: "subresource",
  },
  legalListSection: { type: "non_resource", reason: "subresource" },
  legalReaderAnnotation: {
    type: "resource",
    resourceType: RESOURCE_TYPE.LEGAL_READER_ANNOTATION,
  },
  // Passage-bound conversations and their messages have no portable ResourceRef.
  legalReaderAnswer: { type: "non_resource", reason: "subresource" },
  legalReaderAnswerMessage: { type: "non_resource", reason: "subresource" },
  matter: { type: "alias", resourceType: RESOURCE_TYPE.WORKSPACE },
  matterCounter: { type: "non_resource", reason: "projection" },
  mcpConnector: {
    type: "resource",
    resourceType: RESOURCE_TYPE.MCP_CONNECTOR,
  },
  mcpOAuthClient: { type: "non_resource", reason: "credential" },
  mcpUserConnection: { type: "non_resource", reason: "credential" },
  notification: { type: "non_resource", reason: "event" },
  notificationMute: { type: "non_resource", reason: "association" },
  organization: {
    type: "resource",
    resourceType: RESOURCE_TYPE.ORGANIZATION,
  },
  organizationGroup: { type: "non_resource", reason: "subresource" },
  organizationSettings: { type: "non_resource", reason: "singleton" },
  outboundAction: { type: "non_resource", reason: "workflow" },
  fileComparisonUpload: { type: "non_resource", reason: "workflow" },
  pdfSigningSession: { type: "non_resource", reason: "session" },
  pendingUpload: { type: "non_resource", reason: "workflow" },
  playbook: { type: "alias", resourceType: RESOURCE_TYPE.PLAYBOOK },
  playbookDefinition: {
    type: "resource",
    resourceType: RESOURCE_TYPE.PLAYBOOK,
  },
  playbookDefinitionVersion: {
    type: "resource",
    resourceType: RESOURCE_TYPE.PLAYBOOK_VERSION,
  },
  property: { type: "resource", resourceType: RESOURCE_TYPE.PROPERTY },
  propertyDependency: { type: "non_resource", reason: "association" },
  rateEntry: { type: "resource", resourceType: RESOURCE_TYPE.RATE_ENTRY },
  rateTable: { type: "resource", resourceType: RESOURCE_TYPE.RATE_TABLE },
  reportExport: {
    type: "resource",
    resourceType: RESOURCE_TYPE.REPORT_EXPORT,
  },
  requestIdempotencyReceipt: { type: "non_resource", reason: "workflow" },
  savedSearch: { type: "resource", resourceType: RESOURCE_TYPE.SAVED_SEARCH },
  savedTimeNarrative: {
    type: "resource",
    resourceType: RESOURCE_TYPE.SAVED_TIME_NARRATIVE,
  },
  // One use of a search or an opened decision or statute, private to its user.
  searchHistoryEntry: { type: "non_resource", reason: "event" },
  sellerProfile: {
    type: "resource",
    resourceType: RESOURCE_TYPE.SELLER_PROFILE,
  },
  settlementAccount: {
    type: "resource",
    resourceType: RESOURCE_TYPE.SETTLEMENT_ACCOUNT,
  },
  vatRate: { type: "resource", resourceType: RESOURCE_TYPE.VAT_RATE },
  numberSeries: {
    type: "resource",
    resourceType: RESOURCE_TYPE.NUMBER_SERIES,
  },
  schedulerJobRun: { type: "non_resource", reason: "job" },
  dataExport: { type: "non_resource", reason: "job" },
  systemScriptRun: { type: "non_resource", reason: "job" },
  sanctionsScreeningEvent: { type: "non_resource", reason: "event" },
  sanctionsEdition: { type: "non_resource", reason: "projection" },
  // Guidance corpus rows have no product resource surface yet.
  softLawSource: { type: "non_resource", reason: "workflow" },
  softLawDocument: { type: "non_resource", reason: "projection" },
  softLawDocumentVersion: { type: "non_resource", reason: "subresource" },
  softLawDocumentLocator: { type: "non_resource", reason: "association" },
  softLawIngestionLease: { type: "non_resource", reason: "job" },
  softLawIngestionAttempt: { type: "non_resource", reason: "job" },
  sharepointConnection: { type: "non_resource", reason: "credential" },
  sharepointFileLink: { type: "non_resource", reason: "association" },
  sharepointOAuthState: { type: "non_resource", reason: "credential" },
  sharepointPushAttempt: { type: "non_resource", reason: "job" },
  sharepointSyncConflict: { type: "non_resource", reason: "workflow" },
  sharepointWriteRun: { type: "non_resource", reason: "job" },
  styleSet: { type: "resource", resourceType: RESOURCE_TYPE.STYLE_SET },
  taskAssignee: { type: "non_resource", reason: "association" },
  task: { type: "alias", resourceType: RESOURCE_TYPE.ENTITY },
  template: { type: "resource", resourceType: RESOURCE_TYPE.TEMPLATE },
  templateCategory: {
    type: "resource",
    resourceType: RESOURCE_TYPE.TEMPLATE_CATEGORY,
  },
  templateClause: {
    type: "resource",
    resourceType: RESOURCE_TYPE.TEMPLATE_CLAUSE,
  },
  templateRecipe: {
    type: "resource",
    resourceType: RESOURCE_TYPE.TEMPLATE_RECIPE,
  },
  templateFill: { type: "non_resource", reason: "workflow" },
  templatePersistenceRequest: { type: "non_resource", reason: "workflow" },
  templateVersion: {
    type: "resource",
    resourceType: RESOURCE_TYPE.TEMPLATE_VERSION,
  },
  timeEntry: { type: "resource", resourceType: RESOURCE_TYPE.TIME_ENTRY },
  timeEntrySuggestion: { type: "non_resource", reason: "workflow" },
  timeTimer: { type: "resource", resourceType: RESOURCE_TYPE.TIME_TIMER },
  unsavedDocumentCopy: { type: "non_resource", reason: "workflow" },
  user: { type: "resource", resourceType: RESOURCE_TYPE.USER },
  userFile: { type: "resource", resourceType: RESOURCE_TYPE.USER_FILE },
  workspace: { type: "resource", resourceType: RESOURCE_TYPE.WORKSPACE },
  workspaceContact: { type: "non_resource", reason: "association" },
  workspaceMember: { type: "non_resource", reason: "association" },
  workspaceView: {
    type: "resource",
    resourceType: RESOURCE_TYPE.WORKSPACE_VIEW,
  },
  workspaceViewTemplate: {
    type: "resource",
    resourceType: RESOURCE_TYPE.WORKSPACE_VIEW_TEMPLATE,
  },
  workObligationEvent: { type: "non_resource", reason: "event" },
  entityLink: { type: "non_resource", reason: "association" },
  folioCollabContribution: { type: "non_resource", reason: "association" },
  folioCollabPublication: { type: "non_resource", reason: "workflow" },
  signal: { type: "resource", resourceType: RESOURCE_TYPE.SIGNAL },
  legalHold: { type: "non_resource", reason: "policy" },
  signalEvent: { type: "non_resource", reason: "event" },
  skillBlindTest: { type: "non_resource", reason: "job" },
  skillBuild: { type: "non_resource", reason: "workflow" },
  scoutRun: { type: "non_resource", reason: "workflow" },
  // A filed report is maintainer-facing, not a tenant resource: it has no read
  // surface and is addressed by its receipt, never by this id.
  feedbackReport: { type: "non_resource", reason: "workflow" },
  libraryWork: { type: "non_resource", reason: "workflow" },
  libraryCollection: { type: "non_resource", reason: "workflow" },
  libraryEdition: { type: "non_resource", reason: "workflow" },
  libraryRevision: { type: "non_resource", reason: "workflow" },
  libraryIngestionJob: { type: "non_resource", reason: "workflow" },
  librarySection: { type: "non_resource", reason: "workflow" },
  libraryEditorialCoverage: { type: "non_resource", reason: "association" },
  libraryCitationOccurrence: { type: "non_resource", reason: "association" },
  librarySourceFile: { type: "non_resource", reason: "workflow" },
  libraryRevisionPart: { type: "non_resource", reason: "association" },
} as const satisfies Record<SafeIdType, IdentityDisposition>;
