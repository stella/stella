/* oxlint-disable oxc/no-barrel-file -- Keep the existing "@/api/db/schema" public import path while table definitions live in domain modules. */
export * from "./registration-budget-schema";
export * from "./schema/synthetic-session";
export * from "./schema/account-exports";
export * from "./schema/organization-creation-requests";
export * from "./schema/contacts";
export * from "./schema/legal-holds";
export * from "./schema/backfill-state";
export * from "./schema/case-law-replay";
export * from "./schema/case-law-bulk-load";
export * from "./schema/case-law-dropped-copies";
export * from "./schema/case-law-reread";
export * from "./schema/case-law-visibility-revision";
export * from "./schema/eu-completion";
export * from "./schema/system-audit";
export * from "./schema/service-oauth-clients";
export * from "./schema/oauth-grant-revocations";
export * from "./schema/properties";
export * from "./schema/entities";
export * from "./schema/comments";
export * from "./schema/templates";
export * from "./schema/billing";
export * from "./schema/billing-drafts";
export * from "./schema/billing-arrangements";
export * from "./schema/chat-run-on";
export * from "./schema/citation-styles";
export * from "./schema/workspace-admin";
export * from "./schema/clauses";
export * from "./schema/library";
export * from "./schema/corpus-address-holds";
export * from "./schema/corpus-index-jobs";
export * from "./schema/case-law";
export * from "./schema/case-law-provision-extraction";
export * from "./schema/legal-reader";
export * from "./schema/reader-answers";
export * from "./schema/legislation";
export * from "./schema/reference-rates";
export * from "./schema/sanctions";
export * from "./schema/sanctions-monitoring";
export * from "./schema/corpus-index-generations";
export * from "./schema/corpus-index-projections";
export * from "./schema/corpus-index-seedings";
export * from "./schema/lists";
export * from "./schema/chat";
export * from "./schema/chat-connector-calls";
export * from "./schema/chat-secrets";
export * from "./schema/chat-subagent-runs";
export * from "./schema/docx-suggestions";
export * from "./schema/unsaved-document-copies";
export * from "./schema/extraction-runs";
export * from "./schema/file-comparisons";
export * from "./schema/document-citations";
export * from "./schema/document-naming";
export * from "./schema/document-processing";
export * from "./schema/bilingual";
export * from "./schema/document-translations";
export * from "./schema/recording-transcriptions";
export * from "./schema/document-reviews";
export * from "./schema/lists-verification";
export * from "./schema/model-run-caps";
export * from "./schema/lists-graph";
export * from "./schema/office-evidence";
export * from "./schema/near-duplicates";
export * from "./schema/pdf-hidden-text-checks";
export * from "./schema/document-understanding";
export * from "./schema/ai-execution-records";
export * from "./schema/pdf-signing";
export * from "./schema/flows";
export * from "./schema/mcp";
export * from "./schema/chat-limit-reminders";
export * from "./schema/chat-tool-grants";
export * from "./schema/chat-thread-shares";
export * from "./schema/chat-agent-permissions";
export * from "./schema/chat-browser-site-grants";
export * from "./schema/chat-browser-site-notes";
export * from "./schema/conflict-checks";
export * from "./schema/sharepoint";
export * from "./schema/outbound-actions";
export * from "./schema/files-views";
export * from "./schema/entity-views";
export * from "./schema/reports";
export * from "./schema/data-exports";
export * from "./schema/skills";
export * from "./schema/skill-drafts";
export * from "./schema/skill-grants";
export * from "./schema/skill-blind-tests";
export * from "./schema/skill-builds";
export * from "./schema/style-sets";
export * from "./schema/library-usage";
export * from "./schema/saved-searches";
export * from "./schema/search-history";
export * from "./schema/clipboard-pin-envelopes";
export * from "./schema/dictation-learned-fixes";
export * from "./schema/usage";
export * from "./schema/professional-use";
export * from "./schema/action-costs";
export * from "./schema/workflow";
export * from "./schema/matter-deadlines";
export * from "./schema/signals";
export * from "./schema/inbox";
export * from "./schema/notifications";
export * from "./schema/notification-mutes";
export * from "./schema/push-devices";
export * from "./schema/security-email-log";
export * from "./schema/session-sign-ins";
export * from "./schema/timer-activity-devices";
export * from "./schema/correspondence";
export * from "./schema/feedback";
export * from "./schema/feature-enrolments";
export * from "./schema/request-idempotency";
export * from "./schema/relations";
export {
  ACCOUNT_DELETION_REQUEST_STATUSES,
  DESTRUCTIVE_EFFECT_CHUNK_STATUSES,
  ENTITY_DELETION_CLEANUP_STATUSES,
  BILLING_STATUS,
  CHAT_COMPACTION_MEMORY_ELIGIBILITIES,
  CHAT_COMPACTION_MEMORY_ELIGIBILITY,
  CHAT_COMPACTION_MEMORY_EXTRACTABLE,
  CHAT_TITLE_SOURCE,
  CHAT_TITLE_SOURCES,
  ENTITY_KINDS,
  LIST_ITEM_TYPES,
  EXPENSE_CATEGORIES,
  PROPERTY_ROLES,
  PROPERTY_STATUSES,
  SEARCH_PROJECTION_KINDS,
  STORED_FILE_SCAN_STATES,
  TASK_ASSIGNEE_ROLES,
  TIME_ENTRY_SOURCE,
  TIME_ENTRY_SOURCES,
  TIME_ENTRY_STATUSES,
  TIME_ENTRY_SUGGESTION_STATUS,
} from "./schema/common";
export type {
  AccountDeletionRequestStatus,
  AccountDeletionStorageCleanup,
  DestructiveEffectChunkStatus,
  AgendaAttendee,
  AgendaAvailability,
  AgendaExternalData,
  AgendaItemKind,
  AgendaItemSource,
  AgendaParticipant,
  AgendaRecurrence,
  AgendaSensitivity,
  AnyPgColumn,
  BankAccount,
  BillingAddress,
  BoundingBoxes,
  CellMetadata,
  ChatCompactionMemoryEligibility,
  ChatCompactionSummary,
  ChatMessageRole,
  ChatTitleSource,
  ClauseBody,
  ClauseMetadata,
  ConditionNode,
  ContactAddress,
  ContactEmail,
  ContactPersistedMetadata,
  ContactPhone,
  CorpusSourceDescriptor,
  CentsAmount,
  DecisionSection,
  DocxFolioJustificationBlock,
  DocumentAst,
  EmptyAst,
  EntityKind,
  EntityDeletionCleanupStatus,
  ExpenseCategory,
  FieldContent,
  JustificationBlock,
  JustificationContent,
  LinkMetadata,
  ListItemType,
  PdfBatesJustificationBlock,
  PersistedChatMessageContent,
  PersistedDecisionAnalysis,
  PlaybookDefinitionStatus,
  PlaybookPositions,
  PlaybookScope,
  PracticeJurisdiction,
  PropertyContent,
  PropertyRole,
  PropertyStatus,
  PropertyTool,
  SafeId,
  SafeIdType,
  SchedulerDailySchedule,
  SchedulerIntervalSchedule,
  SchedulerPayload,
  SchedulerSchedule,
  SearchProjectionKind,
  StoredFileScanState,
  TemplateManifest,
  TemplateRecipeDefinition,
  TimeEntrySource,
  TimeEntryStatus,
  VerdictMatchedRef,
  VerdictRationaleJustificationBlock,
  ViewLayout,
  ViewTemplateProperty,
} from "./schema/common";

export * from "./schema/soft-law";

export * from "./schema/desktop-presence";
export * from "./schema/desktop-device-proof-replay";

export * from "./schema/kept-transcript-deletions";
export * from "./schema/email-delivery-failures";
export * from "./schema/desktop-runner";

export * from "./schema/mcp-web-handoff";

export * from "./schema/case-law-withdrawal-status";
export * from "./schema/dictation-vocabulary";
export * from "./schema/organization-groups";
export * from "./schema/waiting-extraction-starts";
export * from "./schema/chat-file-documents";
