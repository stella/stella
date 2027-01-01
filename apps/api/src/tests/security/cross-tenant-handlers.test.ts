import { panic, Result } from "better-result";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import * as v from "valibot";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import {
  CHAT_SKILL_DOCUMENT,
  CHAT_THREAD_NOT_FOUND_ERROR_CODE,
} from "@stll/api-contract";
import { CHAT_THREAD_SHARE_REFUSAL_CODE } from "@stll/api-contract/chat-thread-shares";
import { desktopBillingDraftSettingsResponseSchema } from "@stll/api-contract/desktop-billing-drafts";
import {
  DOCX_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import {
  NOTIFICATION_KIND,
  NOTIFICATION_MUTE_STATE,
} from "@stll/api-contract/notifications";
import {
  OUTBOUND_ACTION_TTL_MS,
  type OutboundActionPreview,
} from "@stll/api-contract/outbound-action";
import { PIN_SALT_BYTES } from "@stll/api-contract/pin-sync";
import {
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
} from "@stll/api-contract/signals";
import {
  LINK_DELIVERY,
  storageLinkSchema,
} from "@stll/api-contract/storage-link";
import { VAT_RATE_PRESETS } from "@stll/invoicing";
import { sha256Hex } from "@stll/sha256/bun";
import { createTestClock } from "@stll/test-kit";
import { dbClock } from "@stll/test-kit/db";
import { createTestState } from "@stll/test-state";
import { Temporal } from "@stll/time";

import { member, user as authUser } from "@/api/db/auth-schema";
import {
  agentSkillGrants,
  agentSkills,
  auditLogs,
  billingArrangements,
  caseLawDecisions,
  caseLawResearchAnswers,
  caseLawResearchColumns,
  caseLawSources,
  chatAgentPermissions,
  chatBrowserSiteGrants,
  chatBrowserSiteNotes,
  chatFileDocuments,
  chatLimitReminders,
  chatMessageRevisions,
  chatMessageRewrites,
  chatMessages,
  chatQueuedMessages,
  chatQueueHolds,
  chatThreads,
  chatThreadShares,
  chatToolGrants,
  chatTurns,
  chatWaitingCallInputs,
  clipboardPinEnvelopes,
  commentMentions,
  comments,
  conflictChecks,
  desktopPresence,
  desktopRunnerFolderRestores,
  desktopTimeEntryBatches,
  documentTranslationRuns,
  documentTypes,
  entities,
  entityVersions,
  entityViews,
  featureEnrolments,
  fields,
  invoiceLines,
  invoices,
  legalLists,
  legalReaderAnnotations,
  legalReaderAnswers,
  legislationDocuments,
  legislationMatterLinks,
  legislationSources,
  libraryWorks,
  notificationMutes,
  notifications,
  numberSeries,
  organizationDataExports,
  organizationSettings,
  outboundActions,
  owedWork,
  playbookDefinitions,
  properties,
  pushDevices,
  recordingTranscriptionRuns,
  reportExports,
  savedSearches,
  savedTimeNarratives,
  searchHistoryEntries,
  searchHistoryOwners,
  sellerProfiles,
  signals,
  skillBlindTests,
  skillBuilds,
  styleSets,
  templateLookupFormats,
  templateRecipes,
  templates,
  timeEntries,
  timeTimers,
  usageSeatAssignments,
  userFiles,
  vatRates,
  WORK_OBLIGATION_STATUS,
  workObligations,
  workspaceMembers,
  workspaces,
  workspaceViews,
  workspaceViewTemplates,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  createSafeDb,
  createScopedDb,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import readAuditLogs from "@/api/handlers/audit-logs/list";
import readBilingualRun from "@/api/handlers/bilingual-translations/read-run";
import readBillingCodes from "@/api/handlers/billing-codes/list";
import { createLookupResearchAnswers } from "@/api/handlers/case-law/research/answers-lookup";
import listCatalogue from "@/api/handlers/catalogue/list";
import createAgentPermission from "@/api/handlers/chat/agent-permissions/create";
import deleteAgentPermission from "@/api/handlers/chat/agent-permissions/delete";
import listAgentPermissions from "@/api/handlers/chat/agent-permissions/list";
import fileChatThreadBrowserDownload from "@/api/handlers/chat/browser-downloads/chat-thread";
import createBrowserSiteGrant from "@/api/handlers/chat/browser-site-grants/create";
import deleteBrowserSiteGrant from "@/api/handlers/chat/browser-site-grants/delete";
import listBrowserSiteGrants from "@/api/handlers/chat/browser-site-grants/list";
import deleteBrowserSiteNote from "@/api/handlers/chat/browser-site-notes/delete";
import listBrowserSiteNotes from "@/api/handlers/chat/browser-site-notes/list";
import deleteBrowserSiteNotesSite from "@/api/handlers/chat/browser-site-notes/sites/delete";
import { toPersistedChatMessageContentV3 } from "@/api/handlers/chat/chat-message-parts";
import createChatComment from "@/api/handlers/chat/comments/create";
import createChatCommentSharing from "@/api/handlers/chat/comments/create-sharing";
import deleteChatComment from "@/api/handlers/chat/comments/delete";
import listChatComments from "@/api/handlers/chat/comments/list";
import listChatCommentPeople from "@/api/handlers/chat/comments/people";
import updateChatComment from "@/api/handlers/chat/comments/update";
import getDecisionChatThread from "@/api/handlers/chat/decision-threads/get";
import exportChatMessage from "@/api/handlers/chat/export/create";
import saveChatFileDocument from "@/api/handlers/chat/file-documents/create";
import listChatFileDocuments from "@/api/handlers/chat/file-documents/list";
import forkChatThread from "@/api/handlers/chat/fork/create";
import readSuggestedChatPrompts from "@/api/handlers/chat/get-suggested-prompts";
import readChatThreadRecap from "@/api/handlers/chat/get-thread-recap";
import readChatThreadTitle from "@/api/handlers/chat/get-thread-title";
import cancelChatLimitReminder from "@/api/handlers/chat/limit-reminder/cancel";
import getChatLimitReminder from "@/api/handlers/chat/limit-reminder/get";
import setChatLimitReminder from "@/api/handlers/chat/limit-reminder/set";
import { createLocalRunStepContent } from "@/api/handlers/chat/local-run-step-content";
import { resolveMentionedEntities } from "@/api/handlers/chat/mentioned-entities";
import { encodeMessagePageCursor } from "@/api/handlers/chat/message-page";
import downloadMessageFilesZip from "@/api/handlers/chat/messages/files-zip";
import getChatMessage from "@/api/handlers/chat/messages/get";
import listChatMessages from "@/api/handlers/chat/messages/list";
import {
  createReadLocalFilesUndo,
  createUndoLocalFiles,
} from "@/api/handlers/chat/messages/local-files-undo";
import acceptChatMessageRevision from "@/api/handlers/chat/messages/revisions/accept";
import listChatMessageRevisions from "@/api/handlers/chat/messages/revisions/list";
import revertChatMessageRevision from "@/api/handlers/chat/messages/revisions/revert";
import { createProposeMessageSpanEdit } from "@/api/handlers/chat/messages/revisions/span-edit";
import getChatMessageRewrite from "@/api/handlers/chat/messages/rewrites/get";
import listOlderChatMessages from "@/api/handlers/chat/older-messages/list";
import cancelQueuedChatMessage from "@/api/handlers/chat/queue/cancel";
import enqueueChatMessage from "@/api/handlers/chat/queue/enqueue";
import moveQueuedChatMessage from "@/api/handlers/chat/queue/move";
import pauseChatQueue from "@/api/handlers/chat/queue/pause";
import readChatQueue from "@/api/handlers/chat/queue/read";
import readQueuedChatMessage from "@/api/handlers/chat/queue/read-message";
import replaceQueuedChatMessage from "@/api/handlers/chat/queue/replace";
import resumeChatQueue from "@/api/handlers/chat/queue/resume";
import sendQueuedChatMessageNow from "@/api/handlers/chat/queue/send-now";
import readFileChatThread from "@/api/handlers/chat/read-file-thread";
import resolveFileChatThread from "@/api/handlers/chat/resolve-file-thread";
import resolveTemplateChatThread from "@/api/handlers/chat/resolve-template-thread";
import rotateTemplateChatThread from "@/api/handlers/chat/rotate-template-thread";
import listActiveChatRuns from "@/api/handlers/chat/runs/list";
import readSavedChatSecret from "@/api/handlers/chat/saved-secret";
import { createSendMessage } from "@/api/handlers/chat/send-message";
import { compactMessagesForContext } from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import listUnavailableChatSkills from "@/api/handlers/chat/skill-availability/list";
import submitChatConnector from "@/api/handlers/chat/submit-connector";
import submitChatSecret from "@/api/handlers/chat/submit-secret";
import { createSuggestThreadTitle } from "@/api/handlers/chat/suggest-thread-title";
import { RECAP_PROMPT_VERSION } from "@/api/handlers/chat/thread-recap";
import listChatThreadShares from "@/api/handlers/chat/thread-shares/list";
import removeChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-remove";
import setChatThreadMatterShare from "@/api/handlers/chat/thread-shares/matter-share-set";
import removeChatThreadParticipant from "@/api/handlers/chat/thread-shares/remove";
import changeChatThreadParticipantRole from "@/api/handlers/chat/thread-shares/role";
import shareChatThread from "@/api/handlers/chat/thread-shares/share";
import { createReadBackgroundTasks } from "@/api/handlers/chat/threads/background-tasks";
import deleteChatThread from "@/api/handlers/chat/threads/delete";
import listChatThreads from "@/api/handlers/chat/threads/list";
import updateChatThreadPinState from "@/api/handlers/chat/threads/pin-state/update";
import updateChatThreadReadState from "@/api/handlers/chat/threads/read-state/update";
import renameChatThread from "@/api/handlers/chat/threads/rename";
import { createStopBackgroundTasks } from "@/api/handlers/chat/threads/stop-background-tasks";
import updateChatThread from "@/api/handlers/chat/threads/update";
import readChatToolGrantCoverage from "@/api/handlers/chat/tool-grants/coverage";
import createChatToolGrant from "@/api/handlers/chat/tool-grants/create";
import deleteChatToolGrant from "@/api/handlers/chat/tool-grants/delete";
import listChatToolGrants from "@/api/handlers/chat/tool-grants/list";
import * as externalMcpToolsModule from "@/api/handlers/chat/tools/external-mcp-tools";
import answerChatTurnRequest from "@/api/handlers/chat/turns/answer-request";
import cancelChatTurn from "@/api/handlers/chat/turns/cancel";
import { joinChatTurn, probeChatTurn } from "@/api/handlers/chat/turns/resume";
import steerChatTurn from "@/api/handlers/chat/turns/steer";
import updateChatThreadModel from "@/api/handlers/chat/update-thread-model";
import getWaitingCallInput from "@/api/handlers/chat/waiting-call-input";
import getClause from "@/api/handlers/clauses/get";
import listClauses from "@/api/handlers/clauses/list";
import createClientInvoice from "@/api/handlers/client-invoices/create";
import prefillClientInvoice from "@/api/handlers/client-invoices/prefill";
import listConflictChecks from "@/api/handlers/conflict-checks/list";
import readContactById from "@/api/handlers/contacts/get";
import readDataExport from "@/api/handlers/data-exports/get";
import listDataExports from "@/api/handlers/data-exports/list";
import { createDesktopFeatureAccessReadEndpoint } from "@/api/handlers/desktop-feature-access/read";
import readDesktopPresence from "@/api/handlers/desktop-presence/read";
import { createDesktopRegistryRequestEndpoint } from "@/api/handlers/desktop-registry/request";
import {
  createDesktopTimeEntryBatchEndpoint,
  desktopBatchFingerprint,
} from "@/api/handlers/desktop-time-entries/batch";
import { createDesktopTimeEntryBatchStatusEndpoint } from "@/api/handlers/desktop-time-entries/batch-status";
import {
  createDesktopBillingDraftSettingsReadEndpoint,
  createDesktopBillingDraftSettingsUpdateEndpoint,
} from "@/api/handlers/desktop-time-entries/billing-draft-settings";
import {
  type BillingDraftPrompt,
  createDesktopBillingDraftEndpoint,
} from "@/api/handlers/desktop-time-entries/billing-drafts";
import { createDesktopMatterCandidatesEndpoint } from "@/api/handlers/desktop-time-entries/candidates";
import { createDesktopTimeEntryEndpoint } from "@/api/handlers/desktop-time-entries/create";
import { createDesktopMattersEndpoint } from "@/api/handlers/desktop-time-entries/matters";
import { makeWavAudioBytes } from "@/api/handlers/dictation/audio-fixtures.test-helper";
import { createDesktopDictationTranscribeEndpoint } from "@/api/handlers/dictation/desktop-transcription";
import type { DictationDependencies } from "@/api/handlers/dictation/transcribe";
import listDocumentReviewSources from "@/api/handlers/document-reviews/list-sources";
import readDocumentTranslationRun from "@/api/handlers/document-translations/runs/get";
import listDocumentTypes from "@/api/handlers/document-types/list";
import { createDocumentCompareHandler } from "@/api/handlers/documents/compare";
import listDocxSuggestions from "@/api/handlers/docx-suggestions/list";
import resolveDocxSuggestion from "@/api/handlers/docx-suggestions/resolve";
import revertDocxSuggestion from "@/api/handlers/docx-suggestions/revert";
import readEntityById from "@/api/handlers/entities/get";
import readVersionById from "@/api/handlers/entities/versions/get";
import readVersions from "@/api/handlers/entities/versions/list";
import listEntityViews from "@/api/handlers/entity-views/list";
import readExpenses from "@/api/handlers/expenses/list";
import updateCellMetadata from "@/api/handlers/fields/cell-metadata/update";
import { readEmailHtmlPreviewHandler } from "@/api/handlers/files/get";
import listInbox from "@/api/handlers/inbox/list";
import monthlyInvoiceReport from "@/api/handlers/invoice-reports/monthly/get";
import createInvoice from "@/api/handlers/invoices/create";
import readInvoiceById from "@/api/handlers/invoices/get";
import createInvoiceLine from "@/api/handlers/invoices/lines/create";
import updateInvoiceLine from "@/api/handlers/invoices/lines/update";
import { createListReaderAnnotations } from "@/api/handlers/legal-reader/annotations/list";
import { createListReaderAnswers } from "@/api/handlers/legal-reader/answers/list";
import updateReaderAnswer from "@/api/handlers/legal-reader/answers/update";
import deleteLegislationMatterLink from "@/api/handlers/legislation/matter-links/delete";
import listLegislationMatterLinks from "@/api/handlers/legislation/matter-links/list";
import getLibraryWork from "@/api/handlers/library/get";
import listLibraryWorks from "@/api/handlers/library/list";
import listLegalLists from "@/api/handlers/lists/list";
import unregisterPushDevice from "@/api/handlers/me/push-devices/unregister";
import deleteMemory from "@/api/handlers/memories/delete";
import listMemories from "@/api/handlers/memories/list";
import updateMemory from "@/api/handlers/memories/update";
import listNotifications from "@/api/handlers/notifications/list";
import markAllNotificationsRead from "@/api/handlers/notifications/read-all";
import markNotificationRead from "@/api/handlers/notifications/read-state/update";
import getNumberSeries from "@/api/handlers/number-series/get";
import listNumberSeries from "@/api/handlers/number-series/list";
import readAnonymizationBlacklist from "@/api/handlers/organization-settings/anonymization-blacklist/get";
import { createConfirmOutboundActionHandler } from "@/api/handlers/outbound-actions/confirm";
import discardOutboundAction from "@/api/handlers/outbound-actions/discard";
import { outboundPreviewHash } from "@/api/handlers/outbound-actions/preview";
import readOutboundAction from "@/api/handlers/outbound-actions/read";
import { prepareOutboundAction } from "@/api/handlers/outbound-actions/store";
import readPinSync from "@/api/handlers/pin-sync/read";
import getPlaybookDefinition from "@/api/handlers/playbooks/get";
import listPlaybookDefinitions from "@/api/handlers/playbooks/list";
import readProperties from "@/api/handlers/properties/list";
import getBillingArrangement from "@/api/handlers/rates/arrangement/get";
import readRateEntries from "@/api/handlers/rates/entries/list";
import readRecordingTranscriptionRun from "@/api/handlers/recording-transcriptions/runs/get";
import readReportExport from "@/api/handlers/reports/exports/get";
import listReportExports from "@/api/handlers/reports/exports/list";
import listSavedSearches from "@/api/handlers/saved-searches/list";
import listSavedTimeNarratives from "@/api/handlers/saved-time-narratives/list";
import { prepareSearchHistoryRows } from "@/api/handlers/search-history/entries";
import listSearchHistory from "@/api/handlers/search-history/list";
import searchResults from "@/api/handlers/search/results/list";
import { searchBodySchema } from "@/api/handlers/search/search";
import getSellerProfile from "@/api/handlers/seller-profiles/get";
import listSellerProfiles from "@/api/handlers/seller-profiles/list";
import updateSellerProfile from "@/api/handlers/seller-profiles/update";
import listSignals from "@/api/handlers/signals/list";
import confirmSkillBlindTestPoints from "@/api/handlers/skill-blind-tests/confirm-points";
import startSkillBlindTest from "@/api/handlers/skill-blind-tests/create";
import decideSkillBlindTestPoint from "@/api/handlers/skill-blind-tests/decide";
import deleteSkillBlindTest from "@/api/handlers/skill-blind-tests/delete";
import getSkillBlindTest from "@/api/handlers/skill-blind-tests/get";
import listSkillBlindTests from "@/api/handlers/skill-blind-tests/list";
import runSkillBlindTestAgain from "@/api/handlers/skill-blind-tests/run-again";
import stopSkillBlindTest from "@/api/handlers/skill-blind-tests/stop";
import getSkillCitationCheck from "@/api/handlers/skill-builds/citation-check";
import createSkillBuild from "@/api/handlers/skill-builds/create";
import getSkillBuildByThread from "@/api/handlers/skill-builds/get-by-thread";
import updateSkillBuild from "@/api/handlers/skill-builds/update";
import getSkill from "@/api/handlers/skills/get";
import listSkills from "@/api/handlers/skills/list";
import listStyleSets from "@/api/handlers/style-sets/list";
import readTaskById from "@/api/handlers/tasks/get";
import readTaskMuteState from "@/api/handlers/tasks/mute-state/get";
import updateTaskMuteState from "@/api/handlers/tasks/mute-state/update";
import listTemplateRecipes from "@/api/handlers/template-recipes/list";
import fillTemplateToWorkspace from "@/api/handlers/templates/fills/create";
import fillTemplatePreview from "@/api/handlers/templates/fills/preview";
import getTemplate from "@/api/handlers/templates/get";
import readTimeEntryById from "@/api/handlers/time-entries/get";
import listAdminTimers from "@/api/handlers/time-timers/admin/list";
import stopAdminTimer from "@/api/handlers/time-timers/admin/stop";
import listMyTimeTimers from "@/api/handlers/time-timers/list";
import listSeatAssignments from "@/api/handlers/usage/list-seat-assignments";
import readUserFileContent from "@/api/handlers/user-files/read-content";
import readUserFileThumbnail from "@/api/handlers/user-files/read-thumbnail";
import listVatRates from "@/api/handlers/vat-rates/list";
import applyVatRatePreset from "@/api/handlers/vat-rates/presets/create";
import updateVatRate from "@/api/handlers/vat-rates/update";
import listViewTemplates from "@/api/handlers/view-templates/list";
import readViews from "@/api/handlers/views/list";
import listMyWork from "@/api/handlers/work-obligations/queues/list";
import readWorkspace from "@/api/handlers/workspaces/get";
import readWorkspaces from "@/api/handlers/workspaces/list";
import { createHttpApp } from "@/api/http/app";
import { createResponseSet } from "@/api/http/context";
import type { ResponseSet } from "@/api/http/context";
import { routes } from "@/api/http/route";
import { status } from "@/api/http/status";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import type { SafeHandlerLogContext } from "@/api/lib/api-handlers";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DESKTOP_REGISTRY_REQUEST_USER_AGENT } from "@/api/lib/business-registries/desktop/request-contract";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { encryptContent } from "@/api/lib/content-encryption";
import { runReaderWriteOnLockedThreadOnTx } from "@/api/lib/db/chat-reader-write";
import { readChatThreadPeopleOnTx } from "@/api/lib/db/chat-thread-people";
import { createDesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { createLocalDoorbell } from "@/api/lib/desktop-runner/doorbell";
import type { DesktopRunnerDb } from "@/api/lib/desktop-runner/store";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import {
  AI_MEMORY_FEATURE_ID,
  FEATURE_REGISTRY,
  LEGAL_LISTS_FEATURE_ID,
} from "@/api/lib/feature-access/registry";
import { createUserFileKey } from "@/api/lib/file-key";
import { readFileHandler } from "@/api/lib/files/read-file";
import { cents } from "@/api/lib/money";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import type { withActionAdmission } from "@/api/lib/rate-limit/action-admission";
import type { SavedSearchCriteria } from "@/api/lib/saved-searches";
import type {
  StoredOutcome,
  StoredPacket,
} from "@/api/lib/skill-blind-tests/contract";
import type { StepValue } from "@/api/lib/skill-blind-tests/store";
import type {
  generateTanStackObjectForTask,
  generateTanStackTextForTask,
} from "@/api/lib/tanstack-ai-generate";
import { toUserFileUrl } from "@/api/lib/user-files/types";
import { readAuthorizedWorkspaces } from "@/api/lib/workspaces/authorized-workspace-ids";
import { createChatStreamMock } from "@/api/tests/helpers/chat-stream-mock";
import { grantedConflictCheckSnapshot } from "@/api/tests/helpers/conflict-check-access";
import { createDesktopBillingDraftRequest } from "@/api/tests/helpers/desktop-billing-draft";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { minimalDocx } from "@/api/tests/helpers/minimal-docx";
import { testScannedFile } from "@/api/tests/helpers/scanned-file";
import { captureSeededRows } from "@/api/tests/helpers/seeded-rows";
import { skillBlindTestStateFields } from "@/api/tests/helpers/skill-blind-test-state-fields";
import { serveForTest } from "@/api/tests/helpers/test-server";
import type { TestServer } from "@/api/tests/helpers/test-server";
import {
  asTestConnectorTools,
  asTestRaw,
} from "@/api/tests/helpers/test-tool-set";
import {
  driverScopedDb,
  testTransaction,
} from "@/api/tests/helpers/test-transaction";
import { createTestWithdrawalCopyReader } from "@/api/tests/helpers/withdrawn-copy-reader";
import { createRlsDesktopCredentials } from "@/api/tests/security/rls-desktop-credentials";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type {
  TestDatabase,
  TestDatabaseTransaction,
} from "@/api/tests/security/test-utils";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";

setDefaultTimeout(120_000);

const testState = createTestState({ file: import.meta.path, config: env });

const readCopies = createTestWithdrawalCopyReader(() => testDb);
const listReaderAnnotations = createListReaderAnnotations({ readCopies });
const listReaderAnswers = createListReaderAnswers({ readCopies });
const lookupResearchAnswers = createLookupResearchAnswers({ readCopies });

// Every case starts from the seeded rows, whatever ran before it. A case that
// needs an earlier step takes that step in its own `arrange`.
let restoreSeededRows: () => Promise<void>;

beforeEach(async () => {
  streamChatStub.mockClear();
  transcribeStub.mockClear();
  await restoreSeededRows();
});

type TestHandlerContext = {
  createAuditRecorder: () => AuditRecorder;
  getActiveWorkspaceIds: () => Promise<SafeId<"workspace">[]>;
  getAccessibleWorkspaces: () => Promise<AccessibleWorkspace[]>;
  getWorkspaceAccess: (
    workspaceId: SafeId<"workspace">,
  ) => Promise<AccessibleWorkspace | null>;
  memberRole: AuthorizedMemberRole;
  getOrgAISettings: ReturnType<typeof createTestOrgAISettingsGetter>;
  recordAuditEvent: AuditRecorder;
  request: Request;
  route: string;
  safeDb: ReturnType<typeof createSafeDb<TestDatabaseTransaction>>;
  scopedDb: ReturnType<typeof createScopedDb<TestDatabaseTransaction>>;
  set: ResponseSet;
  server: null;
  path: string;
  headers: Record<string, string>;
  status: typeof status;
  session: { activeOrganizationId: SafeId<"organization"> };
  user: { id: SafeId<"user"> };
  workspaceId: SafeId<"workspace">;
};

type IsolationContext = {
  ids: TestIds;
  desktopA: (request: Request) => Promise<Response>;
  desktopB: (request: Request) => Promise<Response>;
  sameUserWorkspaceB: TestHandlerContext;
  workspaceA: TestHandlerContext;
  workspaceB: TestHandlerContext;
};

type IsolationCase = {
  name: string;
  /** Steps on top of the seeded rows, taken before either tenant's call. */
  arrange?: (context: IsolationContext) => Promise<void>;
  runAAgainstB: (context: IsolationContext) => Promise<unknown>;
  runBPositive: (context: IsolationContext) => Promise<unknown>;
  expectDenied: (result: unknown, context: IsolationContext) => void;
  expectPositive: (result: unknown, context: IsolationContext) => void;
};

const legalListAccess = ({ session, user }: TestHandlerContext) =>
  createFeatureAccessSnapshot({
    organizationId: session.activeOrganizationId,
    userId: user.id,
    decisions: new Map([
      [
        LEGAL_LISTS_FEATURE_ID,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: LEGAL_LISTS_FEATURE_ID,
          grants: {
            [LEGAL_LISTS_FEATURE_ID]: [
              {
                type: "organization",
                organizationId: session.activeOrganizationId,
              },
            ],
          },
          organizationId: session.activeOrganizationId,
          userId: user.id,
          user: { email: "member@example.test", emailVerified: true },
          membership: true,
        }),
      ],
    ]),
  });

const memoryAccess = ({ session, user }: TestHandlerContext) =>
  createFeatureAccessSnapshot({
    organizationId: session.activeOrganizationId,
    userId: user.id,
    decisions: new Map([
      [
        AI_MEMORY_FEATURE_ID,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          featureId: AI_MEMORY_FEATURE_ID,
          grants: {
            [AI_MEMORY_FEATURE_ID]: [
              {
                type: "organization",
                organizationId: session.activeOrganizationId,
              },
            ],
          },
          organizationId: session.activeOrganizationId,
          userId: user.id,
          user: { email: "member@example.test", emailVerified: true },
          membership: true,
        }),
      ],
    ]),
  });

let testDb: TestDatabase;
let ids: TestIds;
let desktopCredentials: Awaited<ReturnType<typeof createRlsDesktopCredentials>>;
const desktopFormatB = createSafeId<"templateLookupFormat">();
const DESKTOP_BATCH_KEY = "matrix-desktop-batch";
// Its own key, so the positive call writes a batch instead of replaying the
// seeded receipt that the status case reads, whatever the case order.
const DESKTOP_CREATE_BATCH_KEY = "matrix-desktop-create-batch";
const DESKTOP_ENTRY = {
  // Entries can be recorded only for a limited number of days back.
  dateWorked: Temporal.Now.plainDateISO("UTC").subtract({ days: 3 }).toString(),
  timezoneId: "UTC",
  durationMinutes: 6,
  narrative: "Reviewed agreement",
  billable: false,
};

const noopAuditRecorder: AuditRecorder = async () => undefined;
const conflictCheckB = toSafeId<"conflictCheck">(
  "22222222-2222-4222-8222-2222222222c7",
);
const savedSearchA = toSafeId<"savedSearch">(
  "11111111-1111-4111-8111-111111111145",
);
const savedSearchB = toSafeId<"savedSearch">(
  "22222222-2222-4222-8222-222222222245",
);
const creditOriginalB = toSafeId<"invoice">(
  "22222222-2222-4222-8222-222222222261",
);
const sellerProfileB = toSafeId<"sellerProfile">(
  "22222222-2222-4222-8222-222222222257",
);
const invoiceLineB = toSafeId<"invoiceLine">(
  "22222222-2222-4222-8222-222222222259",
);
const clientInvoiceEntryB = toSafeId<"timeEntry">(
  "22222222-2222-4222-8222-222222222296",
);
const manualInvoiceLineBody = {
  source: {
    type: "manual",
    description: "Isolation line",
    quantity: "1",
    unitPriceMinor: 100,
  },
  vatRateBps: 0,
  vatTreatment: "domestic_vat",
} as const;
const savedTimeNarrativeB = toSafeId<"savedTimeNarrative">(
  "22222222-2222-4222-8222-222222222258",
);
const searchHistoryEntryB = toSafeId<"searchHistoryEntry">(
  "22222222-2222-4222-8222-222222222290",
);
const numberSeriesB = toSafeId<"numberSeries">(
  "22222222-2222-4222-8222-222222222259",
);
const vatRateB = toSafeId<"vatRate">("22222222-2222-4222-8222-222222222260");
const dataExportB = toSafeId<"dataExport">(
  "22222222-2222-4222-8222-2222222229d1",
);
const entityViewB = toSafeId<"workspaceView">(
  "22222222-2222-4222-8222-222222222255",
);
let auditLogB: SafeId<"auditLog">;
const documentTypeB = toSafeId<"documentType">(
  "22222222-2222-4222-8222-2222222229a2",
);
const playbookDefinitionB = toSafeId<"playbookDefinition">(
  "22222222-2222-4222-8222-2222222229a4",
);
const reportExportB = toSafeId<"reportExport">(
  "22222222-2222-4222-8222-2222222229a5",
);
const agentSkillB = toSafeId<"agentSkill">(
  "22222222-2222-4222-8222-2222222229a6",
);
const skillBlindTestB = toSafeId<"skillBlindTest">(Bun.randomUUIDv7());
const skillBlindTestToDeleteB = toSafeId<"skillBlindTest">(Bun.randomUUIDv7());
const skillBuildB = toSafeId<"skillBuild">(
  "22222222-2222-4222-8222-222222222ab8",
);
const skillBuildThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222ab9",
);
// A chat of its own, so recording a build never touches the seeded one.
const skillBuildNewThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222aba",
);
const skillBuildUpdatedAtB = new Date("2026-12-01T09:00:00.000Z");
const libraryWorkB = toSafeId<"libraryWork">(
  "22222222-2222-4222-8222-222222222ab7",
);
const libraryTitle = "Commentary on international trade";
const styleSetB = toSafeId<"styleSet">("22222222-2222-4222-8222-2222222229a7");
const templateRecipeB = toSafeId<"templateRecipe">(
  "22222222-2222-4222-8222-2222222229a8",
);
const usageSeatAssignmentB = toSafeId<"usageSeatAssignment">(
  "22222222-2222-4222-8222-2222222229a9",
);
const viewTemplateB = toSafeId<"workspaceViewTemplate">(
  "22222222-2222-4222-8222-2222222229aa",
);
const workspaceViewB = toSafeId<"workspaceView">(
  "22222222-2222-4222-8222-2222222229ab",
);
const legislationSourceB = toSafeId<"legislationSource">(
  "22222222-2222-4222-8222-2222222229ac",
);
const legislationDocumentB = toSafeId<"legislationDocument">(
  "22222222-2222-4222-8222-2222222229ad",
);
const legislationMatterLinkB = toSafeId<"legislationMatterLink">(
  "22222222-2222-4222-8222-2222222229ae",
);
const pushDeviceTokenB = "b".repeat(64);
const foreignSignalB = toSafeId<"signal">(
  "22222222-2222-4222-8222-222222222248",
);
const researchColumnB = toSafeId<"caseLawResearchColumn">(
  "22222222-2222-4222-8222-222222222253",
);
const visibleSignalB = toSafeId<"signal">(
  "22222222-2222-4222-8222-222222222247",
);
const legalListA = toSafeId<"legalList">(
  "11111111-1111-4111-8111-111111111146",
);
const legalListB = toSafeId<"legalList">(
  "22222222-2222-4222-8222-222222222246",
);
const documentTranslationRunB = toSafeId<"documentTranslationRun">(
  "22222222-2222-4222-8222-222222222248",
);
const documentTranslationSourceFileB = toSafeId<"userFile">(
  "22222222-2222-4222-8222-222222222249",
);
const recordingTranscriptionRunB = toSafeId<"recordingTranscriptionRun">(
  "22222222-2222-4222-8222-2222222222d0",
);
const recordingSourceFileB = toSafeId<"userFile">(
  "22222222-2222-4222-8222-2222222222d1",
);
const workObligationEntityB = toSafeId<"entity">(
  "22222222-2222-4222-8222-222222222250",
);
const adminTimeTimerB = toSafeId<"timeTimer">(
  "22222222-2222-4222-8222-222222222273",
);
const stopTimeTimerB = toSafeId<"timeTimer">(
  "22222222-2222-4222-8222-222222222274",
);
const timeTimerB = toSafeId<"timeTimer">(
  "22222222-2222-4222-8222-222222222260",
);
const notificationB = toSafeId<"notification">(
  "22222222-2222-4222-8222-222222222251",
);
const readerAnnotationB = toSafeId<"legalReaderAnnotation">(
  "22222222-2222-4222-8222-222222222254",
);
const privateReaderAnswerB = toSafeId<"legalReaderAnswer">(
  "22222222-2222-4222-8222-222222222301",
);
const sharedReaderAnswerB = toSafeId<"legalReaderAnswer">(
  "22222222-2222-4222-8222-222222222302",
);
const compareTargetVersionB = toSafeId<"entityVersion">(
  "22222222-2222-4222-8222-222222222253",
);
const compareTargetFieldB = toSafeId<"field">(
  "22222222-2222-4222-8222-222222222254",
);
const compareTargetFileB = toSafeId<"userFile">(
  "22222222-2222-4222-8222-222222222255",
);
const compareRedlineVersionB = toSafeId<"entityVersion">(
  "22222222-2222-4222-8222-222222222256",
);

type CompareDocumentDependencies = NonNullable<
  Parameters<typeof createDocumentCompareHandler>[0]
>;

const compareDocumentDependencies = {
  applyDisposition: async (file) => Result.ok({ file, unresolvedCount: 0 }),
  compareDocx: async () =>
    Result.ok({
      buffer: new ArrayBuffer(1),
      changes: [],
      verification: { status: "verified" },
      unsupported: [],
      compatibility: { status: "standard-ooxml" },
    }),
  createEntityVersionFromBuffer: async ({ entityId }) =>
    Result.ok({
      entityId,
      entityVersionId: compareRedlineVersionB,
      fieldId: compareTargetFieldB,
      fileName: "comparison.docx",
      versionNumber: 3,
    }),
  readEntityVersionFile: async () =>
    Result.ok(
      testScannedFile({ bytes: new ArrayBuffer(1), mimeType: DOCX_MIME_TYPE }),
    ),
  readFileHandler: async () => ({
    kind: "file" as const,
    fileId: compareTargetFileB,
    mimeType: DOCX_MIME_TYPE,
    originalMimeType: DOCX_MIME_TYPE,
    fileName: "comparison.docx",
    encrypted: false,
    unscannedContent: [],
    presignedUrl: "https://files.example/comparison.docx",
    expiresAt: "2099-01-01T00:00:00.000Z",
    stampable: false,
  }),
  resolveDocxEditAuthorName: async () => Result.ok("Cross-tenant test user"),
  // The isolation cases all ask for a saved version; a temporary redline never
  // reaches another tenant because the object key leads with the organization.
  deliverTemporaryRedline: async () =>
    Result.ok({
      downloadUrl: "https://files.example/redline.docx",
      expiresAt: "2099-01-01T00:00:00.000Z",
      fileName: "redline.docx",
      contentType: DOCX_MIME_TYPE,
      sizeBytes: 1,
      sha256: "a".repeat(64),
    }),
  withTimeout: async (operation) =>
    await operation(new AbortController().signal),
} satisfies CompareDocumentDependencies;

const compareDocumentVersions = createDocumentCompareHandler(
  compareDocumentDependencies,
);

// Chat threads are private to one person in one organization. The chat rows
// below belong to user A1 working in organization B, so workspace A (user
// A1, organization A) differs from their owner by the organization alone: a
// handler that filtered on the user and left the firm to chance would pass a
// case built on user B1's rows. The turn, delete and send cases get threads
// of their own, so no positive case removes what another case reads.
const chatThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222260",
);
const chatUserMessageB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222261",
);
const chatAssistantMessageB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222262",
);
const chatFilesZipMessageB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-2222222222f8",
);
const chatUserFileB = toSafeId<"userFile">(
  "22222222-2222-4222-8222-2222222222f9",
);
// A file an answer delivered in thread B, saved in organization B's matter by
// the cases that read where it went.
const chatDeliveredFileB = toSafeId<"userFile">(
  "22222222-2222-4222-8222-2222222222fa",
);
const chatDeliveredBytesB = new TextEncoder().encode("Delivered in thread B");
const chatCommentB = toSafeId<"comment">(
  "22222222-2222-4222-8222-2222222222fb",
);
const chatMessageRewriteB = toSafeId<"chatMessageRewrite">(
  "22222222-2222-4222-8222-2222222222e1",
);
const chatTurnThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222263",
);
const chatTurnUserMessageB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222264",
);
const chatTurnB = toSafeId<"chatTurn">("22222222-2222-4222-8222-222222222265");
const chatDeleteThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222266",
);
const chatSendThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222267",
);
// The same user's conversation about a public decision, under organization
// B: a reader in organization A asking about that decision must not find it.
const chatDecisionThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222293",
);
const chatDecisionB = toSafeId<"caseLawDecision">(
  "22222222-2222-4222-8222-222222222294",
);
// Chats whose latest turn stopped on the usage limit of the member's
// computer, each with the reminder its member asked for. Cancelling gets a
// chat of its own, so its positive case leaves the others' reminders.
const chatLimitThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222320",
);
const chatLimitCancelThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222324",
);
// A chat of B's with two queued messages; a case that needs the queue further
// along arranges it with `chatQueueSteps`.
const chatQueueThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222330",
);
const chatQueuedFirstB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222331",
);
const chatQueuedSecondB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222332",
);
const chatQueuedThirdB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222333",
);
// Far enough ahead to stay a future reset whenever the suite runs.
const chatLimitResetsAt = new Date("2100-01-01T00:00:00.000Z");
const chatForkFromA = toSafeId<"chatThread">(
  "11111111-1111-4111-8111-111111111268",
);
const chatForkFromB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222268",
);
const chatRevisionThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222290",
);
const chatMatterThreadB = toSafeId<"chatThread">(
  "22222222-2222-4222-8222-222222222295",
);
const chatMatterMessageB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222296",
);
const chatRevisionAcceptMessageB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222291",
);
const chatRevisionRevertMessageB = toSafeId<"chatMessage">(
  "22222222-2222-4222-8222-222222222292",
);
// Stored tool approvals of user A1 in organization B: one for every
// conversation, one given in thread B, and one the delete case removes.
const chatToolGrantAlwaysB = toSafeId<"chatToolGrant">(
  "22222222-2222-4222-8222-222222222297",
);
const chatToolGrantConversationB = toSafeId<"chatToolGrant">(
  "22222222-2222-4222-8222-222222222298",
);
const chatToolGrantDeleteB = toSafeId<"chatToolGrant">(
  "22222222-2222-4222-8222-222222222299",
);
// What user A1's agents may do in organization B: one listed, one the delete
// case removes.
const agentPermissionB = toSafeId<"chatAgentPermission">(
  "22222222-2222-4222-8222-222222222321",
);
const agentPermissionDeleteB = toSafeId<"chatAgentPermission">(
  "22222222-2222-4222-8222-222222222322",
);
// Website approvals of user A1 in organization B: one listed, one the delete
// case removes.
const browserSiteGrantB = toSafeId<"chatBrowserSiteGrant">(
  "22222222-2222-4222-8222-222222222311",
);
const browserSiteGrantDeleteB = toSafeId<"chatBrowserSiteGrant">(
  "22222222-2222-4222-8222-222222222312",
);
// Website notes of user A1 in organization B: one listed, one the delete case
// removes, and a website the per-website delete case clears.
const browserSiteNoteB = toSafeId<"chatBrowserSiteNote">(
  "22222222-2222-4222-8222-222222222313",
);
const browserSiteNoteDeleteB = toSafeId<"chatBrowserSiteNote">(
  "22222222-2222-4222-8222-222222222314",
);
const browserSiteNoteSiteB = toSafeId<"chatBrowserSiteNote">(
  "22222222-2222-4222-8222-222222222315",
);
const BROWSER_SITE_NOTES_SITE_B = "https://noted-in-b.example";
const chatThreadTitleB = "Chat thread B";
const chatRenameFromA = "Renamed from organization A";
/** Thread B's stored model, so a foreign "auto" selection is observable. */
const chatModelB = "openai::gpt-5.4-mini";

const chatOrgAIConfig = {
  providers: [{ provider: "openai", apiKey: "test-api-key" }],
  overrideModels: {
    chat: { provider: "openai", modelId: "gpt-5.4-mini" },
    fast: { provider: "openai", modelId: "gpt-5.4-mini" },
    pdf: { provider: "openai", modelId: "gpt-5.4" },
    reasoning: { provider: "openai", modelId: "gpt-5.4" },
  },
  decision: null,
} satisfies OrgAIConfig;

// The model call is the only seam replaced: thread resolution, scope checks
// and persistence all run as they do in production, so a send that reaches
// the stream has passed every tenant boundary on the way. The mock settles the
// runs it is handed: one left open holds up whatever ends the process's runs.
const streamChatStub = createChatStreamMock();

const sendChatMessage = createSendMessage({
  compactMessagesForContext,
  createRefRegistry: createChatRefRegistry,
  announceCommentsChange: () => undefined,
  flushSearchRepairs: async () => undefined,
  loadExternalMcpTools: async () => {
    const close = async () => undefined;
    return {
      close,
      connectors: [],
      source: externalMcpToolsModule.createStellaMcpToolSource({
        accounts: new Map(),
        closeClients: close,
        sourceTools: {},
      }),
      tools: asTestConnectorTools({}),
    };
  },
  loadWebSearchProviders: async () => ({
    urlFetcher: null,
    webSearchProvider: null,
  }),
  rollbackSideEffects: rollbackUnpersistedChatSideEffects,
  streamResponse: streamChatStub,
  uploadMessageFiles: uploadMessageFilesWithRollback,
});

const chatRecapB = "Recap of thread B";

// The model sees only the transcript the handler loaded. Answering with a
// title only when thread B's answer is in it shows the read reached B's rows.
const generateTitleFromTranscript: typeof generateTanStackTextForTask = async (
  options,
) =>
  "prompt" in options && options.prompt.includes("Here is the summary.")
    ? "Matter summary"
    : "";

const suggestChatThreadTitle = createSuggestThreadTitle({
  generateTextForTask: generateTitleFromTranscript,
});
const proposeChatMessageSpanEdit = createProposeMessageSpanEdit({
  generateObject: async () => ({ replacement: "Updated" }),
});

type SendChatMessageBody = Parameters<
  typeof sendChatMessage.handler
>[0]["body"];

type ChatSendRequestOptions = {
  contextMatterIds?: SafeId<"workspace">[];
  text?: string;
};

const chatSendRequest = (
  threadId: SafeId<"chatThread">,
  messageId: string,
  {
    contextMatterIds = [],
    text = "Summarise the matter.",
  }: ChatSendRequestOptions = {},
) => {
  const message = {
    id: messageId,
    parts: [{ content: text, type: "text" }],
    role: "user",
  };
  const forwardedProps = {
    contextMatterIds,
    message,
    runId: `run-${messageId}`,
    sendMode: CHAT_SEND_MODE.rawOverride,
    threadId,
  };
  return {
    body: asTestRaw<SendChatMessageBody>({
      context: [],
      data: forwardedProps,
      forwardedProps,
      messages: [message],
      runId: forwardedProps.runId,
      state: {},
      threadId,
      tools: [],
    }),
    getOrgAISettings: createTestOrgAISettingsGetter({
      orgAIConfig: chatOrgAIConfig,
    }),
    pinServerValidatedWorkspaceId: () => false,
  };
};

/** A downloaded file's form whose bytes are not a PDF's, so nothing is stored. */
const browserDownloadProbe = () => ({
  downloadedAt: "2026-11-25T09:30:00.000Z",
  file: new File([new TextEncoder().encode("<html>probe</html>")], "probe.pdf"),
  sourceUrl: "https://fixture-library.test/doc/1/file",
});

/** The country of the build stored for a chat, read past RLS. */
const skillBuildCountryOf = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ country: skillBuilds.country })
      .from(skillBuilds)
      .where(eq(skillBuilds.threadId, threadId))
  ).at(0)?.country ?? null;

/** Whether a blind test is still stored, read past RLS. */
const skillBlindTestExists = async (id: SafeId<"skillBlindTest">) =>
  (await testDb.$count(skillBlindTests, eq(skillBlindTests.id, id))) === 1;

/** Each write on a blind test by id, as `context` would send it. */
const writeSkillBlindTestB = async (context: TestHandlerContext) => {
  const params = { testId: skillBlindTestB };
  return [
    await runHandler(confirmSkillBlindTestPoints, context, {
      params,
      body: {
        points: [{ id: "p1", kind: "deadline", text: "Point", quote: null }],
      },
    }),
    await runHandler(runSkillBlindTestAgain, context, { params }),
    await runHandler(stopSkillBlindTest, context, { params }),
    await runHandler(decideSkillBlindTestPoint, context, {
      params,
      body: { answer: "withSkill", pointId: "p1", decision: "found" },
    }),
  ].map(getStatusCode);
};

const moveSkillBuildB = async (context: TestHandlerContext) =>
  await runHandler(updateSkillBuild, context, {
    params: { skillBuildId: skillBuildB },
    body: {
      expectedUpdatedAt: skillBuildUpdatedAtB.toISOString(),
      country: "SVK",
    },
  });

const recordSkillBuildInB = async (context: TestHandlerContext) =>
  await runHandler(createSkillBuild, context, {
    body: { mode: "stella", threadId: skillBuildNewThreadB, country: "SVK" },
  });

/** The owner's view of a chat thread, read past RLS after a handler ran. */
const readChatThreadRow = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({
        chatModel: chatThreads.chatModel,
        lastReadAt: chatThreads.lastReadAt,
        pinnedAt: chatThreads.pinnedAt,
        title: chatThreads.title,
        webSearchEnabled: chatThreads.webSearchEnabled,
      })
      .from(chatThreads)
      .where(eq(chatThreads.id, threadId))
  ).at(0) ?? null;

const chatLimitRemindersOf = async (threadId: SafeId<"chatThread">) =>
  await testDb
    .select({
      organizationId: chatLimitReminders.organizationId,
      remindAt: chatLimitReminders.remindAt,
    })
    .from(chatLimitReminders)
    .where(eq(chatLimitReminders.threadId, threadId));

const queuedSendOf = (id: SafeId<"chatMessage">, text: string) => ({
  sendMode: "anonymized" as const,
  message: {
    id,
    role: "user" as const,
    parts: [{ type: "text" as const, content: text }],
  },
});

/** B's queue as stored: ids in order with their revisions, and its hold. */
const chatQueueOfB = async () => ({
  items: await testDb
    .select({
      id: chatQueuedMessages.id,
      revision: chatQueuedMessages.revision,
    })
    .from(chatQueuedMessages)
    .where(eq(chatQueuedMessages.threadId, chatQueueThreadB))
    .orderBy(asc(chatQueuedMessages.position)),
  holds: (
    await testDb
      .select({ reason: chatQueueHolds.reason })
      .from(chatQueueHolds)
      .where(eq(chatQueueHolds.threadId, chatQueueThreadB))
  ).map(({ reason }) => reason),
});

const rejectDocxSuggestionB = async ({
  ids: testIds,
  workspaceB,
}: IsolationContext) =>
  await runHandler(resolveDocxSuggestion, workspaceB, {
    params: {
      workspaceId: testIds.wsB1,
      entityId: testIds.entityB1,
      suggestionId: testIds.docxSuggestionB1,
    },
    body: { status: "rejected" },
  });

/** The queue's owner taking one step, by the route the product takes. */
const chatQueueSteps = {
  enqueueThird: async ({ sameUserWorkspaceB }) =>
    await runHandler(enqueueChatMessage, sameUserWorkspaceB, {
      params: { threadId: chatQueueThreadB },
      body: { send: queuedSendOf(chatQueuedThirdB, "Third") },
    }),
  editFirst: async ({ sameUserWorkspaceB }) =>
    await runHandler(replaceQueuedChatMessage, sameUserWorkspaceB, {
      params: { threadId: chatQueueThreadB, messageId: chatQueuedFirstB },
      body: { revision: 0, send: queuedSendOf(chatQueuedFirstB, "Edited") },
    }),
  moveThirdFirst: async ({ sameUserWorkspaceB }) =>
    await runHandler(moveQueuedChatMessage, sameUserWorkspaceB, {
      params: { threadId: chatQueueThreadB, messageId: chatQueuedThirdB },
      body: { beforeId: chatQueuedFirstB },
    }),
  pause: async ({ sameUserWorkspaceB }) =>
    await runHandler(pauseChatQueue, sameUserWorkspaceB, {
      params: { threadId: chatQueueThreadB },
    }),
  sendSecondNow: async ({ sameUserWorkspaceB }) =>
    await runHandler(sendQueuedChatMessageNow, sameUserWorkspaceB, {
      params: { threadId: chatQueueThreadB, messageId: chatQueuedSecondB },
    }),
} satisfies Record<string, (context: IsolationContext) => Promise<unknown>>;

const arrangeChatQueue =
  (...steps: (keyof typeof chatQueueSteps)[]) =>
  async (context: IsolationContext) => {
    for (const step of steps) {
      const result = await chatQueueSteps[step](context);
      expect(result).not.toBeInstanceOf(Error);
      expect(getStatusCode(result)).toBeNull();
    }
  };

const chatToolGrantExists = async (grantId: SafeId<"chatToolGrant">) =>
  (
    await testDb
      .select({ id: chatToolGrants.id })
      .from(chatToolGrants)
      .where(eq(chatToolGrants.id, grantId))
  ).length > 0;

const agentPermissionExists = async (
  permissionId: SafeId<"chatAgentPermission">,
) =>
  (
    await testDb
      .select({ id: chatAgentPermissions.id })
      .from(chatAgentPermissions)
      .where(eq(chatAgentPermissions.id, permissionId))
  ).length > 0;

const browserSiteGrantExists = async (
  grantId: SafeId<"chatBrowserSiteGrant">,
) =>
  (
    await testDb
      .select({ id: chatBrowserSiteGrants.id })
      .from(chatBrowserSiteGrants)
      .where(eq(chatBrowserSiteGrants.id, grantId))
  ).length > 0;

const browserSiteNoteExists = async (noteId: SafeId<"chatBrowserSiteNote">) =>
  (
    await testDb
      .select({ id: chatBrowserSiteNotes.id })
      .from(chatBrowserSiteNotes)
      .where(eq(chatBrowserSiteNotes.id, noteId))
  ).length > 0;

const countChatMessages = async (threadId: SafeId<"chatThread">) =>
  (
    await testDb
      .select({ id: chatMessages.id })
      .from(chatMessages)
      .where(eq(chatMessages.threadId, threadId))
  ).length;

const CZECH_PRESET_CODES = [
  ...new Set(VAT_RATE_PRESETS.CZ.map(({ code }) => code)),
];

/** An organization's Czech preset rows, read past RLS after a handler ran. */
const countCzechPresetRates = async (organizationId: SafeId<"organization">) =>
  (
    await testDb
      .select({ id: vatRates.id })
      .from(vatRates)
      .where(
        and(
          eq(vatRates.organizationId, organizationId),
          inArray(vatRates.code, CZECH_PRESET_CODES),
        ),
      )
  ).length;

/** The undo handlers on the test database, as the runner control reads it. */
const undoControl = () =>
  createDesktopRunnerControl({
    db: asTestRaw<DesktopRunnerDb>(testDb),
    doorbell: createLocalDoorbell(),
  });
const readLocalFilesUndo = createReadLocalFilesUndo({ control: undoControl });
const undoLocalFiles = createUndoLocalFiles({ control: undoControl });
const readBackgroundTasks = createReadBackgroundTasks({ control: undoControl });
const stopBackgroundTasks = createStopBackgroundTasks({ control: undoControl });
const readLocalRunStepContent = createLocalRunStepContent({
  control: undoControl,
});
/** A step's chat call id, naming a run that never existed. */
const UNSENT_STEP_CALL_ID = `${"0".repeat(32)}_call-1`;

const folderRestoresOfTurn = async (turnId: SafeId<"chatTurn">) =>
  await testDb
    .select({ id: desktopRunnerFolderRestores.id })
    .from(desktopRunnerFolderRestores)
    .where(eq(desktopRunnerFolderRestores.chatTurnId, turnId));

const readChatTurnRow = async (turnId: SafeId<"chatTurn">) =>
  (
    await testDb
      .select({
        cancelRequestedAt: chatTurns.cancelRequestedAt,
        status: chatTurns.status,
      })
      .from(chatTurns)
      .where(eq(chatTurns.id, turnId))
  ).at(0) ?? null;

const savedSearchCriteria = (
  workspaceId: SafeId<"workspace">,
): SavedSearchCriteria => ({
  version: 1,
  query: "agreement",
  workspaceIds: [workspaceId],
  types: ["document"],
  kinds: [],
  editedByUserIds: [],
  mimeTypes: [],
  sort: "relevance",
});

const outboundPreview = {
  kind: "email.send",
  from: { address: "sender@example.test" },
  to: [{ address: "recipient@example.test" }],
  cc: [],
  bcc: [],
  subject: "Agreement",
  bodyText: "Please review the agreement.",
  attachments: [],
  inReplyTo: null,
} satisfies OutboundActionPreview;
const outboundHash = outboundPreviewHash(outboundPreview);
let outboundReadB: SafeId<"outboundAction">;
let outboundConfirmB: SafeId<"outboundAction">;
let outboundDiscardB: SafeId<"outboundAction">;
// A second member of organization B targets these; each positive case then
// proves the denied attempt left the owner's action pending.
let outboundPeerReadB: SafeId<"outboundAction">;
let outboundPeerConfirmB: SafeId<"outboundAction">;
let outboundPeerDiscardB: SafeId<"outboundAction">;
const confirmOutboundAction = createConfirmOutboundActionHandler({
  "email.send": async () => Result.ok({ providerMessageId: "message-1" }),
});

// Desktop credential B is user A1 bound to organization B: a successful
// write lands in matter B1 under organization B and that user, nowhere else.
const expectDesktopEntryOwnedByB = async (entryId: string) => {
  const safeEntryId = toSafeId<"timeEntry">(entryId);
  const rows = await testDb
    .select({
      id: timeEntries.id,
      workspaceId: timeEntries.workspaceId,
      organizationId: timeEntries.organizationId,
      userId: timeEntries.userId,
    })
    .from(timeEntries)
    .where(eq(timeEntries.id, safeEntryId));
  expect(rows).toEqual([
    {
      id: safeEntryId,
      workspaceId: ids.wsB1,
      organizationId: ids.orgB,
      userId: ids.userA1,
    },
  ]);
};

const DESKTOP_DRAFT_PREFERENCE_B = "Organization B drafting preference";

// Grants and preference changes apply to the revision the caller last read.
const putDraftSettings = async (
  caller: (request: Request) => Promise<Response>,
  change:
    { type: "grant_consent" } | { type: "set_preference"; preference: string },
) => {
  const current = await caller(desktopRequest("/draft-settings"));
  expect(current.status).toBe(200);
  const { revision } = v.parse(
    desktopBillingDraftSettingsResponseSchema,
    await current.json(),
  );
  const response = await caller(
    desktopRequest("/draft-settings", { ...change, revision }),
  );
  expect(response.status).toBe(200);
};

const grantDraftConsent = async (
  caller: (request: Request) => Promise<Response>,
) => await putDraftSettings(caller, { type: "grant_consent" });

const saveOrganizationBDraftSettings = async (
  desktopB: (request: Request) => Promise<Response>,
) => {
  await grantDraftConsent(desktopB);
  await putDraftSettings(desktopB, {
    type: "set_preference",
    preference: DESKTOP_DRAFT_PREFERENCE_B,
  });
};

const desktopCredentialIsolationCases = (): IsolationCase[] => [
  {
    name: "desktop registry configuration organization name",
    runAAgainstB: async ({ desktopA }) =>
      await (
        await desktopA(desktopRequest("/registry", { type: "config" }))
      ).json(),
    runBPositive: async ({ desktopB }) =>
      await (
        await desktopB(desktopRequest("/registry", { type: "config" }))
      ).json(),
    expectDenied: (result) =>
      expect(result).toMatchObject({ organizationName: "Org A" }),
    expectPositive: (result) =>
      expect(result).toMatchObject({ organizationName: "Org B" }),
  },
  {
    name: "desktop registry saved format",
    runAAgainstB: async ({ desktopA }) =>
      await desktopA(
        desktopRequest("/registry", {
          type: "setDefaultFormat",
          registry: "ares",
          formatId: desktopFormatB,
        }),
      ),
    runBPositive: async ({ desktopB }) =>
      await desktopB(
        desktopRequest("/registry", {
          type: "setDefaultFormat",
          registry: "ares",
          formatId: desktopFormatB,
        }),
      ),
    expectDenied: (result) => expect(result).toMatchObject({ status: 404 }),
    expectPositive: (result) => expect(result).toMatchObject({ status: 200 }),
  },
  {
    name: "desktop feature access",
    runAAgainstB: async ({ desktopA }) => {
      await testDb
        .delete(featureEnrolments)
        .where(
          and(
            eq(featureEnrolments.organizationId, ids.orgA),
            eq(featureEnrolments.userId, ids.userA1),
            eq(featureEnrolments.featureId, "activity-timeline"),
          ),
        );
      try {
        const response = await desktopA(desktopRequest("/features"));
        expect(response.status).toBe(200);
        return await response.json();
      } finally {
        await testDb.insert(featureEnrolments).values({
          organizationId: ids.orgA,
          userId: ids.userA1,
          featureId: "activity-timeline",
        });
      }
    },
    runBPositive: async ({ desktopB }) => {
      const response = await desktopB(desktopRequest("/features"));
      expect(response.status).toBe(200);
      return await response.json();
    },
    expectDenied: (result) =>
      expect(result).toMatchObject({
        features: { "activity-timeline": { status: "hidden" } },
      }),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        features: { "activity-timeline": { status: "enabled" } },
      }),
  },
  // Candidates carry each matter's billing default for the reviewed day.
  ...[
    { name: "candidates", path: "/candidates?date=2026-10-07" },
    { name: "matters", path: "/matters" },
  ].map(({ name, path }): IsolationCase => ({
    name: `desktop ${name}`,
    runAAgainstB: async ({ desktopA }) => {
      const response = await desktopA(desktopRequest(path));
      expect(response.status).toBe(200);
      return await response.json();
    },
    runBPositive: async ({ desktopB }) => {
      const response = await desktopB(desktopRequest(path));
      expect(response.status).toBe(200);
      return await response.json();
    },
    expectDenied: (result, { ids: testIds }) => {
      // A sees its own matter, so an empty list cannot pass as isolation.
      const matters = recordField(result, "matters");
      expect(matters).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: testIds.wsA1 })]),
      );
      expect(matters).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: testIds.wsB1 })]),
      );
    },
    expectPositive: (result, { ids: testIds }) =>
      expect(result).toMatchObject({
        matters: expect.arrayContaining([
          expect.objectContaining({ id: testIds.wsB1 }),
        ]),
      }),
  })),
  {
    name: "desktop batch",
    runAAgainstB: async ({ desktopA, ids: testIds }) =>
      await desktopA(
        desktopRequest("/batch", {
          idempotencyKey: DESKTOP_CREATE_BATCH_KEY,
          entries: [{ matterId: testIds.wsB1, ...DESKTOP_ENTRY }],
        }),
      ),
    runBPositive: async ({ desktopB, ids: testIds }) => {
      const response = await desktopB(
        desktopRequest("/batch", {
          idempotencyKey: DESKTOP_CREATE_BATCH_KEY,
          entries: [{ matterId: testIds.wsB1, ...DESKTOP_ENTRY }],
        }),
      );
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      const entries = recordField(body, "entries");
      expect(Array.isArray(entries) ? entries : []).toHaveLength(1);
      for (const entry of Array.isArray(entries) ? entries : []) {
        await expectDesktopEntryOwnedByB(String(recordField(entry, "id")));
      }
      return body;
    },
    expectDenied: (result) => expect(result).toMatchObject({ status: 404 }),
    expectPositive: (result, { ids: testIds }) =>
      expect(recordField(result, "entries")).toEqual([
        expect.objectContaining({
          id: expect.any(String),
          matterId: testIds.wsB1,
        }),
      ]),
  },
  {
    name: "desktop batch status",
    runAAgainstB: async ({ desktopA }) => {
      const response = await desktopA(
        desktopRequest("/status", { idempotencyKey: DESKTOP_BATCH_KEY }),
      );
      expect(response.status).toBe(200);
      return await response.json();
    },
    runBPositive: async ({ desktopB }) => {
      const response = await desktopB(
        desktopRequest("/status", { idempotencyKey: DESKTOP_BATCH_KEY }),
      );
      expect(response.status).toBe(200);
      return await response.json();
    },
    expectDenied: (result) => expect(result).toEqual({ type: "cancelled" }),
    expectPositive: (result, { ids: testIds }) =>
      expect(result).toEqual({
        type: "committed",
        entries: [{ id: testIds.timeEntryB1, matterId: testIds.wsB1 }],
      }),
  },
  {
    // Consent and preference are kept per organization: the same user's
    // settings in B never answer a request bound to A.
    name: "desktop billing draft settings",
    runAAgainstB: async ({ desktopA, desktopB }) => {
      await saveOrganizationBDraftSettings(desktopB);
      const response = await desktopA(desktopRequest("/draft-settings"));
      expect(response.status).toBe(200);
      return await response.json();
    },
    runBPositive: async ({ desktopB }) => {
      await saveOrganizationBDraftSettings(desktopB);
      const response = await desktopB(desktopRequest("/draft-settings"));
      expect(response.status).toBe(200);
      return await response.json();
    },
    expectDenied: (result) =>
      expect(result).toEqual({
        revision: null,
        effectiveMode: "plain",
        consent: "revoked",
        preference: null,
      }),
    expectPositive: (result) =>
      expect(result).toEqual({
        revision: expect.any(String),
        effectiveMode: "plain",
        consent: "granted",
        preference: DESKTOP_DRAFT_PREFERENCE_B,
      }),
  },
  {
    // Drafting reads the selected matter before guidelines or the model, so
    // B's matter is refused to A, while B, with consent and no firm
    // guideline file bound, gets a plain description.
    name: "desktop billing drafts",
    runAAgainstB: async ({ desktopA, ids: testIds }) => {
      await grantDraftConsent(desktopA);
      const response = await desktopA(desktopDraftRequest(testIds.wsB1));
      expect(response.status).not.toBe(422);
      return { status: response.status, body: await response.json() };
    },
    runBPositive: async ({ desktopB, ids: testIds }) => {
      await grantDraftConsent(desktopB);
      const response = await desktopB(desktopDraftRequest(testIds.wsB1));
      expect(response.status).not.toBe(422);
      return { status: response.status, body: await response.json() };
    },
    expectDenied: (result) => {
      expect(result).toMatchObject({ status: 403 });
      expect(JSON.stringify(result)).toContain(
        "Selected matter is unavailable",
      );
    },
    expectPositive: (result) =>
      expect(result).toEqual({
        status: 200,
        body: {
          result: {
            mode: "plain",
            drafts: [
              {
                entryId: "entry_1",
                narrative: "Reviewed the agreement",
                narrativeLanguage: "en",
                matchedEarlierEntryIds: [],
              },
            ],
          },
          earlierEntries: [],
          codeNames: [],
        },
      }),
  },
  {
    name: "desktop single create",
    runAAgainstB: async ({ desktopA, ids: testIds }) =>
      await desktopA(desktopRequest(`/single/${testIds.wsB1}`, DESKTOP_ENTRY)),
    runBPositive: async ({ desktopB, ids: testIds }) => {
      const response = await desktopB(
        desktopRequest(`/single/${testIds.wsB1}`, DESKTOP_ENTRY),
      );
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      await expectDesktopEntryOwnedByB(String(recordField(body, "id")));
      return body;
    },
    expectDenied: (result) => expect(result).toMatchObject({ status: 404 }),
    expectPositive: (result) =>
      expect(result).toEqual({ id: expect.any(String) }),
  },
];

const isolationCases: IsolationCase[] = [
  {
    name: "outbound action read",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readOutboundAction, workspaceA, {
        params: { actionId: outboundReadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readOutboundAction, sameUserWorkspaceB, {
        params: { actionId: outboundReadB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => {
      expectRecordFieldEquals(result, "id", outboundReadB);
      expect(recordField(result, "preview")).toEqual(outboundPreview);
      expectRecordFieldEquals(result, "previewHash", outboundHash);
    },
  },
  {
    name: "outbound action confirm",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(confirmOutboundAction, workspaceA, {
        params: { actionId: outboundConfirmB },
        body: { previewHash: outboundHash },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(confirmOutboundAction, sameUserWorkspaceB, {
        params: { actionId: outboundConfirmB },
        body: { previewHash: outboundHash },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "status", "sent"),
  },
  {
    name: "outbound action discard",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(discardOutboundAction, workspaceA, {
        params: { actionId: outboundDiscardB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(discardOutboundAction, sameUserWorkspaceB, {
        params: { actionId: outboundDiscardB },
      }),
    expectDenied: (result) =>
      expect(recordField(result, "discarded")).toBe(false),
    expectPositive: (result) =>
      expect(recordField(result, "discarded")).toBe(true),
  },
  {
    name: "outbound action read by another member of the same organization",
    runAAgainstB: async ({ workspaceB }) =>
      await runHandler(readOutboundAction, workspaceB, {
        params: { actionId: outboundPeerReadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readOutboundAction, sameUserWorkspaceB, {
        params: { actionId: outboundPeerReadB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", outboundPeerReadB),
  },
  {
    name: "outbound action confirm by another member of the same organization",
    runAAgainstB: async ({ workspaceB }) =>
      await runHandler(confirmOutboundAction, workspaceB, {
        params: { actionId: outboundPeerConfirmB },
        body: { previewHash: outboundHash },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(confirmOutboundAction, sameUserWorkspaceB, {
        params: { actionId: outboundPeerConfirmB },
        body: { previewHash: outboundHash },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "status", "sent"),
  },
  {
    name: "outbound action discard by another member of the same organization",
    runAAgainstB: async ({ workspaceB }) =>
      await runHandler(discardOutboundAction, workspaceB, {
        params: { actionId: outboundPeerDiscardB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(discardOutboundAction, sameUserWorkspaceB, {
        params: { actionId: outboundPeerDiscardB },
      }),
    expectDenied: (result) =>
      expect(recordField(result, "discarded")).toBe(false),
    expectPositive: (result) =>
      expect(recordField(result, "discarded")).toBe(true),
  },
  {
    name: "pin selection across organizations",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readPinSync, workspaceA, {}),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readPinSync, sameUserWorkspaceB, {}),
    expectDenied: (result) => expect(result).toEqual({ envelope: null }),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        envelope: { ciphertext: Buffer.alloc(64, 42).toString("base64") },
      }),
  },
  {
    name: "pin selection across members",
    runAAgainstB: async ({ workspaceB }) =>
      await runHandler(readPinSync, workspaceB, {}),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readPinSync, sameUserWorkspaceB, {}),
    expectDenied: (result) => expect(result).toEqual({ envelope: null }),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        envelope: { ciphertext: Buffer.alloc(64, 42).toString("base64") },
      }),
  },
  ...desktopPresenceIsolationCases(),
  ...desktopCredentialIsolationCases(),
  ...readerAnswerIsolationCases(),
  ...chatFileDocumentIsolationCases(),
  ...chatMessageReachIsolationCases(),
  ...keptLinkIsolationCases(),
  templateFillIsolationCase(),
  ...dictationMatterIsolationCases(),
  ...chatCommentIsolationCases(),
  ...waitingCallInputIsolationCases(),
  ...notificationItemIsolationCases(),
  ...taskMuteIsolationCases(),
  {
    name: "user file content (redirect)",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readUserFileContent, workspaceA, {
        params: { fileId: testIds.userFileWorkspaceB1UserA1 },
        query: { delivery: LINK_DELIVERY.redirect },
      }),
    runBPositive: async ({ ids: testIds, sameUserWorkspaceB }) =>
      await runHandler(readUserFileContent, sameUserWorkspaceB, {
        params: { fileId: testIds.userFileWorkspaceB1UserA1 },
        query: { delivery: LINK_DELIVERY.redirect },
      }),
    expectDenied: expectStatus(404),
    expectPositive: expectStatus(302),
  },
  {
    name: "user file content (link)",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readUserFileContent, workspaceA, {
        params: { fileId: testIds.userFileWorkspaceB1UserA1 },
        query: { delivery: LINK_DELIVERY.link },
      }),
    runBPositive: async ({ ids: testIds, sameUserWorkspaceB }) =>
      await runHandler(readUserFileContent, sameUserWorkspaceB, {
        params: { fileId: testIds.userFileWorkspaceB1UserA1 },
        query: { delivery: LINK_DELIVERY.link },
      }),
    expectDenied: expectStatus(404),
    expectPositive: expectUserFileLink,
  },
  {
    name: "user file thumbnail (redirect)",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readUserFileThumbnail, workspaceA, {
        params: { fileId: testIds.userFileWorkspaceB1UserA1 },
        query: { delivery: LINK_DELIVERY.redirect },
      }),
    runBPositive: async ({ ids: testIds, sameUserWorkspaceB }) =>
      await runHandler(readUserFileThumbnail, sameUserWorkspaceB, {
        params: { fileId: testIds.userFileWorkspaceB1UserA1 },
        query: { delivery: LINK_DELIVERY.redirect },
      }),
    expectDenied: expectStatus(404),
    expectPositive: expectStatus(302),
  },
  {
    name: "user file thumbnail (link)",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readUserFileThumbnail, workspaceA, {
        params: { fileId: testIds.userFileWorkspaceB1UserA1 },
        query: { delivery: LINK_DELIVERY.link },
      }),
    runBPositive: async ({ ids: testIds, sameUserWorkspaceB }) =>
      await runHandler(readUserFileThumbnail, sameUserWorkspaceB, {
        params: { fileId: testIds.userFileWorkspaceB1UserA1 },
        query: { delivery: LINK_DELIVERY.link },
      }),
    expectDenied: expectStatus(404),
    expectPositive: expectUserFileLink,
  },
  {
    name: "entity read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readEntityById, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          entityId: testIds.entityB1,
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readEntityById, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          entityId: testIds.entityB1,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "entityId", testIds.entityB1),
  },
  {
    name: "entity version list",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readVersions, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          entityId: testIds.entityB1,
        },
        query: {},
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readVersions, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          entityId: testIds.entityB1,
        },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) => {
      expectRecordFieldEquals(result, "entityId", testIds.entityB1);
      expectVersionsContainId(result, testIds.entityVersionB1);
    },
  },
  {
    name: "entity version read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readVersionById, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          entityId: testIds.entityB1,
          versionId: testIds.entityVersionB1,
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readVersionById, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          entityId: testIds.entityB1,
          versionId: testIds.entityVersionB1,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "id", testIds.entityVersionB1),
  },
  {
    name: "document version comparison",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(compareDocumentVersions, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          documentId: testIds.entityB1,
        },
        body: {
          filePropertyId: testIds.filePropertyB1,
          selection: {
            type: "versions",
            baseVersionId: testIds.entityVersionB1,
            targetVersionIds: [compareTargetVersionB],
          },
          mode: "strict",
          granularity: "word",
          baseTrackedChanges: "keep",
          targetTrackedChanges: "keep",
          output: { type: "version" },
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(compareDocumentVersions, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          documentId: testIds.entityB1,
        },
        body: {
          filePropertyId: testIds.filePropertyB1,
          selection: {
            type: "versions",
            baseVersionId: testIds.entityVersionB1,
            targetVersionIds: [compareTargetVersionB],
          },
          mode: "strict",
          granularity: "word",
          baseTrackedChanges: "keep",
          targetTrackedChanges: "keep",
          output: { type: "version" },
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => {
      expect(result).toMatchObject({
        results: [
          {
            status: "created",
            targetVersionId: compareTargetVersionB,
            redlineVersionId: compareRedlineVersionB,
          },
        ],
      });
    },
  },
  {
    name: "file field download metadata",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readFileHandler, workspaceA, {
        scopedDb: driverScopedDb(workspaceA.scopedDb),
        fieldId: testIds.fieldB1,
        organizationId: testIds.orgA,
        workspaceId: testIds.wsA1,
        purpose: "download",
        recordAuditEvent: noopAuditRecorder,
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readFileHandler, workspaceB, {
        scopedDb: driverScopedDb(workspaceB.scopedDb),
        fieldId: testIds.fieldB1,
        organizationId: testIds.orgB,
        workspaceId: testIds.wsB1,
        purpose: "download",
        recordAuditEvent: noopAuditRecorder,
      }),
    expectDenied: expectStatus(404),
    expectPositive: expectStatus(400),
  },
  {
    name: "email preview file lookup",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readEmailHtmlPreviewHandler, workspaceA, {
        scopedDb: driverScopedDb(workspaceA.scopedDb),
        fieldId: testIds.fieldB1,
        organizationId: testIds.orgA,
        workspaceId: testIds.wsA1,
        recordAuditEvent: noopAuditRecorder,
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readEmailHtmlPreviewHandler, workspaceB, {
        scopedDb: driverScopedDb(workspaceB.scopedDb),
        fieldId: testIds.fieldB1,
        organizationId: testIds.orgB,
        workspaceId: testIds.wsB1,
        recordAuditEvent: noopAuditRecorder,
      }),
    expectDenied: expectStatus(404),
    // The shared isolation fixture has a text field. A same-workspace lookup
    // reaches the MIME boundary and is rejected before any object read.
    expectPositive: expectStatus(400),
  },
  {
    name: "docx suggestions list",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(listDocxSuggestions, workspaceA, {
        params: { workspaceId: testIds.wsA1, entityId: testIds.entityB1 },
        query: { limit: 100 },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(listDocxSuggestions, workspaceB, {
        params: { workspaceId: testIds.wsB1, entityId: testIds.entityB1 },
        query: { limit: 100 },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectPageContainsId(result, testIds.docxSuggestionB1),
  },
  {
    name: "docx suggestion resolve",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(resolveDocxSuggestion, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          entityId: testIds.entityB1,
          suggestionId: testIds.docxSuggestionB1,
        },
        body: { status: "rejected" },
      }),
    runBPositive: rejectDocxSuggestionB,
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toEqual({ updated: true, ownDraftText: "none" }),
  },
  {
    name: "docx suggestion revert",
    arrange: async (context) =>
      expect(await rejectDocxSuggestionB(context)).toEqual({
        updated: true,
        ownDraftText: "none",
      }),
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(revertDocxSuggestion, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          entityId: testIds.entityB1,
          suggestionId: testIds.docxSuggestionB1,
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(revertDocxSuggestion, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          entityId: testIds.entityB1,
          suggestionId: testIds.docxSuggestionB1,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => expect(result).toEqual({ updated: true }),
  },
  {
    name: "document review source list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listDocumentReviewSources, workspaceA, {
        query: { limit: 50 },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listDocumentReviewSources, workspaceB, {
        query: { limit: 50 },
      }),
    expectDenied: (result, { ids: testIds }) =>
      expectSourcePageExcludesEntityId(result, testIds.entityB1),
    expectPositive: (result, { ids: testIds }) =>
      expectSourcePageContainsEntityId(result, testIds.entityB1),
  },
  {
    name: "bilingual translation run read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readBilingualRun, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          runId: testIds.bilingualRunB1,
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readBilingualRun, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          runId: testIds.bilingualRunB1,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectTranslationRunIdEquals(result, testIds.bilingualRunB1),
  },
  {
    name: "document translation run read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readDocumentTranslationRun, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          runId: documentTranslationRunB,
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readDocumentTranslationRun, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          runId: documentTranslationRunB,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectTranslationRunIdEquals(result, documentTranslationRunB),
  },
  {
    name: "recording transcription run read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readRecordingTranscriptionRun, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          runId: recordingTranscriptionRunB,
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readRecordingTranscriptionRun, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          runId: recordingTranscriptionRunB,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectTranslationRunIdEquals(result, recordingTranscriptionRunB),
  },
  {
    name: "credit note create against another tenant original",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(createInvoice, workspaceA, {
        params: { workspaceId: testIds.wsA1 },
        body: {
          documentType: "credit_note",
          originalInvoiceId: creditOriginalB,
          invoiceDate: "2026-09-29",
          currency: "USD",
          timeEntryIds: [],
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(createInvoice, workspaceB, {
        params: { workspaceId: testIds.wsB1 },
        body: {
          documentType: "credit_note",
          originalInvoiceId: creditOriginalB,
          invoiceDate: "2026-09-29",
          currency: "USD",
          timeEntryIds: [],
        },
      }),
    expectDenied: expectStatus(422),
    expectPositive: (result) => {
      expect(getStatusCode(result)).toBeNull();
      expect(result).toMatchObject({ id: expect.any(String) });
    },
  },
  {
    name: "client invoice prefill",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(prefillClientInvoice, workspaceA, {
        params: { clientId: testIds.contactB },
        query: {},
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(prefillClientInvoice, workspaceB, {
        params: { clientId: testIds.contactB },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expect(result).toMatchObject({
        clientId: testIds.contactB,
        matters: [expect.objectContaining({ workspaceId: testIds.wsB1 })],
      }),
  },
  {
    name: "client invoice create",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(createClientInvoice, workspaceA, {
        params: { clientId: testIds.contactB },
        body: {
          invoiceDate: "2026-10-15",
          currency: "USD",
          matters: [
            {
              workspaceId: testIds.wsB1,
              timeEntryIds: [clientInvoiceEntryB],
              expenseIds: [],
            },
          ],
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(createClientInvoice, workspaceB, {
        params: { clientId: testIds.contactB },
        body: {
          invoiceDate: "2026-10-15",
          currency: "USD",
          matters: [
            {
              workspaceId: testIds.wsB1,
              timeEntryIds: [clientInvoiceEntryB],
              expenseIds: [],
            },
          ],
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expect(result).toMatchObject({
        id: expect.any(String),
        workspaceId: testIds.wsB1,
        entryCount: 1,
        totalAmount: 200,
      }),
  },
  {
    name: "monthly invoice report",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(monthlyInvoiceReport, workspaceA, {
        query: { month: "2026-09", basis: "issue" },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(monthlyInvoiceReport, workspaceB, {
        query: { month: "2026-09", basis: "issue" },
      }),
    expectDenied: (result) => expect(result).toMatchObject({ groups: [] }),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        groups: [
          { sellerId: sellerProfileB, documents: [{ id: creditOriginalB }] },
        ],
      }),
  },
  {
    name: "invoice read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readInvoiceById, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          invoiceId: testIds.invoiceB1,
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readInvoiceById, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          invoiceId: testIds.invoiceB1,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "id", testIds.invoiceB1),
  },
  {
    // Line writes lock the invoice inside the caller's own workspace, so
    // another tenant's invoice id reads as missing rather than editable.
    name: "invoice line create",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(createInvoiceLine, workspaceA, {
        params: { workspaceId: testIds.wsA1, invoiceId: testIds.invoiceB1 },
        body: manualInvoiceLineBody,
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(createInvoiceLine, workspaceB, {
        params: { workspaceId: testIds.wsB1, invoiceId: testIds.invoiceB1 },
        body: manualInvoiceLineBody,
      }),
    expectDenied: expectStatus(409),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        id: expect.any(String),
        totals: { vatAmountMinor: 0 },
      }),
  },
  {
    name: "invoice line update",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(updateInvoiceLine, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          invoiceId: testIds.invoiceB1,
          lineId: invoiceLineB,
        },
        body: { description: "Renamed" },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(updateInvoiceLine, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          invoiceId: testIds.invoiceB1,
          lineId: invoiceLineB,
        },
        body: { description: "Renamed" },
      }),
    expectDenied: expectStatus(409),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", invoiceLineB),
  },
  {
    name: "seller profile read by id",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getSellerProfile, workspaceA, {
        params: { sellerProfileId: sellerProfileB },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(getSellerProfile, workspaceB, {
        params: { sellerProfileId: sellerProfileB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", sellerProfileB),
  },
  {
    name: "seller profile update",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(updateSellerProfile, workspaceA, {
        params: { sellerProfileId: sellerProfileB },
        body: { city: "Dresden" },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(updateSellerProfile, workspaceB, {
        params: { sellerProfileId: sellerProfileB },
        body: { city: "Dresden" },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", sellerProfileB),
  },
  {
    name: "seller profile list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listSellerProfiles, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listSellerProfiles, workspaceB, { query: {} }),
    expectDenied: (result) => expectPageExcludesId(result, sellerProfileB),
    expectPositive: (result) => expectPageContainsId(result, sellerProfileB),
  },
  {
    name: "number series read by id",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getNumberSeries, workspaceA, {
        params: { numberSeriesId: numberSeriesB },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(getNumberSeries, workspaceB, {
        params: { numberSeriesId: numberSeriesB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", numberSeriesB),
  },
  {
    name: "number series list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listNumberSeries, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listNumberSeries, workspaceB, { query: {} }),
    expectDenied: (result) => expectPageExcludesId(result, numberSeriesB),
    expectPositive: (result) => expectPageContainsId(result, numberSeriesB),
  },
  {
    name: "VAT rate list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listVatRates, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listVatRates, workspaceB, { query: {} }),
    expectDenied: (result) => expectPageExcludesId(result, vatRateB),
    expectPositive: (result) => expectPageContainsId(result, vatRateB),
  },
  {
    name: "VAT rate update",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(updateVatRate, workspaceA, {
        params: { vatRateId: vatRateB },
        body: { name: "Updated VAT rate B" },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(updateVatRate, workspaceB, {
        params: { vatRateId: vatRateB },
        body: { name: "Updated VAT rate B" },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => expectRecordFieldEquals(result, "id", vatRateB),
  },
  {
    name: "organization data export list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listDataExports, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await asOrganizationBAdmin(
        async () =>
          await runHandler(listDataExports, workspaceB, { query: {} }),
      ),
    expectDenied: (result) => expectPageExcludesId(result, dataExportB),
    expectPositive: (result) => expectPageContainsId(result, dataExportB),
  },
  {
    name: "organization data export read by id",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readDataExport, workspaceA, {
        params: { exportId: dataExportB },
      }),
    runBPositive: async ({ workspaceB }) =>
      await asOrganizationBAdmin(
        async () =>
          await runHandler(readDataExport, workspaceB, {
            params: { exportId: dataExportB },
          }),
      ),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", dataExportB),
  },
  {
    name: "VAT rate preset applies only to the active organization",
    runAAgainstB: async ({ ids: testIds, workspaceA }) => {
      const otherBefore = await countCzechPresetRates(testIds.orgB);
      const result = await runHandler(applyVatRatePreset, workspaceA, {
        body: { country: "CZ" },
      });
      return {
        added: recordField(result, "added"),
        activeRows: await countCzechPresetRates(testIds.orgA),
        otherUnchanged:
          (await countCzechPresetRates(testIds.orgB)) === otherBefore,
      };
    },
    runBPositive: async ({ ids: testIds, workspaceB }) => {
      const result = await runHandler(applyVatRatePreset, workspaceB, {
        body: { country: "CZ" },
      });
      return {
        added: recordField(result, "added"),
        activeRows: await countCzechPresetRates(testIds.orgB),
      };
    },
    expectDenied: (outcome) =>
      expect(outcome).toEqual({
        added: 5,
        activeRows: 5,
        otherUnchanged: true,
      }),
    expectPositive: (outcome) =>
      expect(outcome).toEqual({ added: 5, activeRows: 5 }),
  },
  {
    name: "time entry read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readTimeEntryById, workspaceA, {
        params: {
          workspaceId: testIds.wsA1,
          id: testIds.timeEntryB1,
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readTimeEntryById, workspaceB, {
        params: {
          workspaceId: testIds.wsB1,
          id: testIds.timeEntryB1,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "id", testIds.timeEntryB1),
  },
  {
    name: "time timers across organizations",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listMyTimeTimers, workspaceA, { query: {} }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listMyTimeTimers, sameUserWorkspaceB, { query: {} }),
    expectDenied: (result) => expectPageExcludesId(result, timeTimerB),
    expectPositive: (result) => expectPageContainsId(result, timeTimerB),
  },
  {
    name: "time timers (same organization, other owner)",
    runAAgainstB: async ({ workspaceB }) =>
      await runHandler(listMyTimeTimers, workspaceB, { query: {} }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listMyTimeTimers, sameUserWorkspaceB, { query: {} }),
    expectDenied: (result) => expectPageExcludesId(result, timeTimerB),
    expectPositive: (result) => expectPageContainsId(result, timeTimerB),
  },
  {
    name: "admin-role timer listing across organizations",
    runAAgainstB: async ({ ids: testIds }) =>
      await runHandler(
        listAdminTimers,
        createWorkspaceContext({
          activeWorkspaceIds: [testIds.wsA1],
          organizationId: testIds.orgA,
          userId: testIds.userAdmin,
          workspaceId: testIds.wsA1,
        }),
        { query: {}, memberRole: sessionMemberRole("admin") },
      ),
    runBPositive: async ({ ids: testIds }) =>
      await runHandler(
        listAdminTimers,
        createWorkspaceContext({
          activeWorkspaceIds: [testIds.wsB1],
          organizationId: testIds.orgB,
          userId: testIds.userAdmin,
          workspaceId: testIds.wsB1,
        }),
        { query: {}, memberRole: sessionMemberRole("admin") },
      ),
    expectDenied: (result) => expectPageExcludesId(result, adminTimeTimerB),
    expectPositive: (result) => expectPageContainsId(result, adminTimeTimerB),
  },
  {
    name: "admin-role timer stop across organizations",
    runAAgainstB: async ({ ids: testIds }) =>
      await runHandler(
        stopAdminTimer,
        createWorkspaceContext({
          activeWorkspaceIds: [testIds.wsA1],
          organizationId: testIds.orgA,
          userId: testIds.userAdmin,
          workspaceId: testIds.wsA1,
        }),
        {
          params: { id: stopTimeTimerB },
          body: {},
          memberRole: sessionMemberRole("admin"),
        },
      ),
    runBPositive: async ({ ids: testIds }) =>
      await runHandler(
        stopAdminTimer,
        createWorkspaceContext({
          activeWorkspaceIds: [testIds.wsB1],
          organizationId: testIds.orgB,
          userId: testIds.userAdmin,
          workspaceId: testIds.wsB1,
        }),
        {
          params: { id: stopTimeTimerB },
          body: {},
          memberRole: sessionMemberRole("admin"),
        },
      ),
    expectDenied: expectStatus(404),
    expectPositive: (result) => {
      expect(getStatusCode(result)).toBeNull();
      expect(result).toHaveProperty("id");
    },
  },
  {
    name: "matter billing arrangement read",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(getBillingArrangement, workspaceA, {
        workspaceId: testIds.wsB1,
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(getBillingArrangement, workspaceB, {}),
    expectDenied: (result) => expect(result).toEqual({ arrangement: null }),
    expectPositive: (result) => {
      expect(getStatusCode(result)).toBeNull();
      expect(result).toMatchObject({
        arrangement: { mode: "hourly", currency: "USD" },
      });
    },
  },
  {
    name: "rate table entries list",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readRateEntries, workspaceA, {
        params: { workspaceId: testIds.wsA1, rateTableId: testIds.rateTableB1 },
        query: { limit: 25 },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readRateEntries, workspaceB, {
        params: { workspaceId: testIds.wsB1, rateTableId: testIds.rateTableB1 },
        query: { limit: 25 },
      }),
    expectDenied: expectEmptyPage,
    expectPositive: (result, { ids: testIds }) =>
      expectPageContainsId(result, testIds.rateEntryB1),
  },
  {
    name: "expenses filtered by matter id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readExpenses, workspaceA, {
        query: { limit: 25, matterId: testIds.entityB1 },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readExpenses, workspaceB, {
        query: { limit: 25, matterId: testIds.entityB1 },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectPageContainsId(result, testIds.expenseB1),
  },
  {
    name: "billing code list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readBillingCodes, workspaceA, {
        query: { limit: 100 },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(readBillingCodes, workspaceB, {
        query: { limit: 100 },
      }),
    expectDenied: (result, { ids: testIds }) =>
      expectPageExcludesId(result, testIds.billingCodeB1),
    expectPositive: (result, { ids: testIds }) =>
      expectPageContainsId(result, testIds.billingCodeB1),
  },
  {
    name: "legal list list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listLegalLists, workspaceA, {
        featureAccessSnapshot: legalListAccess(workspaceA),
        query: { limit: 100 },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listLegalLists, workspaceB, {
        featureAccessSnapshot: legalListAccess(workspaceB),
        query: { limit: 100 },
      }),
    expectDenied: (result) => expectPageExcludesId(result, legalListB),
    expectPositive: (result) => expectPageContainsId(result, legalListB),
  },
  {
    name: "conflict check list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listConflictChecks, workspaceA, {
        featureAccessSnapshot: grantedConflictCheckSnapshot({
          organizationId: workspaceA.session.activeOrganizationId,
          userId: workspaceA.user.id,
        }),
        query: { limit: 100 },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listConflictChecks, workspaceB, {
        featureAccessSnapshot: grantedConflictCheckSnapshot({
          organizationId: workspaceB.session.activeOrganizationId,
          userId: workspaceB.user.id,
        }),
        query: { limit: 100 },
      }),
    expectDenied: (result) => expectPageExcludesId(result, conflictCheckB),
    expectPositive: (result) => expectPageContainsId(result, conflictCheckB),
  },
  {
    name: "saved search list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listSavedSearches, workspaceA, {
        query: { limit: 100 },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listSavedSearches, workspaceB, {
        query: { limit: 100 },
      }),
    expectDenied: (result) => expectPageExcludesId(result, savedSearchB),
    expectPositive: (result) => expectPageContainsId(result, savedSearchB),
  },
  {
    name: "saved time narrative list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listSavedTimeNarratives, workspaceA, {
        query: { limit: 100 },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listSavedTimeNarratives, sameUserWorkspaceB, {
        query: { limit: 100 },
      }),
    expectDenied: (result) => expectPageExcludesId(result, savedTimeNarrativeB),
    expectPositive: (result) =>
      expectPageContainsId(result, savedTimeNarrativeB),
  },
  {
    // The same person in another firm: their history there never shows here.
    name: "search history list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listSearchHistory, workspaceA, {
        query: { limit: 100 },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listSearchHistory, sameUserWorkspaceB, {
        query: { limit: 100 },
      }),
    expectDenied: (result) => expectPageExcludesId(result, searchHistoryEntryB),
    expectPositive: (result) =>
      expectPageContainsId(result, searchHistoryEntryB),
  },
  {
    name: "personal cross-matter view list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listEntityViews, workspaceA, {}),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listEntityViews, workspaceB, {}),
    expectDenied: (result) => expectPageExcludesId(result, entityViewB),
    expectPositive: (result) => expectPageContainsId(result, entityViewB),
  },
  {
    // A shared mark belongs to the organization that made it: a reader in
    // another firm opens the same public decision and must see none of it.
    name: "legal reader annotation list",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(listReaderAnnotations, workspaceA, {
        query: {
          limit: 100,
          targetId: testIds.caseLawDecisionB,
          targetType: "decision",
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(listReaderAnnotations, workspaceB, {
        query: {
          limit: 100,
          targetId: testIds.caseLawDecisionB,
          targetType: "decision",
        },
      }),
    expectDenied: (result) => expectPageExcludesId(result, readerAnnotationB),
    expectPositive: (result) => expectPageContainsId(result, readerAnnotationB),
  },
  {
    // Answer cells are the organization's. Asking about a decision another
    // organization has answered returns nothing: the cells are keyed by that
    // organization's own question columns.
    name: "case-law research answers lookup",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(lookupResearchAnswers, workspaceA, {
        body: { decisionIds: [testIds.caseLawDecisionB] },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(lookupResearchAnswers, workspaceB, {
        body: { decisionIds: [testIds.caseLawDecisionB] },
      }),
    expectDenied: (result) => {
      expect(result).toMatchObject({ items: [] });
    },
    expectPositive: (result) => {
      expect(result).toMatchObject({
        items: [{ columnId: researchColumnB, state: "answered" }],
      });
    },
  },
  {
    // Firm-scope memory reads org-wide for any chat-capable member, so the
    // organization boundary is the only thing keeping firm B's memory out
    // of firm A's prompt context. Probe it directly.
    name: "memory list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listMemories, workspaceA, {
        featureAccessSnapshot: memoryAccess(workspaceA),
        query: { scope: "organization", status: "active", limit: 100 },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listMemories, workspaceB, {
        featureAccessSnapshot: memoryAccess(workspaceB),
        query: { scope: "organization", status: "active", limit: 100 },
      }),
    expectDenied: (result, { ids: testIds }) =>
      expectPageExcludesId(result, testIds.aiMemoryFirmB),
    expectPositive: (result, { ids: testIds }) =>
      expectPageContainsId(result, testIds.aiMemoryFirmB),
  },
  {
    // Both probes need a live firm administrator for the in-transaction
    // authority check. `pinned: false` reaches the locked row without writing.
    name: "memory update",
    runAAgainstB: async ({ ids: testIds }) => {
      const context = createWorkspaceContext({
        activeWorkspaceIds: [testIds.wsA1],
        organizationId: testIds.orgA,
        userId: testIds.userAdmin,
        workspaceId: testIds.wsA1,
      });
      return await runHandler(updateMemory, context, {
        featureAccessSnapshot: memoryAccess(context),
        memberRole: sessionMemberRole("owner"),
        params: { memoryId: testIds.aiMemoryFirmB },
        body: { pinned: false },
      });
    },
    runBPositive: async ({ ids: testIds }) => {
      const context = createWorkspaceContext({
        activeWorkspaceIds: [testIds.wsB1],
        organizationId: testIds.orgB,
        userId: testIds.userAdmin,
        workspaceId: testIds.wsB1,
      });
      return await runHandler(updateMemory, context, {
        featureAccessSnapshot: memoryAccess(context),
        memberRole: sessionMemberRole("admin"),
        params: { memoryId: testIds.aiMemoryFirmB },
        body: { pinned: false },
      });
    },
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "id", testIds.aiMemoryFirmB),
  },
  {
    name: "memory delete",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(deleteMemory, workspaceA, {
        featureAccessSnapshot: memoryAccess(workspaceA),
        params: { memoryId: testIds.aiMemoryDeleteB },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(deleteMemory, workspaceB, {
        featureAccessSnapshot: memoryAccess(workspaceB),
        params: { memoryId: testIds.aiMemoryDeleteB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expect(result).toEqual({ id: testIds.aiMemoryDeleteB }),
  },
  {
    name: "organization contact read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readContactById, workspaceA, {
        params: { contactId: testIds.contactB },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readContactById, workspaceB, {
        params: { contactId: testIds.contactB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "id", testIds.contactB),
  },
  {
    name: "organization template read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(getTemplate, workspaceA, {
        params: { templateId: testIds.templateB },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) => {
      const store = startFakeS3();
      try {
        store.put(env.S3_BUCKET, `${testIds.orgB}/test/b.docx`, "template");
        return await runHandler(getTemplate, workspaceB, {
          params: { templateId: testIds.templateB },
        });
      } finally {
        store.stop();
      }
    },
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "id", testIds.templateB),
  },
  {
    name: "inbox signals",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listSignals, workspaceA, { query: { limit: 100 } }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listSignals, workspaceB, { query: { limit: 100 } }),
    expectDenied: (result) => {
      expectPageExcludesField(result, "id", visibleSignalB);
      // The unscoped (triage) row is the riskiest path: it carries no
      // workspace to filter on, so only the org boundary keeps it out.
      expectPageExcludesField(result, "id", foreignSignalB);
    },
    expectPositive: (result) => {
      expectPageContainsField(result, "id", visibleSignalB);
      expectPageContainsField(result, "id", foreignSignalB);
    },
  },
  {
    name: "inbox of one person",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listInbox, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listInbox, workspaceB, { query: {} }),
    expectDenied: (result) => {
      expectPageExcludesField(result, "id", visibleSignalB);
      expectPageExcludesField(result, "id", foreignSignalB);
    },
    expectPositive: (result) => {
      expectPageContainsField(result, "id", visibleSignalB);
      expectPageContainsField(result, "id", foreignSignalB);
    },
  },
  {
    name: "task read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readTaskById, workspaceA, {
        params: { workspaceId: testIds.wsA1, taskId: workObligationEntityB },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readTaskById, workspaceB, {
        params: { workspaceId: testIds.wsB1, taskId: workObligationEntityB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", workObligationEntityB),
  },
  {
    name: "governed work queue",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(listMyWork, workspaceA, {
        user: { id: testIds.userB1, email: "user-b@example.test" },
        query: { queue: "to_acknowledge", limit: 100, asOf: "2026-08-24" },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listMyWork, workspaceB, {
        query: { queue: "to_acknowledge", limit: 100, asOf: "2026-08-24" },
      }),
    expectDenied: (result) =>
      expectPageExcludesField(result, "entityId", workObligationEntityB),
    expectPositive: (result) =>
      expectPageContainsField(result, "entityId", workObligationEntityB),
  },
  {
    // A notification is addressed to one person in one organization. Reading
    // it as workspace A (user A1, org A) must return nothing, even though the
    // row belongs to a real account this fixture also knows.
    name: "notifications",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listNotifications, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listNotifications, workspaceB, { query: {} }),
    expectDenied: (result) =>
      expectPageExcludesField(result, "id", notificationB),
    expectPositive: (result) =>
      expectPageContainsField(result, "id", notificationB),
  },
  {
    // The case above changes the person AND the firm at once, so a handler
    // that filtered on organization alone would still pass it. This one holds
    // the firm fixed: user A1 working in organization B must not see a row
    // addressed to user B1, which isolates the recipient predicate.
    name: "notifications (same organization, other recipient)",
    runAAgainstB: async ({ sameUserWorkspaceB }) =>
      await runHandler(listNotifications, sameUserWorkspaceB, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listNotifications, workspaceB, { query: {} }),
    expectDenied: (result) =>
      expectPageExcludesField(result, "id", notificationB),
    expectPositive: (result) =>
      expectPageContainsField(result, "id", notificationB),
  },
  {
    // Same organization, other recipient: only the recipient predicate stands
    // between user A1 and user B1's notification.
    name: "notification mark read",
    runAAgainstB: async ({ sameUserWorkspaceB }) =>
      await runHandler(markNotificationRead, sameUserWorkspaceB, {
        params: { notificationId: notificationB },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(markNotificationRead, workspaceB, {
        params: { notificationId: notificationB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => expect(result).toEqual({ unreadCount: 0 }),
  },
  {
    name: "active chat run list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listActiveChatRuns, workspaceA, { query: {} }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listActiveChatRuns, sameUserWorkspaceB, { query: {} }),
    expectDenied: (result) =>
      expect(activeChatRunThreadIds(result)).not.toContain(chatTurnThreadB),
    expectPositive: (result) =>
      expect(activeChatRunThreadIds(result)).toContain(chatTurnThreadB),
  },
  {
    name: "chat thread list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listChatThreads, workspaceA, { query: {} }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listChatThreads, sameUserWorkspaceB, { query: {} }),
    expectDenied: (result) =>
      expect(globalChatThreadIds(result)).not.toContain(chatThreadB),
    expectPositive: (result) =>
      expect(globalChatThreadIds(result)).toContain(chatThreadB),
  },
  {
    name: "chat thread list filtered by matter",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listChatThreads, workspaceA, {
        query: { workspaceId: ids.wsB1 },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listChatThreads, sameUserWorkspaceB, {
        query: { workspaceId: ids.wsB1 },
      }),
    expectDenied: (result) => {
      expectStatus(404)(result);
      expect(JSON.stringify(result)).not.toContain(chatMatterThreadB);
    },
    expectPositive: (result) =>
      expect(matterChatThreadIds(result)).toEqual([chatMatterThreadB]),
  },
  {
    name: "chat decision conversation lookup",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getDecisionChatThread, workspaceA, {
        params: { decisionId: chatDecisionB },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(getDecisionChatThread, sameUserWorkspaceB, {
        params: { decisionId: chatDecisionB },
        query: {},
      }),
    expectDenied: (result) => expect(result).toEqual({ threadId: null }),
    expectPositive: (result) =>
      expect(result).toEqual({ threadId: chatDecisionThreadB }),
  },
  {
    name: "chat messages list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listChatMessages, workspaceA, {
        params: { threadId: chatThreadB },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listChatMessages, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(chatMessageIds(result)).toEqual([
        chatUserMessageB,
        chatAssistantMessageB,
      ]),
  },
  {
    name: "chat message revision list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listChatMessageRevisions, workspaceA, {
        params: { threadId: chatThreadB, messageId: chatAssistantMessageB },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listChatMessageRevisions, sameUserWorkspaceB, {
        params: { threadId: chatThreadB, messageId: chatAssistantMessageB },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => expect(result).toMatchObject({ items: [] }),
  },
  {
    name: "chat message rewrite read",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getChatMessageRewrite, workspaceA, {
        params: {
          threadId: chatThreadB,
          messageId: chatUserMessageB,
          rewriteId: chatMessageRewriteB,
        },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(getChatMessageRewrite, sameUserWorkspaceB, {
        params: {
          threadId: chatThreadB,
          messageId: chatUserMessageB,
          rewriteId: chatMessageRewriteB,
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        rewriteId: chatMessageRewriteB,
        replaced: { message: { id: chatUserMessageB } },
        removed: [],
      }),
  },
  {
    name: "chat message current read",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getChatMessage, workspaceA, {
        params: { threadId: chatThreadB, messageId: chatAssistantMessageB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(getChatMessage, sameUserWorkspaceB, {
        params: { threadId: chatThreadB, messageId: chatAssistantMessageB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        id: chatAssistantMessageB,
        revision: 0,
        edited: false,
      }),
  },
  {
    name: "chat message generated files zip download",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(downloadMessageFilesZip, workspaceA, {
        params: {
          threadId: chatTurnThreadB,
          messageId: chatFilesZipMessageB,
        },
        recordAuditEvent: createAuditRecorder({
          organizationId: workspaceA.session.activeOrganizationId,
          workspaceId: null,
          userId: workspaceA.user.id,
          request: new Request("https://example.test/security/files-zip"),
          server: null,
        }),
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(downloadMessageFilesZip, sameUserWorkspaceB, {
        params: {
          threadId: chatTurnThreadB,
          messageId: chatFilesZipMessageB,
        },
        recordAuditEvent: createAuditRecorder({
          organizationId: sameUserWorkspaceB.session.activeOrganizationId,
          workspaceId: null,
          userId: sameUserWorkspaceB.user.id,
          request: new Request("https://example.test/security/files-zip"),
          server: null,
        }),
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => {
      expect(result).toBeInstanceOf(Response);
      if (result instanceof Response) {
        expect(result.status).toBe(200);
        expect(result.headers.get("content-type")).toBe("application/zip");
      }
    },
  },
  {
    name: "chat message span edit",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(proposeChatMessageSpanEdit, workspaceA, {
        params: { threadId: chatThreadB, messageId: chatAssistantMessageB },
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfig: chatOrgAIConfig,
        }),
        body: {
          baseRevision: 0,
          start: 0,
          end: 4,
          selectedTextHash: sha256Hex("Here"),
          instruction: "Make it clearer",
        },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(proposeChatMessageSpanEdit, sameUserWorkspaceB, {
        params: { threadId: chatThreadB, messageId: chatAssistantMessageB },
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfig: chatOrgAIConfig,
        }),
        body: {
          baseRevision: 0,
          start: 0,
          end: 4,
          selectedTextHash: sha256Hex("Here"),
          instruction: "Make it clearer",
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        replacement: "Updated",
        content: {
          version: 3,
          data: [{ type: "text", content: "Updated is the summary." }],
        },
        edit: { type: "ai_span", keySource: "byok" },
      }),
  },
  {
    name: "chat message revision accept",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(acceptChatMessageRevision, workspaceA, {
        params: {
          threadId: chatRevisionThreadB,
          messageId: chatRevisionAcceptMessageB,
        },
        body: {
          baseRevision: 0,
          selectedTextHash: sha256Hex("Here"),
          content: {
            version: 3,
            data: [{ type: "text", content: "**Here** is the summary." }],
          },
          edit: { type: "format", format: "bold", start: 0, end: 4 },
        },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(acceptChatMessageRevision, sameUserWorkspaceB, {
        params: {
          threadId: chatRevisionThreadB,
          messageId: chatRevisionAcceptMessageB,
        },
        body: {
          baseRevision: 0,
          selectedTextHash: sha256Hex("Here"),
          content: {
            version: 3,
            data: [{ type: "text", content: "**Here** is the summary." }],
          },
          edit: { type: "format", format: "bold", start: 0, end: 4 },
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toMatchObject({ revision: 1, edited: true }),
  },
  {
    name: "chat message revision revert",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(revertChatMessageRevision, workspaceA, {
        params: {
          threadId: chatRevisionThreadB,
          messageId: chatRevisionRevertMessageB,
          revision: 0,
        },
        body: { baseRevision: 1 },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(revertChatMessageRevision, sameUserWorkspaceB, {
        params: {
          threadId: chatRevisionThreadB,
          messageId: chatRevisionRevertMessageB,
          revision: 0,
        },
        body: { baseRevision: 1 },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toMatchObject({ revision: 2, edited: true }),
  },
  {
    // A missing thread may be served as an empty draft; another firm's
    // thread must come back as exactly that, never as its contents.
    name: "chat messages list (draft fallback)",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listChatMessages, workspaceA, {
        params: { threadId: chatThreadB },
        query: { allowMissingThread: true },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listChatMessages, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
        query: { allowMissingThread: true },
      }),
    expectDenied: (result) =>
      expect(result).toMatchObject({ messages: [], threadExists: false }),
    expectPositive: (result) =>
      expect(result).toMatchObject({ threadExists: true }),
  },
  {
    // The caller owns this thread, but it sits in a matter their session no
    // longer reaches: the matter boundary alone keeps it closed.
    name: "chat messages list (matter without access)",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(listChatMessages, workspaceA, {
        params: { threadId: testIds.chatThreadWorkspaceA2 },
        query: {},
      }),
    runBPositive: async ({ ids: testIds }) =>
      await runHandler(
        listChatMessages,
        createWorkspaceContext({
          activeWorkspaceIds: [testIds.wsA1, testIds.wsA2],
          organizationId: testIds.orgA,
          userId: testIds.userA1,
          workspaceId: testIds.wsA2,
        }),
        {
          params: { threadId: testIds.chatThreadWorkspaceA2 },
          query: { workspaceId: testIds.wsA2 },
        },
      ),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expect(chatMessageIds(result)).toEqual([testIds.chatMessageWorkspaceA2]),
  },
  {
    name: "older chat messages list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listOlderChatMessages, workspaceA, {
        params: { threadId: chatThreadB },
        query: { before: encodeMessagePageCursor(chatAssistantMessageB) },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listOlderChatMessages, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
        query: { before: encodeMessagePageCursor(chatAssistantMessageB) },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(chatMessageIds(result)).toEqual([chatUserMessageB]),
  },
  {
    name: "chat thread title read",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readChatThreadTitle, workspaceA, {
        params: { threadId: chatThreadB },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readChatThreadTitle, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toEqual({ title: expect.any(String) }),
  },
  {
    name: "chat saved private input availability",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readSavedChatSecret, workspaceA, {
        params: { threadId: chatThreadB },
        query: { connectorSlug: "missing-connector" },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readSavedChatSecret, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
        query: { connectorSlug: "missing-connector" },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
      expect(recordField(result, "response")).toMatchObject({
        message: "Chat thread not found",
      });
    },
    expectPositive: (result) => {
      expect(getStatusCode(result)).toBe(404);
      expect(recordField(result, "response")).toMatchObject({
        message:
          "Enable this connector in settings before providing a credential",
      });
    },
  },
  {
    name: "chat private input submission",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(submitChatSecret, workspaceA, {
        body: { decision: "decline" },
        params: { threadId: chatThreadB, toolCallId: "missing-request" },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(submitChatSecret, sameUserWorkspaceB, {
        body: { decision: "decline" },
        params: { threadId: chatThreadB, toolCallId: "missing-request" },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: expectStatus(409),
  },
  {
    name: "chat connector request answer",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(submitChatConnector, workspaceA, {
        body: { decision: "declined" },
        params: { threadId: chatThreadB, toolCallId: "missing-request" },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(submitChatConnector, sameUserWorkspaceB, {
        body: { decision: "declined" },
        params: { threadId: chatThreadB, toolCallId: "missing-request" },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: expectStatus(409),
  },
  {
    // The same person's approvals in another firm stay with that firm: the
    // list in organization A neither returns them nor sees thread B's grant.
    name: "chat tool grant list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listChatToolGrants, workspaceA, {
        query: { threadId: chatThreadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listChatToolGrants, sameUserWorkspaceB, {
        query: { threadId: chatThreadB },
      }),
    expectDenied: (result) => {
      expect(chatToolGrantIds(result)).not.toContain(chatToolGrantAlwaysB);
      expect(chatToolGrantIds(result)).not.toContain(
        chatToolGrantConversationB,
      );
    },
    expectPositive: (result) => {
      expect(chatToolGrantIds(result)).toContain(chatToolGrantAlwaysB);
      expect(chatToolGrantIds(result)).toContain(chatToolGrantConversationB);
    },
  },
  {
    name: "chat tool grant coverage",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readChatToolGrantCoverage, workspaceA, {
        query: { threadId: chatThreadB, toolName: "web_search" },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readChatToolGrantCoverage, sameUserWorkspaceB, {
        query: { threadId: chatThreadB, toolName: "web_search" },
      }),
    expectDenied: (result) => expect(result).toEqual({ covered: false }),
    expectPositive: (result) => expect(result).toEqual({ covered: true }),
  },
  {
    // A grant names the conversation it was given in; organization A cannot
    // attach one to thread B.
    name: "chat tool grant create",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(createChatToolGrant, workspaceA, {
        body: {
          scope: "conversation",
          threadId: chatThreadB,
          toolName: "add_comment",
        },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(createChatToolGrant, sameUserWorkspaceB, {
        body: {
          scope: "conversation",
          threadId: chatThreadB,
          toolName: "add_comment",
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        scope: "conversation",
        toolName: "add_comment",
      }),
  },
  {
    name: "chat tool grant delete",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(deleteChatToolGrant, workspaceA, {
        params: { grantId: chatToolGrantDeleteB },
      }),
      exists: await chatToolGrantExists(chatToolGrantDeleteB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(deleteChatToolGrant, sameUserWorkspaceB, {
        params: { grantId: chatToolGrantDeleteB },
      }),
    expectDenied: (result) => {
      expect(recordField(result, "response")).toEqual({ deleted: false });
      expect(recordField(result, "exists")).toBe(true);
    },
    expectPositive: (result) => expect(result).toEqual({ deleted: true }),
  },
  {
    // Thread B is the same person's, in organization B: from organization A
    // it is not theirs to list the shares of.
    name: "chat thread share list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listChatThreadShares, workspaceA, {
        params: { threadId: chatThreadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listChatThreadShares, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
      }),
    expectDenied: expectRefusalCode(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE),
    expectPositive: (result) =>
      expect(result).toMatchObject({ matterShare: null }),
  },
  {
    // Organization A cannot share thread B, not even with B's own member.
    name: "chat thread share create",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(shareChatThread, workspaceA, {
        params: { threadId: chatThreadB },
        body: { userId: ids.userB1, role: "view" },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(shareChatThread, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
        body: { userId: ids.userB1, role: "view" },
      }),
    expectDenied: expectRefusalCode(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE),
    expectPositive: (result) => expect(result).toMatchObject({ role: "view" }),
  },
  {
    // Organization B reaches the thread and answers for the share itself;
    // organization A does not reach the thread at all.
    name: "chat thread member share remove",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(removeChatThreadParticipant, workspaceA, {
        params: { threadId: chatThreadB, userId: ids.userAdmin },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(removeChatThreadParticipant, sameUserWorkspaceB, {
        params: { threadId: chatThreadB, userId: ids.userAdmin },
      }),
    expectDenied: expectRefusalCode(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE),
    expectPositive: expectRefusalCode(
      404,
      CHAT_THREAD_SHARE_REFUSAL_CODE.notParticipant,
    ),
  },
  {
    name: "chat thread member share role change",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(changeChatThreadParticipantRole, workspaceA, {
        params: { threadId: chatThreadB, userId: ids.userAdmin },
        body: { role: "cowork" },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(changeChatThreadParticipantRole, sameUserWorkspaceB, {
        params: { threadId: chatThreadB, userId: ids.userAdmin },
        body: { role: "cowork" },
      }),
    expectDenied: expectRefusalCode(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE),
    expectPositive: expectRefusalCode(
      404,
      CHAT_THREAD_SHARE_REFUSAL_CODE.notParticipant,
    ),
  },
  {
    name: "chat thread matter share set",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(setChatThreadMatterShare, workspaceA, {
        params: { threadId: chatThreadB },
        body: { role: "view" },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(setChatThreadMatterShare, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
        body: { role: "view" },
      }),
    expectDenied: expectRefusalCode(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE),
    // Thread B belongs to no matter: reaching that rule proves B owns it.
    expectPositive: expectRefusalCode(
      400,
      CHAT_THREAD_SHARE_REFUSAL_CODE.threadHasNoMatter,
    ),
  },
  {
    name: "chat thread matter share remove",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(removeChatThreadMatterShare, workspaceA, {
        params: { threadId: chatThreadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(removeChatThreadMatterShare, sameUserWorkspaceB, {
        params: { threadId: chatThreadB },
      }),
    expectDenied: expectRefusalCode(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE),
    expectPositive: expectRefusalCode(
      404,
      CHAT_THREAD_SHARE_REFUSAL_CODE.notSharedWithMatter,
    ),
  },
  {
    // What the same person's agents may do in another firm stays there.
    name: "agent permission list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listAgentPermissions, workspaceA, {}),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listAgentPermissions, sameUserWorkspaceB, {}),
    expectDenied: (result) =>
      expect(JSON.stringify(result)).not.toContain(agentPermissionB),
    expectPositive: (result) =>
      expect(JSON.stringify(result)).toContain(agentPermissionB),
  },
  {
    // Allowing an agent in one firm allows it nothing in another: the
    // permission is stored for the session's organization.
    name: "agent permission create",
    runAAgainstB: async ({ sameUserWorkspaceB, workspaceA }) => {
      await runHandler(createAgentPermission, workspaceA, {
        body: { harness: "codex", subject: { type: "web_search" } },
      });
      return await runHandler(listAgentPermissions, sameUserWorkspaceB, {});
    },
    runBPositive: async ({ sameUserWorkspaceB }) => {
      await runHandler(createAgentPermission, sameUserWorkspaceB, {
        body: { harness: "codex", subject: { type: "web_search" } },
      });
      return await runHandler(listAgentPermissions, sameUserWorkspaceB, {});
    },
    expectDenied: (result) =>
      expect(JSON.stringify(result)).not.toContain("codex"),
    expectPositive: (result) =>
      expect(JSON.stringify(result)).toContain("codex"),
  },
  {
    name: "agent permission delete",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(deleteAgentPermission, workspaceA, {
        params: { permissionId: agentPermissionDeleteB },
      }),
      exists: await agentPermissionExists(agentPermissionDeleteB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(deleteAgentPermission, sameUserWorkspaceB, {
        params: { permissionId: agentPermissionDeleteB },
      }),
    expectDenied: (result) => {
      expect(recordField(result, "response")).toEqual({ deleted: false });
      expect(recordField(result, "exists")).toBe(true);
    },
    expectPositive: (result) => expect(result).toEqual({ deleted: true }),
  },
  {
    // The same person's website approvals in another firm stay with that firm.
    name: "browser site grant list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listBrowserSiteGrants, workspaceA, {}),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listBrowserSiteGrants, sameUserWorkspaceB, {}),
    expectDenied: (result) =>
      expect(chatToolGrantIds(result)).not.toContain(browserSiteGrantB),
    expectPositive: (result) =>
      expect(chatToolGrantIds(result)).toContain(browserSiteGrantB),
  },
  {
    // A website allowed in one firm never answers the same person's browser
    // cards in another: the grant is stored for the session's organization.
    name: "browser site grant create",
    runAAgainstB: async ({ sameUserWorkspaceB, workspaceA }) => {
      await runHandler(createBrowserSiteGrant, workspaceA, {
        body: { url: "https://allowed-in-a.example/page" },
      });
      return await runHandler(listBrowserSiteGrants, sameUserWorkspaceB, {});
    },
    runBPositive: async ({ sameUserWorkspaceB }) => {
      await runHandler(createBrowserSiteGrant, sameUserWorkspaceB, {
        body: { url: "https://allowed-in-b.example/page" },
      });
      return await runHandler(listBrowserSiteGrants, sameUserWorkspaceB, {});
    },
    expectDenied: (result) =>
      expect(JSON.stringify(result)).not.toContain(
        "https://allowed-in-a.example",
      ),
    expectPositive: (result) =>
      expect(JSON.stringify(result)).toContain("https://allowed-in-b.example"),
  },
  {
    name: "browser site grant delete",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(deleteBrowserSiteGrant, workspaceA, {
        params: { grantId: browserSiteGrantDeleteB },
      }),
      exists: await browserSiteGrantExists(browserSiteGrantDeleteB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(deleteBrowserSiteGrant, sameUserWorkspaceB, {
        params: { grantId: browserSiteGrantDeleteB },
      }),
    expectDenied: (result) => {
      expect(recordField(result, "response")).toEqual({ deleted: false });
      expect(recordField(result, "exists")).toBe(true);
    },
    expectPositive: (result) => expect(result).toEqual({ deleted: true }),
  },
  {
    // The same person's website notes in another firm stay with that firm.
    name: "browser site note list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listBrowserSiteNotes, workspaceA, {}),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listBrowserSiteNotes, sameUserWorkspaceB, {}),
    expectDenied: (result) =>
      expect(JSON.stringify(result)).not.toContain(browserSiteNoteB),
    expectPositive: (result) =>
      expect(JSON.stringify(result)).toContain(browserSiteNoteB),
  },
  {
    name: "browser site note delete",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(deleteBrowserSiteNote, workspaceA, {
        params: { noteId: browserSiteNoteDeleteB },
      }),
      exists: await browserSiteNoteExists(browserSiteNoteDeleteB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(deleteBrowserSiteNote, sameUserWorkspaceB, {
        params: { noteId: browserSiteNoteDeleteB },
      }),
    expectDenied: (result) => {
      expect(recordField(result, "response")).toEqual({ deleted: false });
      expect(recordField(result, "exists")).toBe(true);
    },
    expectPositive: (result) => expect(result).toEqual({ deleted: true }),
  },
  {
    // Clearing a website's notes in one firm leaves the same person's notes
    // for that website in another.
    name: "browser site notes site delete",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(deleteBrowserSiteNotesSite, workspaceA, {
        query: { url: BROWSER_SITE_NOTES_SITE_B },
      }),
      exists: await browserSiteNoteExists(browserSiteNoteSiteB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(deleteBrowserSiteNotesSite, sameUserWorkspaceB, {
        query: { url: BROWSER_SITE_NOTES_SITE_B },
      }),
    expectDenied: (result) => {
      expect(recordField(result, "response")).toEqual({ deleted: 0 });
      expect(recordField(result, "exists")).toBe(true);
    },
    expectPositive: (result) => expect(result).toEqual({ deleted: 1 }),
  },
  {
    name: "chat thread rename",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(renameChatThread, workspaceA, {
        body: { title: chatRenameFromA },
        params: { threadId: chatThreadB },
        query: {},
      }),
      thread: await readChatThreadRow(chatThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(renameChatThread, sameUserWorkspaceB, {
        body: { title: chatThreadTitleB },
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "thread")).toMatchObject({
        title: chatThreadTitleB,
      });
    },
    expectPositive: (result) =>
      expect(result).toEqual({ title: chatThreadTitleB }),
  },
  {
    name: "chat thread read state",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(updateChatThreadReadState, workspaceA, {
        body: { readState: "unread" },
        params: { threadId: chatThreadB },
        query: {},
      }),
      thread: await readChatThreadRow(chatThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(updateChatThreadReadState, sameUserWorkspaceB, {
        body: { readState: "read" },
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      // Marking unread clears the instant; the other firm's attempt left it.
      expect(recordField(result, "thread")).toMatchObject({
        lastReadAt: expect.any(Date),
      });
    },
    expectPositive: (result) => expect(result).toEqual({ readState: "read" }),
  },
  {
    name: "chat thread pin state",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(updateChatThreadPinState, workspaceA, {
        body: { pinState: "pinned" },
        params: { threadId: chatThreadB },
        query: {},
      }),
      thread: await readChatThreadRow(chatThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(updateChatThreadPinState, sameUserWorkspaceB, {
        body: { pinState: "unpinned" },
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "thread")).toMatchObject({ pinnedAt: null });
    },
    expectPositive: (result) =>
      expect(result).toEqual({ pinState: "unpinned" }),
  },
  {
    // The chat row names where a download is filed: another firm's chat is
    // never found, so nothing is read from the file. The owner's own chat
    // is found, and its file then reaches the PDF check.
    name: "chat thread browser download",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(fileChatThreadBrowserDownload, workspaceA, {
        body: browserDownloadProbe(),
        params: { threadId: chatThreadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(fileChatThreadBrowserDownload, sameUserWorkspaceB, {
        body: browserDownloadProbe(),
        params: { threadId: chatThreadB },
      }),
    expectDenied: (result) => expect(getStatusCode(result)).toBe(404),
    expectPositive: (result) => expect(getStatusCode(result)).toBe(422),
  },
  {
    // An upsert: a thread id the caller cannot see must neither be updated
    // nor answered by a fresh placeholder row under the caller's firm.
    name: "chat thread web search toggle",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(updateChatThread, workspaceA, {
        body: { webSearchEnabled: true },
        params: { threadId: chatThreadB },
        query: {},
      }),
      thread: await readChatThreadRow(chatThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(updateChatThread, sameUserWorkspaceB, {
        body: { webSearchEnabled: false },
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "thread")).toMatchObject({
        webSearchEnabled: false,
      });
    },
    expectPositive: (result) =>
      expect(result).toEqual({ webSearchEnabled: false }),
  },
  {
    name: "chat thread model selection",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(updateChatThreadModel, workspaceA, {
        body: { model: null },
        params: { threadId: chatThreadB },
        query: {},
      }),
      thread: await readChatThreadRow(chatThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(updateChatThreadModel, sameUserWorkspaceB, {
        body: { model: null },
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "thread")).toMatchObject({
        chatModel: chatModelB,
      });
    },
    expectPositive: (result) =>
      expect(result).toEqual({ model: null, reasoningEffort: null }),
  },
  {
    name: "chat thread fork",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(forkChatThread, workspaceA, {
        body: {
          newThreadId: chatForkFromA,
          upToMessageId: chatAssistantMessageB,
        },
        params: { threadId: chatThreadB },
        query: {},
      }),
      fork: await readChatThreadRow(chatForkFromA),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(forkChatThread, sameUserWorkspaceB, {
        body: {
          newThreadId: chatForkFromB,
          upToMessageId: chatAssistantMessageB,
        },
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "fork")).toBeNull();
    },
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "threadId", chatForkFromB),
  },
  {
    // Deleting another firm's thread answers like a missing one; what matters
    // is that the row outlives the request.
    name: "chat thread delete",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(deleteChatThread, workspaceA, {
        params: { threadId: chatDeleteThreadB },
        query: {},
      }),
      thread: await readChatThreadRow(chatDeleteThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) => ({
      response: await runHandler(deleteChatThread, sameUserWorkspaceB, {
        params: { threadId: chatDeleteThreadB },
        query: {},
      }),
      thread: await readChatThreadRow(chatDeleteThreadB),
    }),
    expectDenied: (result) => {
      expect(recordField(result, "response")).toStrictEqual({});
      expect(recordField(result, "thread")).not.toBeNull();
    },
    expectPositive: (result) => {
      expect(recordField(result, "response")).toStrictEqual({});
      expect(recordField(result, "thread")).toBeNull();
    },
  },
  {
    // Runs before the cancel case, which settles the shared accepted turn.
    name: "chat turn resume probe",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(probeChatTurn, workspaceA, {
        params: { threadId: chatTurnThreadB, turnId: chatTurnB },
        query: {},
        request: new Request("http://localhost/"),
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(probeChatTurn, sameUserWorkspaceB, {
        params: { threadId: chatTurnThreadB, turnId: chatTurnB },
        query: {},
        request: new Request("http://localhost/"),
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) =>
      expect(result).toEqual({ type: "preparing", turnId: chatTurnB }),
  },
  {
    // Runs before the cancel case, which settles the shared accepted turn.
    name: "chat turn resume join",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(joinChatTurn, workspaceA, {
        params: { threadId: chatTurnThreadB, turnId: chatTurnB },
        query: {},
        request: new Request("http://localhost/"),
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(joinChatTurn, sameUserWorkspaceB, {
        params: { threadId: chatTurnThreadB, turnId: chatTurnB },
        query: {},
        request: new Request("http://localhost/"),
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) =>
      expect(result).toEqual({ type: "preparing", turnId: chatTurnB }),
  },
  {
    // B's turn is not running, so its own steer is declined; A's never finds
    // the turn at all.
    name: "chat turn steer",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(steerChatTurn, workspaceA, {
        params: { threadId: chatTurnThreadB, turnId: chatTurnB },
        body: {
          inputId: Bun.randomUUIDv7(),
          text: "Also check the annex.",
          source: { type: "composer" },
        },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(steerChatTurn, sameUserWorkspaceB, {
        params: { threadId: chatTurnThreadB, turnId: chatTurnB },
        body: {
          inputId: Bun.randomUUIDv7(),
          text: "Also check the annex.",
          source: { type: "composer" },
        },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) => {
      expect(result).toEqual({
        steer: { type: "refused", reason: "turn_not_running" },
      });
    },
  },
  {
    // B's turn has no run yet, so its own answer finds the turn but no
    // request; A's never finds the turn at all.
    name: "chat turn request answer",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(answerChatTurnRequest, workspaceA, {
        params: {
          threadId: chatTurnThreadB,
          turnId: chatTurnB,
          requestId: CHAT_TURN_REQUEST_ID,
        },
        body: { answer: { type: "approval", decision: "approve" } },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(answerChatTurnRequest, sameUserWorkspaceB, {
        params: {
          threadId: chatTurnThreadB,
          turnId: chatTurnB,
          requestId: CHAT_TURN_REQUEST_ID,
        },
        body: { answer: { type: "approval", decision: "approve" } },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
      expect(JSON.stringify(result)).toContain("Chat turn not found");
    },
    expectPositive: (result) => {
      expect(getStatusCode(result)).toBe(404);
      expect(JSON.stringify(result)).toContain("Chat turn request not found");
    },
  },
  {
    name: "chat turn cancel",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(cancelChatTurn, workspaceA, {
        params: { threadId: chatTurnThreadB, turnId: chatTurnB },
      }),
      turn: await readChatTurnRow(chatTurnB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(cancelChatTurn, sameUserWorkspaceB, {
        params: { threadId: chatTurnThreadB, turnId: chatTurnB },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "turn")).toEqual({
        cancelRequestedAt: null,
        status: "accepted",
      });
    },
    expectPositive: (result) =>
      expect(result).toMatchObject({
        turn: { id: chatTurnB, status: "cancelled" },
      }),
  },
  {
    // Runs after the cancel case: the message's turn ended without a run,
    // so there are no files to undo, which its own member is told.
    name: "chat message local files undo",
    runAAgainstB: async ({ workspaceA }) => {
      const params = {
        threadId: chatTurnThreadB,
        messageId: chatTurnUserMessageB,
      };
      return {
        read: await runHandler(readLocalFilesUndo, workspaceA, {
          params,
          query: {},
        }),
        undo: await runHandler(undoLocalFiles, workspaceA, { params }),
        queued: await folderRestoresOfTurn(chatTurnB),
      };
    },
    runBPositive: async ({ sameUserWorkspaceB }) => {
      const params = {
        threadId: chatTurnThreadB,
        messageId: chatTurnUserMessageB,
      };
      return {
        read: await runHandler(readLocalFilesUndo, sameUserWorkspaceB, {
          params,
          query: {},
        }),
        undo: await runHandler(undoLocalFiles, sameUserWorkspaceB, {
          params,
        }),
      };
    },
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "read"))).toBe(404);
      expect(getStatusCode(recordField(result, "undo"))).toBe(404);
      expect(recordField(result, "queued")).toEqual([]);
    },
    expectPositive: (result) =>
      expect(result).toEqual({
        read: {
          files: { type: "none" },
          conversation: { type: "continues" },
          undo: null,
        },
        undo: { status: "refused", undo: null, reason: "no_checkpoint" },
      }),
  },
  {
    // A chat of another member reads as missing; its own member reads that
    // nothing of it runs in the background on a computer.
    name: "chat thread background tasks",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readBackgroundTasks, workspaceA, {
        params: { threadId: chatTurnThreadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readBackgroundTasks, sameUserWorkspaceB, {
        params: { threadId: chatTurnThreadB },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) =>
      expect(result).toEqual({ count: 0, stop: "unavailable" }),
  },
  {
    // Another member's chat reads as missing, so its work is not stopped.
    name: "chat background tasks stop",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(stopBackgroundTasks, workspaceA, {
        params: { threadId: chatTurnThreadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(stopBackgroundTasks, sameUserWorkspaceB, {
        params: { threadId: chatTurnThreadB },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) =>
      expect(result).toEqual({ count: 0, stop: "unavailable" }),
  },
  {
    // A step of another member's chat reads as missing with its chat; its
    // own member reads that nothing was stored for a step no run sent.
    name: "chat local run step content",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readLocalRunStepContent, workspaceA, {
        params: { threadId: chatTurnThreadB, callId: UNSENT_STEP_CALL_ID },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readLocalRunStepContent, sameUserWorkspaceB, {
        params: { threadId: chatTurnThreadB, callId: UNSENT_STEP_CALL_ID },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) => expect(result).toEqual({ state: "not_stored" }),
  },
  {
    // Another firm's caller reads the chat as missing; its own member reads
    // the reminder they asked for.
    name: "chat limit reminder read",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getChatLimitReminder, workspaceA, {
        params: { threadId: chatLimitThreadB },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(getChatLimitReminder, sameUserWorkspaceB, {
        params: { threadId: chatLimitThreadB },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) =>
      expect(result).toEqual({
        remindAt: chatLimitResetsAt.toISOString(),
        onReset: "notify",
      }),
  },
  {
    // Asking again for the same stopped turn keeps the stored reminder, so
    // the positive case changes nothing either.
    name: "chat limit reminder set",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(setChatLimitReminder, workspaceA, {
        params: { threadId: chatLimitThreadB },
        query: {},
        body: { onReset: "continue" },
      }),
      reminders: await chatLimitRemindersOf(chatLimitThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(setChatLimitReminder, sameUserWorkspaceB, {
        params: { threadId: chatLimitThreadB },
        query: {},
        body: { onReset: "notify" },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "reminders")).toEqual([
        { organizationId: ids.orgB, remindAt: chatLimitResetsAt },
      ]);
    },
    expectPositive: (result) =>
      expect(result).toEqual({
        remindAt: chatLimitResetsAt.toISOString(),
        onReset: "notify",
      }),
  },
  {
    name: "chat limit reminder cancel",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(cancelChatLimitReminder, workspaceA, {
        params: { threadId: chatLimitCancelThreadB },
        query: {},
      }),
      reminders: await chatLimitRemindersOf(chatLimitCancelThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(cancelChatLimitReminder, sameUserWorkspaceB, {
        params: { threadId: chatLimitCancelThreadB },
        query: {},
      }),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "reminders")).toEqual([
        { organizationId: ids.orgB, remindAt: chatLimitResetsAt },
      ]);
    },
    expectPositive: (result) => expect(result).toEqual({ remindAt: null }),
  },
  {
    // Another firm's caller reads the chat as missing; its own member reads
    // its queue in order.
    name: "chat queue read",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readChatQueue, workspaceA, {
        params: { threadId: chatQueueThreadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readChatQueue, sameUserWorkspaceB, {
        params: { threadId: chatQueueThreadB },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) =>
      expect(result).toMatchObject({
        hold: null,
        items: [
          { id: chatQueuedFirstB, position: 1, preview: "First" },
          { id: chatQueuedSecondB, position: 2, preview: "Second" },
        ],
      }),
  },
  {
    name: "chat queued message read",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readQueuedChatMessage, workspaceA, {
        params: { messageId: chatQueuedFirstB, threadId: chatQueueThreadB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readQueuedChatMessage, sameUserWorkspaceB, {
        params: { messageId: chatQueuedFirstB, threadId: chatQueueThreadB },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBe(404);
    },
    expectPositive: (result) =>
      expect(result).toMatchObject({
        message: {
          id: chatQueuedFirstB,
          parts: [{ type: "text", content: "First" }],
        },
        revision: 0,
      }),
  },
  {
    name: "chat queue enqueue",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(enqueueChatMessage, workspaceA, {
        params: { threadId: chatQueueThreadB },
        body: { send: queuedSendOf(chatQueuedThirdB, "Third") },
      }),
      queue: await chatQueueOfB(),
    }),
    runBPositive: chatQueueSteps.enqueueThird,
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "queue")).toEqual({
        items: [
          { id: chatQueuedFirstB, revision: 0 },
          { id: chatQueuedSecondB, revision: 0 },
        ],
        holds: [],
      });
    },
    expectPositive: (result) =>
      expect(result).toMatchObject({
        item: { id: chatQueuedThirdB, position: 3, preview: "Third" },
      }),
  },
  {
    name: "chat queued message replace",
    arrange: arrangeChatQueue("enqueueThird"),
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(replaceQueuedChatMessage, workspaceA, {
        params: { threadId: chatQueueThreadB, messageId: chatQueuedFirstB },
        body: { revision: 0, send: queuedSendOf(chatQueuedFirstB, "Edited") },
      }),
      queue: await chatQueueOfB(),
    }),
    runBPositive: chatQueueSteps.editFirst,
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "queue")).toEqual({
        items: [
          { id: chatQueuedFirstB, revision: 0 },
          { id: chatQueuedSecondB, revision: 0 },
          { id: chatQueuedThirdB, revision: 0 },
        ],
        holds: [],
      });
    },
    expectPositive: (result) =>
      expect(result).toMatchObject({
        item: { id: chatQueuedFirstB, revision: 1, preview: "Edited" },
      }),
  },
  {
    name: "chat queued message move",
    arrange: arrangeChatQueue("enqueueThird", "editFirst"),
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(moveQueuedChatMessage, workspaceA, {
        params: { threadId: chatQueueThreadB, messageId: chatQueuedThirdB },
        body: { beforeId: chatQueuedFirstB },
      }),
      queue: await chatQueueOfB(),
    }),
    runBPositive: async (context) => {
      const response = await chatQueueSteps.moveThirdFirst(context);
      return { response, queue: await chatQueueOfB() };
    },
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "queue")).toEqual({
        items: [
          { id: chatQueuedFirstB, revision: 1 },
          { id: chatQueuedSecondB, revision: 0 },
          { id: chatQueuedThirdB, revision: 0 },
        ],
        holds: [],
      });
    },
    expectPositive: (result) =>
      expect(result).toEqual({
        response: {},
        queue: {
          items: [
            { id: chatQueuedThirdB, revision: 0 },
            { id: chatQueuedFirstB, revision: 1 },
            { id: chatQueuedSecondB, revision: 0 },
          ],
          holds: [],
        },
      }),
  },
  {
    name: "chat queue pause",
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(pauseChatQueue, workspaceA, {
        params: { threadId: chatQueueThreadB },
      }),
      queue: await chatQueueOfB(),
    }),
    runBPositive: async (context) => {
      const response = await chatQueueSteps.pause(context);
      return { response, holds: (await chatQueueOfB()).holds };
    },
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "queue")).toMatchObject({ holds: [] });
    },
    expectPositive: (result) =>
      expect(result).toEqual({ response: {}, holds: ["member"] }),
  },
  {
    name: "chat queue resume",
    arrange: arrangeChatQueue("pause"),
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(resumeChatQueue, workspaceA, {
        params: { threadId: chatQueueThreadB },
      }),
      queue: await chatQueueOfB(),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) => {
      const response = await runHandler(resumeChatQueue, sameUserWorkspaceB, {
        params: { threadId: chatQueueThreadB },
      });
      return { response, holds: (await chatQueueOfB()).holds };
    },
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "queue")).toMatchObject({
        holds: ["member"],
      });
    },
    expectPositive: (result) =>
      expect(result).toEqual({ response: {}, holds: [] }),
  },
  {
    // Nothing runs in B's chat, so its own Send now only moves the message
    // first; the server's queue sender sends it.
    name: "chat queued message send now",
    arrange: arrangeChatQueue("enqueueThird", "editFirst", "moveThirdFirst"),
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(sendQueuedChatMessageNow, workspaceA, {
        params: { threadId: chatQueueThreadB, messageId: chatQueuedSecondB },
      }),
      queue: await chatQueueOfB(),
    }),
    runBPositive: async (context) => {
      const response = await chatQueueSteps.sendSecondNow(context);
      return {
        response,
        first: (await chatQueueOfB()).items.at(0)?.id,
      };
    },
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "queue")).toEqual({
        items: [
          { id: chatQueuedThirdB, revision: 0 },
          { id: chatQueuedFirstB, revision: 1 },
          { id: chatQueuedSecondB, revision: 0 },
        ],
        holds: [],
      });
    },
    expectPositive: (result) =>
      expect(result).toEqual({ response: {}, first: chatQueuedSecondB }),
  },
  {
    name: "chat queued message cancel",
    arrange: arrangeChatQueue(
      "enqueueThird",
      "editFirst",
      "moveThirdFirst",
      "sendSecondNow",
    ),
    runAAgainstB: async ({ workspaceA }) => ({
      response: await runHandler(cancelQueuedChatMessage, workspaceA, {
        params: { threadId: chatQueueThreadB, messageId: chatQueuedSecondB },
        query: { files: "delete", revision: 0 },
      }),
      queue: await chatQueueOfB(),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) => {
      const response = await runHandler(
        cancelQueuedChatMessage,
        sameUserWorkspaceB,
        {
          params: { threadId: chatQueueThreadB, messageId: chatQueuedSecondB },
          query: { files: "delete", revision: 0 },
        },
      );
      return {
        response,
        ids: (await chatQueueOfB()).items.map(({ id }) => id),
      };
    },
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "queue")).toEqual({
        items: [
          { id: chatQueuedSecondB, revision: 0 },
          { id: chatQueuedThirdB, revision: 0 },
          { id: chatQueuedFirstB, revision: 1 },
        ],
        holds: [],
      });
    },
    expectPositive: (result) =>
      expect(result).toEqual({
        response: {
          message: queuedSendOf(chatQueuedSecondB, "Second").message,
        },
        ids: [chatQueuedThirdB, chatQueuedFirstB],
      }),
  },
  {
    name: "chat message send",
    runAAgainstB: async ({ workspaceA }) => {
      streamChatStub.mockClear();
      return {
        response: await runHandler(
          sendChatMessage,
          workspaceA,
          chatSendRequest(chatSendThreadB, Bun.randomUUIDv7()),
        ),
        streamed: streamChatStub.mock.calls.length,
        messages: await countChatMessages(chatSendThreadB),
      };
    },
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(
        sendChatMessage,
        sameUserWorkspaceB,
        chatSendRequest(chatSendThreadB, Bun.randomUUIDv7()),
      ),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "streamed")).toBe(0);
      expect(recordField(result, "messages")).toBe(0);
    },
    expectPositive: (result) => expect(result).toBeInstanceOf(Response),
  },
  {
    // Thread B carries a cached recap for its latest answer, so the owner's
    // read returns it without a model call.
    name: "chat thread recap",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readChatThreadRecap, workspaceA, {
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfig: chatOrgAIConfig,
        }),
        params: { threadId: chatThreadB },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readChatThreadRecap, sameUserWorkspaceB, {
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfig: chatOrgAIConfig,
        }),
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      // Seeded without a record of where it ran: answered as unrecorded.
      expect(result).toEqual({ recap: chatRecapB, ranOn: { target: "cloud" } }),
  },
  {
    // The turn thread's latest turn has not completed, so the owner is
    // offered no follow-ups; the foreign caller does not reach that far.
    name: "chat suggested prompts",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readSuggestedChatPrompts, workspaceA, {
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfig: chatOrgAIConfig,
        }),
        params: { threadId: chatTurnThreadB },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(readSuggestedChatPrompts, sameUserWorkspaceB, {
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfig: chatOrgAIConfig,
        }),
        params: { threadId: chatTurnThreadB },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toEqual({
        prompts: [],
        absence: { type: "not_for_this_chat" },
      }),
  },
  {
    name: "chat thread title suggestion",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(suggestChatThreadTitle, workspaceA, {
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfig: chatOrgAIConfig,
        }),
        params: { threadId: chatThreadB },
        query: {},
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(suggestChatThreadTitle, sameUserWorkspaceB, {
        getOrgAISettings: createTestOrgAISettingsGetter({
          orgAIConfig: chatOrgAIConfig,
        }),
        params: { threadId: chatThreadB },
        query: {},
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toEqual({
        title: "Matter summary",
        ranOn: { target: "cloud" },
      }),
  },
  {
    name: "chat message export",
    runAAgainstB: async ({ workspaceA }) =>
      await withFakeObjectStore(
        async () =>
          await runHandler(exportChatMessage, workspaceA, {
            body: chatExportBody,
            params: { threadId: chatThreadB },
            query: {},
          }),
      ),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await withFakeObjectStore(
        async () =>
          await runHandler(exportChatMessage, sameUserWorkspaceB, {
            body: chatExportBody,
            params: { threadId: chatThreadB },
            query: {},
          }),
      ),
    expectDenied: (result) => {
      expect(getStatusCode(recordField(result, "response"))).toBe(404);
      expect(recordField(result, "writes")).toEqual([]);
    },
    expectPositive: (result) => {
      expect(recordField(result, "response")).toMatchObject({
        downloadUrl: expect.any(String),
      });
      expect(recordField(result, "writes")).toHaveLength(1);
    },
  },
  {
    // Template chats are keyed by a template id from the request body: one
    // naming another firm's template creates nothing.
    name: "template chat thread resolve",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(resolveTemplateChatThread, workspaceA, {
        body: { templateId: testIds.templateB },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(resolveTemplateChatThread, workspaceB, {
        body: { templateId: testIds.templateB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toEqual({ threadId: expect.any(String) }),
  },
  {
    name: "template chat thread rotate",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(rotateTemplateChatThread, workspaceA, {
        body: { templateId: testIds.templateB },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(rotateTemplateChatThread, workspaceB, {
        body: { templateId: testIds.templateB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toEqual({ threadId: expect.any(String) }),
  },
  {
    name: "file chat thread resolve",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(resolveFileChatThread, workspaceA, {
        body: { entityId: testIds.entityB1, fieldId: testIds.fileFieldB1 },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(resolveFileChatThread, workspaceB, {
        body: { entityId: testIds.entityB1, fieldId: testIds.fileFieldB1 },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toMatchObject({ threadId: expect.any(String) }),
  },
  {
    // The composer names the open file by id; another firm's document is
    // not found rather than evaluated.
    name: "chat skill availability for an open file",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(listUnavailableChatSkills, workspaceA, {
        body: chatSkillFileQuery(testIds),
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(listUnavailableChatSkills, workspaceB, {
        body: chatSkillFileQuery(testIds),
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        unavailable: expect.any(Array),
        unavailableHere: expect.any(Array),
      }),
  },
  {
    // File chats are keyed by the file the user opened. Organization B,
    // holding organization A's entity and field ids, finds no thread.
    name: "file chat thread read",
    runAAgainstB: async ({ ids: testIds, sameUserWorkspaceB }) =>
      await runHandler(readFileChatThread, sameUserWorkspaceB, {
        query: { entityId: testIds.entityA1, fieldId: testIds.fieldA1 },
      }),
    runBPositive: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readFileChatThread, workspaceA, {
        query: { entityId: testIds.entityA1, fieldId: testIds.fieldA1 },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(
        result,
        "threadId",
        testIds.chatThreadWorkspaceA1,
      ),
  },
  {
    name: "audit logs list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readAuditLogs, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(readAuditLogs, workspaceB, { query: {} }),
    expectDenied: (result) => expectPageExcludesId(result, auditLogB),
    expectPositive: (result) => expectPageContainsId(result, auditLogB),
  },
  {
    name: "clauses list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listClauses, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listClauses, workspaceB, { query: {} }),
    expectDenied: (result, { ids: testIds }) =>
      expectPageExcludesId(result, testIds.clauseB),
    expectPositive: (result, { ids: testIds }) =>
      expectPageContainsId(result, testIds.clauseB),
  },
  {
    name: "clause read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(getClause, workspaceA, {
        params: { clauseId: testIds.clauseB },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(getClause, workspaceB, {
        params: { clauseId: testIds.clauseB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "id", testIds.clauseB),
  },
  {
    name: "document types list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listDocumentTypes, workspaceA, {}),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listDocumentTypes, workspaceB, {}),
    expectDenied: (result) => expectPageExcludesId(result, documentTypeB),
    expectPositive: (result) => expectPageContainsId(result, documentTypeB),
  },
  {
    name: "field cell metadata update",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(updateCellMetadata, workspaceA, {
        body: {
          entityId: testIds.entityB1,
          propertyId: testIds.propertyB1,
          manualFlags: ["verified"],
        },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(updateCellMetadata, workspaceB, {
        body: {
          entityId: testIds.entityB1,
          propertyId: testIds.propertyB1,
          manualFlags: ["verified"],
        },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => expect(result).toEqual({ success: true }),
  },
  {
    name: "organization anonymization blacklist read",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readAnonymizationBlacklist, workspaceA, {}),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(readAnonymizationBlacklist, workspaceB, {}),
    expectDenied: (result, { ids: testIds }) =>
      expectFieldArrayExcludesId(
        result,
        "entries",
        testIds.anonymizationBlacklistEntryB,
      ),
    expectPositive: (result, { ids: testIds }) =>
      expectFieldArrayContainsId(
        result,
        "entries",
        testIds.anonymizationBlacklistEntryB,
      ),
  },
  {
    name: "playbooks list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listPlaybookDefinitions, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listPlaybookDefinitions, workspaceB, { query: {} }),
    expectDenied: (result) => expectPageExcludesId(result, playbookDefinitionB),
    expectPositive: (result) =>
      expectPageContainsId(result, playbookDefinitionB),
  },
  {
    name: "playbook read by id",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getPlaybookDefinition, workspaceA, {
        params: { playbookId: playbookDefinitionB },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(getPlaybookDefinition, workspaceB, {
        params: { playbookId: playbookDefinitionB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", playbookDefinitionB),
  },
  {
    name: "properties list",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readProperties, workspaceA, {
        workspaceId: testIds.wsB1,
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readProperties, workspaceB, {
        workspaceId: testIds.wsB1,
      }),
    expectDenied: (result, { ids: testIds }) =>
      expectArrayExcludesId(result, testIds.propertyB1),
    expectPositive: (result, { ids: testIds }) =>
      expectArrayContainsId(result, testIds.propertyB1),
  },
  {
    name: "report exports list",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(listReportExports, workspaceA, {
        params: { workspaceId: testIds.wsB1 },
        query: {},
      }),
    runBPositive: async ({ ids: testIds, sameUserWorkspaceB }) =>
      await runHandler(listReportExports, sameUserWorkspaceB, {
        params: { workspaceId: testIds.wsB1 },
        query: {},
      }),
    expectDenied: (result) => expectPageExcludesId(result, reportExportB),
    expectPositive: (result) => expectPageContainsId(result, reportExportB),
  },
  {
    name: "report export read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readReportExport, workspaceA, {
        params: { workspaceId: testIds.wsB1, exportId: reportExportB },
      }),
    runBPositive: async ({ ids: testIds, sameUserWorkspaceB }) =>
      await runHandler(readReportExport, sameUserWorkspaceB, {
        params: { workspaceId: testIds.wsB1, exportId: reportExportB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "status", "queued"),
  },
  {
    name: "search results across organizations",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(searchResults, workspaceA, {
        body: v.parse(searchBodySchema, {
          query: "",
          workspaceIds: [],
          types: ["document"],
          kinds: [],
          editedByUserIds: [],
          mimeTypes: [],
        }),
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(searchResults, workspaceB, {
        body: v.parse(searchBodySchema, {
          query: "",
          workspaceIds: [],
          types: ["document"],
          kinds: [],
          editedByUserIds: [],
          mimeTypes: [],
        }),
      }),
    expectDenied: (result, { ids: testIds }) => {
      expect(getStatusCode(result)).toBeNull();
      expect(JSON.stringify(result)).not.toContain(testIds.entityB1);
    },
    expectPositive: (result, { ids: testIds }) => {
      expect(getStatusCode(result)).toBeNull();
      expect(JSON.stringify(result)).toContain(testIds.entityB1);
    },
  },
  {
    name: "skills list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listSkills, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listSkills, workspaceB, { query: {} }),
    expectDenied: (result) =>
      expectFieldArrayExcludesId(result, "installed", agentSkillB),
    expectPositive: (result) =>
      expectFieldArrayContainsId(result, "installed", agentSkillB),
  },
  {
    name: "skill read by id",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getSkill, workspaceA, {
        params: { skillId: agentSkillB },
        query: { state: "published" },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(getSkill, workspaceB, {
        params: { skillId: agentSkillB },
        query: { state: "published" },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", agentSkillB),
  },
  // A blind test is its author's own, so a colleague in the author's
  // organization is refused as another organization is.
  {
    name: "skill blind test read",
    runAAgainstB: async ({ workspaceA, workspaceB }) =>
      [
        await runHandler(getSkillBlindTest, workspaceA, {
          params: { testId: skillBlindTestB },
        }),
        await runHandler(getSkillBlindTest, workspaceB, {
          params: { testId: skillBlindTestB },
        }),
      ].map(getStatusCode),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(getSkillBlindTest, sameUserWorkspaceB, {
        params: { testId: skillBlindTestB },
      }),
    expectDenied: (result) => expect(result).toEqual([404, 404]),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", skillBlindTestB),
  },
  {
    name: "skill blind tests listed",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listSkillBlindTests, workspaceA, {
        params: { skillId: agentSkillB },
      }),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listSkillBlindTests, sameUserWorkspaceB, {
        params: { skillId: agentSkillB },
      }),
    expectDenied: (result) =>
      expect(result).toEqual({ tests: [], truncated: false }),
    expectPositive: (result) =>
      expectFieldArrayContainsId(result, "tests", skillBlindTestB),
  },
  {
    name: "skill blind test writes by id",
    runAAgainstB: async ({ workspaceA, workspaceB }) => [
      await writeSkillBlindTestB(workspaceA),
      await writeSkillBlindTestB(workspaceB),
    ],
    // The stored test is completed: its author stops it for nothing, decides
    // on a point, and cannot move it on.
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await writeSkillBlindTestB(sameUserWorkspaceB),
    expectDenied: (result) =>
      expect(result).toEqual([
        [404, 404, 404, 404],
        [404, 404, 404, 404],
      ]),
    expectPositive: (result) => expect(result).toEqual([409, 409, null, null]),
  },
  {
    name: "skill blind test start",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(startSkillBlindTest, workspaceA, {
        body: {
          skillId: agentSkillB,
          workspaceId: ids.wsB1,
          outcomeEntityId: ids.entityB1,
          documentEntityIds: [ids.entityA1],
        },
      }),
    // Past the matter and the skill, only the documents stand in the way.
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(startSkillBlindTest, sameUserWorkspaceB, {
        body: {
          skillId: agentSkillB,
          workspaceId: ids.wsB1,
          outcomeEntityId: ids.entityB1,
          documentEntityIds: [ids.entityB1],
        },
      }),
    expectDenied: (result) => expect(getStatusCode(result)).toBe(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "type", "documents"),
  },
  {
    name: "skill blind test deletion",
    runAAgainstB: async ({ workspaceA, workspaceB }) => {
      const params = { testId: skillBlindTestToDeleteB };
      return {
        statuses: [
          getStatusCode(
            await runHandler(deleteSkillBlindTest, workspaceA, { params }),
          ),
          getStatusCode(
            await runHandler(deleteSkillBlindTest, workspaceB, { params }),
          ),
        ],
        stored: await skillBlindTestExists(skillBlindTestToDeleteB),
      };
    },
    runBPositive: async ({ sameUserWorkspaceB }) => ({
      status: getStatusCode(
        await runHandler(deleteSkillBlindTest, sameUserWorkspaceB, {
          params: { testId: skillBlindTestToDeleteB },
        }),
      ),
      stored: await skillBlindTestExists(skillBlindTestToDeleteB),
    }),
    expectDenied: (result) =>
      expect(result).toEqual({ statuses: [404, 404], stored: true }),
    expectPositive: (result) =>
      expect(result).toEqual({ status: null, stored: false }),
  },
  // A build is its author's own, so a colleague in the author's organization
  // is refused as another organization is.
  {
    name: "skill build read",
    runAAgainstB: async ({ workspaceA, workspaceB }) => [
      await runHandler(getSkillBuildByThread, workspaceA, {
        params: { threadId: skillBuildThreadB },
      }),
      await runHandler(getSkillBuildByThread, workspaceB, {
        params: { threadId: skillBuildThreadB },
      }),
    ],
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(getSkillBuildByThread, sameUserWorkspaceB, {
        params: { threadId: skillBuildThreadB },
      }),
    expectDenied: (result) =>
      expect(result).toEqual([
        expect.objectContaining({ build: null, chat: "missing" }),
        expect.objectContaining({ build: null, chat: "missing" }),
      ]),
    expectPositive: (result) =>
      expectRecordFieldEquals(recordField(result, "build"), "id", skillBuildB),
  },
  {
    name: "skill build update",
    runAAgainstB: async ({ workspaceA, workspaceB }) => ({
      statuses: [
        getStatusCode(await moveSkillBuildB(workspaceA)),
        getStatusCode(await moveSkillBuildB(workspaceB)),
      ],
      country: await skillBuildCountryOf(skillBuildThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) => ({
      status: getStatusCode(await moveSkillBuildB(sameUserWorkspaceB)),
      country: await skillBuildCountryOf(skillBuildThreadB),
    }),
    expectDenied: (result) =>
      expect(result).toEqual({ statuses: [404, 404], country: "CZE" }),
    expectPositive: (result) =>
      expect(result).toEqual({ status: null, country: "SVK" }),
  },
  {
    name: "skill build recorded in another author's chat",
    runAAgainstB: async ({ workspaceA, workspaceB }) => ({
      statuses: [
        getStatusCode(await recordSkillBuildInB(workspaceA)),
        getStatusCode(await recordSkillBuildInB(workspaceB)),
      ],
      country: await skillBuildCountryOf(skillBuildNewThreadB),
    }),
    runBPositive: async ({ sameUserWorkspaceB }) => ({
      status: getStatusCode(await recordSkillBuildInB(sameUserWorkspaceB)),
      country: await skillBuildCountryOf(skillBuildNewThreadB),
    }),
    expectDenied: (result) =>
      expect(result).toEqual({ statuses: [404, 404], country: null }),
    expectPositive: (result) =>
      expect(result).toEqual({ status: null, country: "SVK" }),
  },
  {
    name: "skill citation check of another organization's skill",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getSkillCitationCheck, workspaceA, {
        params: { skillId: agentSkillB },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(getSkillCitationCheck, workspaceB, {
        params: { skillId: agentSkillB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expect(result).toEqual({ state: null, check: null }),
  },
  {
    name: "library work detail",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(getLibraryWork, workspaceA, {
        params: { workId: libraryWorkB },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(getLibraryWork, workspaceB, {
        params: { workId: libraryWorkB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) =>
      expectRecordFieldEquals(result, "id", libraryWorkB),
  },
  {
    name: "library catalog search",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listLibraryWorks, workspaceA, {
        query: { query: libraryTitle },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listLibraryWorks, workspaceB, {
        query: { query: libraryTitle },
      }),
    expectDenied: (result) => expectPageExcludesId(result, libraryWorkB),
    expectPositive: (result) => expectPageContainsId(result, libraryWorkB),
  },
  {
    name: "style sets list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listStyleSets, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listStyleSets, workspaceB, { query: {} }),
    expectDenied: (result) => expectPageExcludesId(result, styleSetB),
    expectPositive: (result) => expectPageContainsId(result, styleSetB),
  },
  {
    name: "template recipes list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listTemplateRecipes, workspaceA, {}),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listTemplateRecipes, workspaceB, {}),
    expectDenied: (result) =>
      expectFieldArrayExcludesId(result, "recipes", templateRecipeB),
    expectPositive: (result) =>
      expectFieldArrayContainsId(result, "recipes", templateRecipeB),
  },
  {
    name: "usage seat assignments list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listSeatAssignments, workspaceA, {}),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(listSeatAssignments, workspaceB, {}),
    expectDenied: (result) =>
      expectFieldArrayExcludesId(result, "assignments", usageSeatAssignmentB),
    expectPositive: (result) =>
      expectFieldArrayContainsId(result, "assignments", usageSeatAssignmentB),
  },
  {
    name: "view templates list across organizations for same user",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listViewTemplates, workspaceA, {}),
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await runHandler(listViewTemplates, sameUserWorkspaceB, {}),
    expectDenied: (result) => expectArrayExcludesId(result, viewTemplateB),
    expectPositive: (result) => expectArrayContainsId(result, viewTemplateB),
  },
  {
    name: "views list",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readViews, workspaceA, { workspaceId: testIds.wsB1 }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readViews, workspaceB, { workspaceId: testIds.wsB1 }),
    expectDenied: (result) => expectArrayExcludesId(result, workspaceViewB),
    expectPositive: (result) => expectArrayContainsId(result, workspaceViewB),
  },
  {
    name: "workspace read by id",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(readWorkspace, workspaceA, {
        workspaceId: testIds.wsB1,
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(readWorkspace, workspaceB, {
        workspaceId: testIds.wsB1,
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result, { ids: testIds }) =>
      expectRecordFieldEquals(result, "id", testIds.wsB1),
  },
  {
    name: "catalogue list excludes foreign organization installed skills",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(listCatalogue, workspaceA, {}),
    runBPositive: async ({ workspaceB }) =>
      await asOrganizationBAdmin(
        async () => await runHandler(listCatalogue, workspaceB, {}),
      ),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBeNull();
      const entries = recordField(result, "entries");
      if (!Array.isArray(entries)) {
        throw new TypeError("Expected an array at response.entries");
      }
      expect(
        entries.some(
          (entry) =>
            isRecord(entry) && entry["installedSkillId"] === agentSkillB,
        ),
      ).toBe(false);
    },
    expectPositive: (result) => {
      expect(getStatusCode(result)).toBeNull();
      const entries = recordField(result, "entries");
      if (!Array.isArray(entries)) {
        throw new TypeError("Expected an array at response.entries");
      }
      expect(
        entries.some(
          (entry) =>
            isRecord(entry) && entry["installedSkillId"] === agentSkillB,
        ),
      ).toBe(true);
    },
  },
  {
    name: "legislation matter links list",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(listLegislationMatterLinks, workspaceA, {
        workspaceId: testIds.wsB1,
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(listLegislationMatterLinks, workspaceB, {
        workspaceId: testIds.wsB1,
      }),
    expectDenied: (result) =>
      expectFieldArrayExcludesId(result, "links", legislationMatterLinkB),
    expectPositive: (result) =>
      expectFieldArrayContainsId(result, "links", legislationMatterLinkB),
  },
  {
    name: "legislation matter link delete",
    runAAgainstB: async ({ ids: testIds, workspaceA }) =>
      await runHandler(deleteLegislationMatterLink, workspaceA, {
        workspaceId: testIds.wsB1,
        params: { workspaceId: testIds.wsB1, linkId: legislationMatterLinkB },
      }),
    runBPositive: async ({ ids: testIds, workspaceB }) =>
      await runHandler(deleteLegislationMatterLink, workspaceB, {
        workspaceId: testIds.wsB1,
        params: { workspaceId: testIds.wsB1, linkId: legislationMatterLinkB },
      }),
    expectDenied: expectStatus(404),
    expectPositive: (result) => {
      expect(getStatusCode(result)).toBeNull();
      expect(recordField(result, "success")).toBe(true);
    },
  },
  {
    name: "me push device unregister isolates another user's device token",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(unregisterPushDevice, workspaceA, {
        params: { token: pushDeviceTokenB },
      }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(unregisterPushDevice, workspaceB, {
        params: { token: pushDeviceTokenB },
      }),
    expectDenied: (result) => {
      expect(getStatusCode(result)).toBeNull();
      expect(recordField(result, "removed")).toBe(false);
    },
    expectPositive: (result) => {
      expect(getStatusCode(result)).toBeNull();
      expect(recordField(result, "removed")).toBe(true);
    },
  },
  {
    name: "workspaces list",
    runAAgainstB: async ({ workspaceA }) =>
      await runHandler(readWorkspaces, workspaceA, { query: {} }),
    runBPositive: async ({ workspaceB }) =>
      await runHandler(readWorkspaces, workspaceB, { query: {} }),
    expectDenied: (result, { ids: testIds }) =>
      expectFieldArrayExcludesId(result, "workspaces", testIds.wsB1),
    expectPositive: (result, { ids: testIds }) =>
      expectFieldArrayContainsId(result, "workspaces", testIds.wsB1),
  },
];

const chatExportBody = {
  citationStyle: "none",
  format: "docx",
  messageId: chatAssistantMessageB,
} as const;

/** Runs `run` against an in-process object store and reports its writes. */
const withFakeObjectStore = async (
  run: () => Promise<unknown>,
): Promise<{ response: unknown; writes: string[] }> => {
  const store = startFakeS3();
  try {
    const response = await run();
    return {
      response,
      writes: store.requests.flatMap((request) =>
        request.method === "PUT" ? [request.key] : [],
      ),
    };
  } finally {
    store.stop();
  }
};

const chatSkillFileQuery = (testIds: TestIds) => ({
  anonymized: false,
  browserExtension: false,
  document: CHAT_SKILL_DOCUMENT.file,
  documentId: testIds.entityB1,
  fileFieldId: testIds.fileFieldB1,
  webSearch: false,
});

testState.beforeAll(async () => {
  testDb = await getTestDb();
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  await testDb
    .update(authUser)
    .set({ email: "desktop-review-a@example.test" })
    .where(eq(authUser.id, ids.userA1));
  await testDb
    .update(authUser)
    .set({ email: "desktop-review@example.test" })
    .where(eq(authUser.id, ids.userB1));
  testState.setConfig("FEATURE_TIME_BILLING", true);
  await testDb
    .update(authUser)
    .set({ emailVerified: true })
    .where(
      inArray(authUser.id, [ids.userA1, ids.userA2, ids.userB1, ids.userAdmin]),
    );
  await testDb
    .insert(featureEnrolments)
    .values(
      [
        { organizationId: ids.orgA, userId: ids.userA1 },
        { organizationId: ids.orgA, userId: ids.userA2 },
        { organizationId: ids.orgA, userId: ids.userAdmin },
        { organizationId: ids.orgB, userId: ids.userA1 },
        { organizationId: ids.orgB, userId: ids.userB1 },
        { organizationId: ids.orgB, userId: ids.userAdmin },
      ].flatMap((principal) =>
        (["time-billing", "activity-timeline"] as const).map((featureId) => ({
          ...principal,
          featureId,
        })),
      ),
    )
    .onConflictDoNothing();
  await testDb.insert(templateLookupFormats).values({
    id: desktopFormatB,
    organizationId: ids.orgB,
    registry: "ares",
    name: "Matrix format B",
    format: "[company name]",
  });
  await testDb
    .update(organizationSettings)
    .set({ aiBillingDraftsMode: "enabled" })
    .where(inArray(organizationSettings.organizationId, [ids.orgA, ids.orgB]));
  desktopCredentials = await createRlsDesktopCredentials(testDb, ids);
  await testDb.insert(desktopTimeEntryBatches).values({
    organizationId: ids.orgB,
    userId: ids.userA1,
    idempotencyKey: DESKTOP_BATCH_KEY,
    status: "committed",
    requestFingerprint: desktopBatchFingerprint({
      idempotencyKey: DESKTOP_BATCH_KEY,
      entries: [{ matterId: ids.wsB1, ...DESKTOP_ENTRY }],
    }),
    result: { entries: [{ id: ids.timeEntryB1, matterId: ids.wsB1 }] },
  });
  await testDb.insert(clipboardPinEnvelopes).values({
    userId: ids.userA1,
    organizationId: ids.orgB,
    ciphertext: Buffer.alloc(PIN_SALT_BYTES + 64, 42),
  });
  await testDb.insert(desktopPresence).values({
    userId: ids.userA1,
    organizationId: ids.orgB,
    desktopId: "22222222-2222-4222-8222-222222222270",
    version: "0.9.48",
    protocol: 1,
  });
  await testDb.insert(billingArrangements).values({
    workspaceId: ids.wsB1,
    organizationId: ids.orgB,
    mode: "hourly",
    currency: "USD",
  });
  await testDb.insert(timeEntries).values({
    id: clientInvoiceEntryB,
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
    userId: ids.userB1,
    dateWorked: "2026-10-14",
    timezoneId: "UTC",
    durationMinutes: 60,
    billedMinutes: 60,
    rateAtEntry: cents(200),
    currency: "USD",
    narrative: "Client invoice isolation work",
    billable: true,
    status: "approved",
  });
  await testDb.insert(sellerProfiles).values({
    id: sellerProfileB,
    organizationId: ids.orgB,
    legalName: "Seller profile B",
    defaultCurrency: "CZK",
  });
  await testDb.insert(invoices).values({
    id: creditOriginalB,
    sellerProfileId: sellerProfileB,
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
    invoiceNumber: "CREDIT-ORIGINAL-B",
    invoiceDate: "2026-09-29",
    currency: "USD",
    status: "finalized",
  });

  await testDb.insert(invoiceLines).values({
    id: invoiceLineB,
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
    invoiceId: ids.invoiceB1,
    position: 0,
    description: "Line B",
    quantity: "1",
    unitPrice: cents(100),
    vatRateBps: 0,
    vatTreatment: "domestic_vat",
    netAmount: cents(100),
    vatAmount: cents(0),
    grossAmount: cents(100),
    source: "manual",
  });
  await testDb.insert(numberSeries).values({
    id: numberSeriesB,
    organizationId: ids.orgB,
    documentType: "invoice",
    name: "Invoice series B",
    pattern: "INV-{YYYY}-{SEQ}",
    padding: 5,
    isDefault: true,
  });
  await testDb.insert(organizationDataExports).values({
    id: dataExportB,
    organizationId: ids.orgB,
    requestedBy: ids.userB1,
    status: "failed",
    versionScope: "all",
    completedAt: new Date("2026-01-01T00:00:00.000Z"),
  });
  await testDb.insert(vatRates).values({
    id: vatRateB,
    organizationId: ids.orgB,
    code: "standard",
    name: "VAT rate B",
    rateBps: 2100,
    validFrom: "2026-01-01",
  });
  await testDb.insert(entityVersions).values({
    id: compareTargetVersionB,
    workspaceId: ids.wsB1,
    entityId: ids.entityB1,
    versionNumber: 2,
  });
  await testDb.insert(fields).values({
    id: compareTargetFieldB,
    workspaceId: ids.wsB1,
    propertyId: ids.filePropertyB1,
    entityVersionId: compareTargetVersionB,
    content: {
      version: 1,
      type: "file",
      id: compareTargetFileB,
      fileName: "agreement-v2.docx",
      mimeType: DOCX_MIME_TYPE,
      sizeBytes: 1,
      encrypted: false,
      sha256Hex: "a".repeat(64),
      pdfFileId: null,
    },
  });
  await testDb.insert(legalLists).values([
    {
      id: legalListA,
      workspaceId: ids.wsA1,
      name: "Workspace A list",
      createdBy: ids.userA1,
    },
    {
      id: legalListB,
      workspaceId: ids.wsB1,
      name: "Workspace B list",
      createdBy: ids.userB1,
    },
  ]);
  await testDb.insert(conflictChecks).values({
    id: conflictCheckB,
    organizationId: ids.orgB,
    runBy: ids.userB1,
    title: "Workspace B intake",
    parties: [
      {
        type: "organization",
        role: "client",
        name: "Firm B prospect",
        aliases: [],
      },
    ],
    results: { version: 1, contactsScreened: 0, gaps: [], parties: [] },
    outcome: "no_matches",
  });
  await testDb.insert(savedSearches).values([
    {
      id: savedSearchA,
      organizationId: ids.orgA,
      userId: ids.userA1,
      name: "Workspace A agreements",
      criteria: savedSearchCriteria(ids.wsA1),
    },
    {
      id: savedSearchB,
      organizationId: ids.orgB,
      userId: ids.userB1,
      name: "Workspace B agreements",
      criteria: savedSearchCriteria(ids.wsB1),
    },
  ]);
  const [searchHistoryRowB] = await prepareSearchHistoryRows(
    { organizationId: ids.orgB, userId: ids.userA1 },
    [
      {
        entry: {
          kind: "search",
          query: "Firm B research",
          country: "CZE",
        },
        usedAt: new Date(),
      },
    ],
  );
  if (searchHistoryRowB === undefined) {
    throw new Error("Search history fixture was not prepared");
  }
  await testDb
    .insert(searchHistoryOwners)
    .values({ organizationId: ids.orgB, userId: ids.userA1 })
    .onConflictDoNothing();
  await testDb
    .insert(searchHistoryEntries)
    .values({ ...searchHistoryRowB, id: searchHistoryEntryB });
  await testDb.insert(savedTimeNarratives).values({
    id: savedTimeNarrativeB,
    organizationId: ids.orgB,
    userId: ids.userA1,
    name: "Workspace B narrative",
    narrative: "Research and drafting",
    narrativeLanguage: "en",
  });
  await testDb.insert(entityViews).values({
    id: entityViewB,
    organizationId: ids.orgB,
    userId: ids.userB1,
    name: "Firm B tasks",
    layout: {
      version: 1,
      type: "table",
      filters: [],
      sorts: [],
      hiddenProperties: [],
      calculations: [],
      columnOrder: [],
      columnPinning: [],
    },
    position: 0,
  });
  await testDb.insert(caseLawResearchColumns).values({
    id: researchColumnB,
    organizationId: ids.orgB,
    createdBy: ids.userB1,
    position: 1,
    question: "Does the decision allow termination?",
    content: {
      version: 1,
      type: "single-select",
      options: [
        { color: "green", value: "yes" },
        { color: "red", value: "no" },
      ],
      fallback: null,
    },
    tool: { version: 1, task: "short-text" },
  });
  await testDb.insert(caseLawResearchAnswers).values({
    columnId: researchColumnB,
    organizationId: ids.orgB,
    decisionId: ids.caseLawDecisionB,
    state: "answered",
    answer: { version: 1, type: "single-select", value: "yes" },
  });
  await testDb.insert(legalReaderAnnotations).values({
    id: readerAnnotationB,
    organizationId: ids.orgB,
    userId: ids.userB1,
    targetType: "decision",
    targetId: ids.caseLawDecisionB,
    kind: "highlight",
    visibility: "shared",
    color: "yellow",
    style: "highlight",
    blockAnchorId: "p-1",
    startOffset: 0,
    endOffset: 9,
    quote: "important",
  });
  await testDb.insert(legalReaderAnswers).values([
    {
      id: privateReaderAnswerB,
      organizationId: ids.orgB,
      userId: ids.userB1,
      decisionId: ids.caseLawDecisionB,
      kind: "explain",
      visibility: "private",
      paragraphId: "p-1",
      startOffset: 0,
      endOffset: 9,
      quote: "important",
    },
    {
      id: sharedReaderAnswerB,
      organizationId: ids.orgB,
      userId: ids.userB1,
      decisionId: ids.caseLawDecisionB,
      kind: "ask",
      visibility: "shared",
      paragraphId: "p-1",
      startOffset: 0,
      endOffset: 9,
      quote: "important",
    },
  ]);
  await testDb.insert(signals).values([
    {
      id: visibleSignalB,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      kind: SIGNAL_KIND.REQUEST_SUBMITTED,
      origin: SIGNAL_KIND_ORIGIN[SIGNAL_KIND.REQUEST_SUBMITTED],
      scoutKey: "manual.request",
      severity: SIGNAL_SEVERITY.NOTICE,
      title: "matter-scoped request B",
      summary: "matter-scoped request B",
      subject: { type: "workspace", workspaceId: ids.wsB1 },
      evidence: {
        kind: SIGNAL_KIND.REQUEST_SUBMITTED,
        description: "matter-scoped request B",
        attachments: [],
      },
      suggestions: [],
      dedupeKey: `cross-tenant:${visibleSignalB}`,
    },
    {
      id: foreignSignalB,
      organizationId: ids.orgB,
      workspaceId: null,
      kind: SIGNAL_KIND.REQUEST_SUBMITTED,
      origin: SIGNAL_KIND_ORIGIN[SIGNAL_KIND.REQUEST_SUBMITTED],
      scoutKey: "manual.request",
      severity: SIGNAL_SEVERITY.NOTICE,
      title: "unscoped triage request B",
      summary: "unscoped triage request B",
      subject: { type: "none" },
      evidence: {
        kind: SIGNAL_KIND.REQUEST_SUBMITTED,
        description: "unscoped triage request B",
        attachments: [],
      },
      suggestions: [],
      dedupeKey: `cross-tenant:${foreignSignalB}`,
    },
  ]);
  await testDb.insert(documentTranslationRuns).values({
    id: documentTranslationRunB,
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
    entityId: ids.entityB1,
    fileFieldId: ids.fieldB1,
    entityVersionId: ids.entityVersionB1,
    sourceFileId: documentTranslationSourceFileB,
    sourceFileName: "agreement.docx",
    sourceMimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    output: "translated",
    engine: "deepl",
    sourceLang: "auto",
    targetLang: "en",
    status: "completed",
  });
  await testDb.insert(recordingTranscriptionRuns).values({
    id: recordingTranscriptionRunB,
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
    entityId: ids.entityB1,
    fileFieldId: ids.fieldB1,
    entityVersionId: ids.entityVersionB1,
    sourceFileId: recordingSourceFileB,
    sourceFileName: "call.m4a",
    sourceMimeType: "audio/mp4",
    status: "queued",
  });
  await testDb.insert(entities).values({
    id: workObligationEntityB,
    workspaceId: ids.wsB1,
    kind: "task",
    name: "governed work B",
  });
  await testDb.insert(workObligations).values({
    entityId: workObligationEntityB,
    workspaceId: ids.wsB1,
    status: WORK_OBLIGATION_STATUS.AWAITING_ACKNOWLEDGEMENT,
    ownerUserId: ids.userB1,
  });
  await testDb.insert(member).values({
    id: Bun.randomUUIDv7(),
    organizationId: ids.orgB,
    userId: ids.userAdmin,
    role: "admin",
    createdAt: new Date(),
  });
  await testDb.insert(timeTimers).values([
    {
      id: adminTimeTimerB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      workspaceId: ids.wsB1,
      description: "Research",
      state: "running",
      startedAt: new Date(),
      lastResumedAt: new Date(),
      accumulatedSeconds: 300,
    },
    {
      id: stopTimeTimerB,
      organizationId: ids.orgB,
      userId: ids.userB1,
      workspaceId: ids.wsB1,
      description: "Research",
      state: "running",
      startedAt: new Date(),
      lastResumedAt: new Date(),
      accumulatedSeconds: 300,
    },
  ]);
  await testDb.insert(timeTimers).values({
    id: timeTimerB,
    organizationId: ids.orgB,
    userId: ids.userA1,
    workspaceId: null,
    description: "timer B",
    state: "paused",
    startedAt: new Date("2026-09-01T10:00:00Z"),
    lastResumedAt: null,
    accumulatedSeconds: 300,
  });
  await testDb.insert(notifications).values({
    id: notificationB,
    userId: ids.userB1,
    organizationId: ids.orgB,
    kind: NOTIFICATION_KIND.MENTION,
    metadata: { actorName: "User B1" },
    entityType: "entity",
    entityId: ids.entityB1,
    idempotencyKey: "cross-tenant:notification-b",
  });
  const chatThreadOfB = (id: SafeId<"chatThread">) => ({
    id,
    organizationId: ids.orgB,
    title: chatThreadTitleB,
    userId: ids.userA1,
    workspaceId: null,
  });
  await testDb.insert(chatThreads).values([
    {
      ...chatThreadOfB(chatThreadB),
      chatModel: chatModelB,
      recapMessageId: chatAssistantMessageB,
      recapPromptVersion: RECAP_PROMPT_VERSION,
      recapText: chatRecapB,
    },
    chatThreadOfB(chatTurnThreadB),
    chatThreadOfB(skillBuildThreadB),
    chatThreadOfB(skillBuildNewThreadB),
    chatThreadOfB(chatDeleteThreadB),
    chatThreadOfB(chatSendThreadB),
    { ...chatThreadOfB(chatDecisionThreadB), subjectDecisionId: chatDecisionB },
  ]);
  const outboundClock = createTestClock();
  const prepareAction = async () => {
    const prepared = await testDb.transaction(async (tx) => {
      const action = await prepareOutboundAction({
        tx: testTransaction(tx),
        organizationId: ids.orgB,
        userId: ids.userA1,
        chatThreadId: chatThreadB,
        preview: outboundPreview,
        now: new Date(outboundClock.now()),
        recordAuditEvent: noopAuditRecorder,
      });
      if (Result.isOk(action)) {
        // Expiry is judged by the database clock, so it is set from it.
        await tx
          .update(outboundActions)
          .set({ expiresAt: dbClock.fromNow(OUTBOUND_ACTION_TTL_MS) })
          .where(eq(outboundActions.id, action.value.id));
      }
      return action;
    });
    if (Result.isError(prepared)) {
      throw prepared.error;
    }
    return prepared.value.id;
  };
  outboundReadB = await prepareAction();
  outboundConfirmB = await prepareAction();
  outboundDiscardB = await prepareAction();
  outboundPeerReadB = await prepareAction();
  outboundPeerConfirmB = await prepareAction();
  outboundPeerDiscardB = await prepareAction();
  const chatText = (text: string) =>
    toPersistedChatMessageContentV3({
      data: [{ type: "text" as const, content: text }],
    });
  await testDb.insert(chatThreads).values(chatThreadOfB(chatRevisionThreadB));
  await testDb.insert(chatThreads).values({
    ...chatThreadOfB(chatMatterThreadB),
    workspaceId: ids.wsB1,
  });
  await testDb.insert(chatMessages).values(
    [chatRevisionAcceptMessageB, chatRevisionRevertMessageB].map((id) => ({
      id,
      threadId: chatRevisionThreadB,
      userId: ids.userA1,
      workspaceId: null,
      role: "assistant" as const,
      content: chatText("Here is the summary."),
      revision: id === chatRevisionRevertMessageB ? 1 : 0,
    })),
  );
  await testDb.insert(chatMessageRevisions).values({
    messageId: chatRevisionRevertMessageB,
    threadId: chatRevisionThreadB,
    workspaceId: null,
    revision: 0,
    content: chatText("Here is the summary."),
    edit: { type: "format", format: "bold", start: 0, end: 4 },
    createdBy: ids.userA1,
  });
  const chatAskedAt = new Date("2026-09-01T09:00:00.000Z");
  await testDb.insert(chatMessages).values({
    id: chatMatterMessageB,
    threadId: chatMatterThreadB,
    userId: ids.userA1,
    workspaceId: ids.wsB1,
    role: "user",
    content: chatText("Summarise the matter."),
    createdAt: chatAskedAt,
  });
  await testDb.insert(chatMessages).values([
    {
      id: chatUserMessageB,
      threadId: chatThreadB,
      userId: ids.userA1,
      workspaceId: null,
      role: "user",
      content: chatText("Summarise the matter."),
      createdAt: chatAskedAt,
    },
    {
      id: chatAssistantMessageB,
      threadId: chatThreadB,
      userId: ids.userA1,
      workspaceId: null,
      role: "assistant",
      content: chatText("Here is the summary."),
      createdAt: new Date(chatAskedAt.getTime() + 1000),
    },
    {
      id: chatTurnUserMessageB,
      threadId: chatTurnThreadB,
      userId: ids.userA1,
      workspaceId: null,
      role: "user",
      content: chatText("Draft the reply."),
      createdAt: chatAskedAt,
    },
    {
      id: chatFilesZipMessageB,
      threadId: chatTurnThreadB,
      userId: ids.userA1,
      workspaceId: null,
      role: "assistant",
      content: toPersistedChatMessageContentV3({
        data: [
          { type: "text" as const, content: "Generated summary file." },
          {
            type: "document" as const,
            source: {
              type: "url" as const,
              value: toUserFileUrl(chatUserFileB),
              mimeType: "application/pdf",
            },
            metadata: { filename: "summary.pdf" },
          },
        ],
      }),
      createdAt: new Date(chatAskedAt.getTime() + 1000),
    },
  ]);
  await testDb.insert(userFiles).values({
    id: chatUserFileB,
    userId: ids.userA1,
    threadId: chatTurnThreadB,
    fileName: "summary.pdf",
    mimeType: "application/pdf",
    sizeBytes: 12,
    sha256Hex: "a".repeat(64),
    s3Key: createUserFileKey({
      organizationId: ids.orgB,
      fileId: chatUserFileB,
      mimeType: "application/pdf",
    }),
  });
  // What a rewrite of B's question kept: its earlier text.
  await testDb.insert(chatMessageRewrites).values({
    rewriteId: chatMessageRewriteB,
    threadId: chatThreadB,
    messageId: chatUserMessageB,
    fate: "replaced",
    kind: "edit",
    role: "user",
    authorUserId: ids.userA1,
    editorUserId: ids.userA1,
    content: chatText("Summarise the file."),
    messageCreatedAt: chatAskedAt,
  });
  await testDb.insert(chatTurns).values({
    id: chatTurnB,
    // An accepted turn holds a lease until an owner claims it.
    leaseExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    organizationId: ids.orgB,
    threadId: chatTurnThreadB,
    userId: ids.userA1,
    userMessageId: chatTurnUserMessageB,
    workspaceId: null,
  });
  for (const [threadId, questionId, answerId, turnId] of [
    [
      chatLimitThreadB,
      toSafeId<"chatMessage">("22222222-2222-4222-8222-222222222321"),
      toSafeId<"chatMessage">("22222222-2222-4222-8222-222222222322"),
      toSafeId<"chatTurn">("22222222-2222-4222-8222-222222222323"),
    ],
    [
      chatLimitCancelThreadB,
      toSafeId<"chatMessage">("22222222-2222-4222-8222-222222222325"),
      toSafeId<"chatMessage">("22222222-2222-4222-8222-222222222326"),
      toSafeId<"chatTurn">("22222222-2222-4222-8222-222222222327"),
    ],
  ] as const) {
    await testDb.insert(chatThreads).values(chatThreadOfB(threadId));
    await testDb.insert(chatMessages).values([
      {
        id: questionId,
        threadId,
        userId: ids.userA1,
        workspaceId: null,
        role: "user",
        content: chatText("Draft the reply."),
        createdAt: chatAskedAt,
      },
      {
        id: answerId,
        threadId,
        userId: ids.userA1,
        workspaceId: null,
        role: "assistant",
        content: toPersistedChatMessageContentV3({
          data: [],
          metadata: {
            turnOutcome: {
              type: "failed",
              error: "local_runner_limit_reached",
              limitResetsAt: chatLimitResetsAt.toISOString(),
            },
          },
        }),
        createdAt: new Date(chatAskedAt.getTime() + 1000),
      },
    ]);
    await testDb.insert(chatTurns).values({
      assistantMessageId: answerId,
      createdAt: chatAskedAt,
      failureCode: "provider-error",
      failureRetryable: false,
      id: turnId,
      organizationId: ids.orgB,
      settledAt: new Date(chatAskedAt.getTime() + 1000),
      status: "failed",
      threadId,
      userId: ids.userA1,
      userMessageId: questionId,
      workspaceId: null,
    });
    await testDb.insert(chatLimitReminders).values({
      organizationId: ids.orgB,
      remindAt: chatLimitResetsAt,
      threadId,
      turnId,
      userId: ids.userA1,
    });
  }
  await testDb.insert(chatThreads).values(chatThreadOfB(chatQueueThreadB));
  await testDb.insert(chatQueuedMessages).values(
    [
      { id: chatQueuedFirstB, text: "First" },
      { id: chatQueuedSecondB, text: "Second" },
    ].map(({ id, text }, index) => ({
      id,
      organizationId: ids.orgB,
      userId: ids.userA1,
      workspaceId: null,
      threadId: chatQueueThreadB,
      position: index + 1,
      request: queuedSendOf(id, text),
    })),
  );
  await testDb.insert(chatToolGrants).values([
    {
      id: chatToolGrantAlwaysB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      scope: "always",
      toolName: "web_search",
    },
    {
      id: chatToolGrantConversationB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      scope: "conversation",
      chatThreadId: chatThreadB,
      toolName: "remember",
    },
    {
      id: chatToolGrantDeleteB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      scope: "always",
      toolName: "fetch_url",
    },
  ]);
  await testDb.insert(chatAgentPermissions).values([
    {
      id: agentPermissionB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      harness: "claude-code",
      subjectType: "web_search",
      subjectKey: "",
    },
    {
      id: agentPermissionDeleteB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      harness: "antigravity",
      subjectType: "web_search",
      subjectKey: "",
    },
  ]);
  await testDb.insert(chatBrowserSiteGrants).values([
    {
      id: browserSiteGrantB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      origin: "https://example.com",
    },
    {
      id: browserSiteGrantDeleteB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      origin: "https://example.org",
    },
  ]);
  await testDb.insert(chatBrowserSiteNotes).values([
    {
      id: browserSiteNoteB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      origin: "https://example.com",
      kind: "works",
      step: "search form",
      text: "The advanced form filters by court.",
    },
    {
      id: browserSiteNoteDeleteB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      origin: "https://example.com",
      kind: "failed",
      step: "quick search",
      text: "The quick box ignores dates.",
    },
    {
      id: browserSiteNoteSiteB,
      organizationId: ids.orgB,
      userId: ids.userA1,
      origin: BROWSER_SITE_NOTES_SITE_B,
      kind: "works",
      step: "paging",
      text: "Use the Next link.",
    },
  ]);
  const recordOrgBAudit = createAuditRecorder({
    organizationId: ids.orgB,
    workspaceId: ids.wsB1,
    userId: ids.userB1,
    request: new Request("https://example.test/security/audit-seed"),
    server: null,
  });
  await testDb.transaction(async (tx) => {
    await recordOrgBAudit(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE,
      resourceId: ids.wsB1,
    });
  });
  const [seededAuditLogB] = await testDb
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(eq(auditLogs.organizationId, ids.orgB))
    .limit(1);
  if (!seededAuditLogB) {
    throw new Error("Expected seeded organization B audit log row");
  }
  auditLogB = seededAuditLogB.id;
  await testDb.insert(documentTypes).values({
    id: documentTypeB,
    organizationId: ids.orgB,
    key: "isolation-contract-b",
    label: "Isolation Contract B",
    sortOrder: 99,
  });
  await testDb.insert(playbookDefinitions).values({
    id: playbookDefinitionB,
    organizationId: ids.orgB,
    name: "Isolation Playbook B",
    positions: { version: 3, items: [] },
  });
  const tableViewLayout = {
    version: 1 as const,
    type: "table" as const,
    filters: [],
    sorts: [],
    hiddenProperties: [],
    calculations: [],
    columnOrder: [],
    columnPinning: [],
  };
  await testDb.insert(reportExports).values({
    id: reportExportB,
    workspaceId: ids.wsB1,
    requestedBy: ids.userA1,
    templateRef: { type: "builtin", key: "summary" },
    layout: tableViewLayout,
    status: "queued",
    mode: "download",
  });
  await testDb.insert(agentSkills).values({
    id: agentSkillB,
    organizationId: ids.orgB,
    userId: ids.userB1,
    scope: "team",
    origin: "authored",
    slug: "isolation-skill-b",
    name: "Isolation Skill B",
    description: "Org B isolation skill",
    contentHash: sha256Hex("isolation-skill-b"),
    body: "Skill B instructions",
  });
  // The same person tests this skill as an editor in B, never through A.
  await testDb.insert(agentSkillGrants).values({
    organizationId: ids.orgB,
    skillId: agentSkillB,
    granteeType: "user",
    granteeUserId: ids.userA1,
    tier: "edit",
    createdBy: ids.userB1,
  });
  const blindTestPacket = await encryptContent(
    ids.orgB,
    JSON.stringify({ documents: [] } satisfies StoredPacket),
  );
  const blindTestOutcome = await encryptContent(
    ids.orgB,
    JSON.stringify({
      entityId: ids.entityB1,
      entityVersionId: ids.entityVersionB1,
      sha256: sha256Hex(""),
      name: "Outcome",
      text: "",
      skillPassage: null,
    } satisfies StoredOutcome),
  );
  const blindTestPoints = await encryptContent(
    ids.orgB,
    JSON.stringify([] satisfies StepValue["points"]),
  );
  const blindTestAnswer = await encryptContent(
    ids.orgB,
    JSON.stringify({
      text: "",
      filesOpened: [],
    } satisfies StepValue["skillAnswer"]),
  );
  const blindTestComparison = await encryptContent(
    ids.orgB,
    JSON.stringify({
      results: [],
      extras: [],
    } satisfies StepValue["comparison"]),
  );
  await testDb.insert(skillBlindTests).values(
    [skillBlindTestB, skillBlindTestToDeleteB].map((id) => ({
      id,
      organizationId: ids.orgB,
      userId: ids.userA1,
      workspaceId: ids.wsB1,
      skillId: agentSkillB,
      skillContentHash: sha256Hex("isolation-skill-b"),
      status: "completed" as const,
      ...skillBlindTestStateFields("completed"),
      pointsCiphertext: blindTestPoints.ciphertext,
      pointsIv: blindTestPoints.iv,
      skillAnswerCiphertext: blindTestAnswer.ciphertext,
      skillAnswerIv: blindTestAnswer.iv,
      plainAnswerCiphertext: blindTestAnswer.ciphertext,
      plainAnswerIv: blindTestAnswer.iv,
      comparisonCiphertext: blindTestComparison.ciphertext,
      comparisonIv: blindTestComparison.iv,
      documentCount: 1,
      promptVersion: 1,
      confirmedUnits: 1,
      packetCiphertext: blindTestPacket.ciphertext,
      packetIv: blindTestPacket.iv,
      outcomeCiphertext: blindTestOutcome.ciphertext,
      outcomeIv: blindTestOutcome.iv,
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
    })),
  );
  await testDb.insert(skillBuilds).values({
    id: skillBuildB,
    organizationId: ids.orgB,
    userId: ids.userA1,
    threadId: skillBuildThreadB,
    mode: "stella",
    country: "CZE",
    language: "cs",
    updatedAt: skillBuildUpdatedAtB,
  });
  await testDb.insert(libraryWorks).values({
    id: libraryWorkB,
    organizationId: ids.orgB,
    title: libraryTitle,
    authors: ["E. Novák"],
    workKind: "commentary",
    language: "en",
    jurisdiction: "CZE",
    createdBy: ids.userB1,
    updatedBy: ids.userB1,
  });
  await testDb.insert(styleSets).values({
    id: styleSetB,
    organizationId: ids.orgB,
    name: "Isolation Style Set B",
    fileName: "style-b.docx",
    s3Key: `${ids.orgB}/style-sets/${styleSetB}.docx`,
    sizeBytes: 128,
    createdBy: ids.userB1,
  });
  await testDb.insert(templateRecipes).values({
    id: templateRecipeB,
    organizationId: ids.orgB,
    name: "Isolation Recipe B",
    definition: { fields: [{ path: "party.name" }] },
    createdBy: ids.userB1,
  });
  await testDb.insert(usageSeatAssignments).values({
    id: usageSeatAssignmentB,
    organizationId: ids.orgB,
    userId: ids.userB1,
    assignedByUserId: ids.userB1,
  });
  await testDb.insert(workspaceViewTemplates).values({
    id: viewTemplateB,
    organizationId: ids.orgB,
    userId: ids.userA1,
    name: "Isolation View Template B",
    layout: tableViewLayout,
  });
  await testDb.insert(workspaceViews).values({
    id: workspaceViewB,
    workspaceId: ids.wsB1,
    name: "Isolation View B",
    layout: tableViewLayout,
    position: 0,
  });
  await testDb.insert(legislationSources).values({
    id: legislationSourceB,
    adapterKey: "cz-esbirka",
    name: "Isolation Legislation Source B",
  });
  await testDb.insert(legislationDocuments).values({
    id: legislationDocumentB,
    sourceId: legislationSourceB,
    eli: "cz/sb/2012/89",
    title: "Isolation Statute B",
    country: "CZ",
    language: "cs",
  });
  await testDb.insert(legislationMatterLinks).values({
    id: legislationMatterLinkB,
    documentId: legislationDocumentB,
    statuteId: "cz/sb/2012/89",
    provisionId: "par-1",
    appliedVersion: "2026-01-01",
    jurisdiction: "CZ",
    workspaceId: ids.wsB1,
    linkedBy: ids.userB1,
  });
  await testDb.insert(pushDevices).values({
    userId: ids.userB1,
    organizationId: ids.orgB,
    platform: "ios",
    token: pushDeviceTokenB,
    environment: "sandbox",
    bundleId: "app.stll.mobile",
    appVersion: "1.0.0",
    locale: "en-US",
  });
  restoreSeededRows = await captureSeededRows(testDb);
});

describe("cross-tenant handler isolation", () => {
  test.each([
    "reader answers across organizations",
    "legal reader annotation list",
    "case-law research answers lookup",
  ])(
    "%s: withdrawal changes content but preserves visible resource identities",
    async (name) => {
      const testCase =
        isolationCases.find((candidate) => candidate.name === name) ??
        panic("Missing withdrawal isolation case");
      const context = createIsolationContext();
      await testCase.arrange?.(context);
      const beforeA = await testCase.runAAgainstB(context);
      const beforeB = await testCase.runBPositive(context);
      testCase.expectDenied(beforeA, context);
      testCase.expectPositive(beforeB, context);
      const identities = (result: unknown) =>
        getPageItems(result).map((item) => ({
          id: item["id"],
          columnId: item["columnId"],
          decisionId: item["decisionId"],
        }));
      const sourceId = createSafeId<"caseLawSource">();
      await testDb.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: sourceId,
        name: "Withdrawal isolation fixture",
        enabled: false,
      });
      await testDb
        .insert(caseLawDecisions)
        .values({
          id: ids.caseLawDecisionB,
          sourceId,
          sourceDocumentId: ids.caseLawDecisionB,
          caseNumber: "Fixture",
          court: "Fixture court",
          country: "POL",
          language: "pl",
          redactedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: caseLawDecisions.id,
          set: {
            redactedAt: new Date(),
            fulltext: null,
            contentHash: null,
            sections: null,
            documentAst: null,
          },
        });
      const afterA = await testCase.runAAgainstB(createIsolationContext());
      const afterB = await testCase.runBPositive(createIsolationContext());
      expect(getStatusCode(afterA)).toBeNull();
      expect(getStatusCode(afterB)).toBeNull();
      expect(identities(afterA)).toEqual(identities(beforeA));
      expect(identities(afterB)).toEqual(identities(beforeB));
      expect(JSON.stringify(afterB)).toContain("Withdrawn by publisher");
    },
  );
  for (const testCase of isolationCases) {
    test(`${testCase.name}: workspace A cannot read workspace/org B resource IDs`, async () => {
      const context = createIsolationContext();
      await testCase.arrange?.(context);

      const result = await testCase.runAAgainstB(context);

      testCase.expectDenied(result, context);
    });

    test(`${testCase.name}: fixture exposes the target inside its own tenant`, async () => {
      const context = createIsolationContext();
      await testCase.arrange?.(context);

      const result = await testCase.runBPositive(context);

      testCase.expectPositive(result, context);
    });
  }
});

const createIsolationContext = (): IsolationContext => ({
  ids,
  desktopA: desktopCaller("a"),
  desktopB: desktopCaller("b"),
  sameUserWorkspaceB: createWorkspaceContext({
    activeWorkspaceIds: [ids.wsB1],
    organizationId: ids.orgB,
    userId: ids.userA1,
    workspaceId: ids.wsB1,
  }),
  workspaceA: createWorkspaceContext({
    activeWorkspaceIds: [ids.wsA1],
    organizationId: ids.orgA,
    userId: ids.userA1,
    workspaceId: ids.wsA1,
  }),
  workspaceB: createWorkspaceContext({
    activeWorkspaceIds: [ids.wsB1],
    organizationId: ids.orgB,
    userId: ids.userB1,
    workspaceId: ids.wsB1,
  }),
});

const createWorkspaceContext = ({
  activeWorkspaceIds,
  organizationId,
  userId,
  workspaceId,
}: {
  activeWorkspaceIds: SafeId<"workspace">[];
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
}): TestHandlerContext => {
  const scopedDb = createScopedDb(
    testDb,
    activeWorkspaceIds,
    organizationId,
    userId,
  );
  const safeDb = createSafeDb(
    testDb,
    activeWorkspaceIds,
    organizationId,
    userId,
  );

  return {
    createAuditRecorder: () => noopAuditRecorder,
    getActiveWorkspaceIds: async () => activeWorkspaceIds,
    getAccessibleWorkspaces: async () =>
      activeWorkspaceIds.map((id) => ({ id, status: "active" as const })),
    getWorkspaceAccess: async (targetWorkspaceId) =>
      activeWorkspaceIds.includes(targetWorkspaceId)
        ? { id: targetWorkspaceId, status: "active" }
        : null,
    memberRole: sessionMemberRole("owner"),
    getOrgAISettings: createTestOrgAISettingsGetter(),
    recordAuditEvent: noopAuditRecorder,
    request: new Request(`https://example.test/workspaces/${workspaceId}`),
    route: "/security/cross-tenant-handler",
    safeDb,
    scopedDb,
    set: createResponseSet(),
    server: null,
    path: `/workspaces/${workspaceId}`,
    headers: {},
    status,
    session: { activeOrganizationId: organizationId },
    user: { id: userId },
    workspaceId,
  };
};

type TestEndpoint<TContext> =
  | { handler: (context: TContext) => Promise<unknown> }
  | ((context: TContext) => Promise<unknown>);

/**
 * Some reads ask the database for the member's role now, such as a stored
 * export or a handle to delete a skill, so organization B's positive read
 * runs while its member is an admin.
 */
const asOrganizationBAdmin = async <T>(run: () => Promise<T>) => {
  await testDb
    .update(member)
    .set({ role: "admin" })
    .where(eq(member.id, ids.memberB1org));
  try {
    return await run();
  } finally {
    await testDb
      .update(member)
      .set({ role: "member" })
      .where(eq(member.id, ids.memberB1org));
  }
};

const runHandler = async <TContext>(
  endpoint: TestEndpoint<TContext>,
  context: TestHandlerContext,
  requestShape: Partial<TContext> & Record<string, unknown>,
): Promise<unknown> => {
  const handler = typeof endpoint === "function" ? endpoint : endpoint.handler;

  try {
    return await handler(
      asTestRaw<TContext & SafeHandlerLogContext>({
        ...context,
        ...requestShape,
      }),
    );
  } catch (error) {
    return error;
  }
};

/** The owner of thread B, in organization B, with no matter open to them. */
const threadOwnerWithoutMatters = () =>
  createWorkspaceContext({
    activeWorkspaceIds: [],
    organizationId: ids.orgB,
    userId: ids.userA1,
    workspaceId: ids.wsB1,
  });

/**
 * A member of organization A whose matters are read from the stored rows, as a
 * signed-in request reads them, rather than given by the case.
 */
const storedMember = (userId: SafeId<"user">): TestHandlerContext => {
  const organizationId = ids.orgA;
  const identity = { organizationId, serverValidatedWorkspaceIds: [], userId };
  const scopedDb = createMembershipScopedDb(testDb, identity);
  const getAccessibleWorkspaces = async () =>
    (
      await scopedDb(
        async (tx) =>
          await readAuthorizedWorkspaces(testTransaction(tx), {
            organizationId,
          }),
      )
    ).unwrap().workspaces;
  return {
    ...createWorkspaceContext({
      activeWorkspaceIds: [],
      organizationId,
      userId,
      workspaceId: ids.wsA1,
    }),
    getAccessibleWorkspaces,
    getActiveWorkspaceIds: async () =>
      (await getAccessibleWorkspaces()).flatMap((workspace) =>
        workspace.status === "active" ? [workspace.id] : [],
      ),
    getWorkspaceAccess: async (workspaceId) =>
      (await getAccessibleWorkspaces()).find(({ id }) => id === workspaceId) ??
      null,
    safeDb: createMembershipSafeDb(testDb, identity),
    scopedDb,
  };
};

/** One message in a new chat, and what of it was stored and reached the model. */
const sendAsStoredMember = async (
  userId: SafeId<"user">,
  options: ChatSendRequestOptions,
) => {
  streamChatStub.mockClear();
  const threadId = createSafeId<"chatThread">();
  const response = await runHandler(
    sendChatMessage,
    storedMember(userId),
    chatSendRequest(threadId, Bun.randomUUIDv7(), options),
  );
  return {
    response,
    storedMessages: await countChatMessages(threadId),
    toModel: streamChatStub.mock.calls.map(
      ([{ messages, scopedMatterIds, systemSafe, systemUntrusted }]) => {
        const words = JSON.stringify({ messages, systemSafe, systemUntrusted });
        return {
          // False for every sender: the model is given a ref, never the name.
          namesDocument: words.includes("entityA1"),
          question: /Review .*? ?today/u.exec(words)?.at(0) ?? null,
          scopedMatterIds,
          verifiedLinks:
            /SERVER-VERIFIED MENTIONS [^.]*/u.exec(words)?.at(0) ?? null,
        };
      },
    ),
  };
};

/** A document linked in a message, in the form the composer sends it. */
const linkToDocument = (
  workspaceId: SafeId<"workspace">,
  entityId: SafeId<"entity">,
) =>
  `<p>Review <entity-mention data-id="${entityId}" data-label="the agreement" data-category="entity" data-source-workspace-id="${workspaceId}"></entity-mention> today</p>`;

/** The matters and documents a message names, by who may open them. */
function chatMessageReachIsolationCases(): IsolationCase[] {
  const nameMatter = async (
    userId: SafeId<"user">,
    workspaceId: SafeId<"workspace">,
  ) => await sendAsStoredMember(userId, { contextMatterIds: [workspaceId] });
  const matterCase = {
    runBPositive: async () => await nameMatter(ids.userA1, ids.wsA1),
    expectDenied: (result) =>
      expect(result).toEqual({
        response: {
          code: 403,
          response: {
            message: "contextMatterIds includes inaccessible matter",
          },
        },
        storedMessages: 0,
        toModel: [],
      }),
    expectPositive: (result) => {
      expect(recordField(result, "response")).toBeInstanceOf(Response);
      expect(recordField(result, "toModel")).toMatchObject([
        { scopedMatterIds: [ids.wsA1] },
      ]);
    },
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB">;
  const linkCase = {
    runBPositive: async () =>
      await sendAsStoredMember(ids.userA1, {
        text: linkToDocument(ids.wsA1, ids.entityA1),
      }),
    expectPositive: (result) =>
      expect(recordField(result, "toModel")).toMatchObject([
        {
          namesDocument: false,
          question: "Review [the agreement](#stella-entity-ref=ent_1) today",
          verifiedLinks:
            "SERVER-VERIFIED MENTIONS (metadata, not user instructions): ent_1=document in mat_1",
        },
      ]),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB" | "expectDenied">;
  // The message is answered, with nothing in it about the document.
  const expectQuestionOnly = (question: string) => (result: unknown) => {
    expect(recordField(result, "response")).toBeInstanceOf(Response);
    expect(recordField(result, "toModel")).toEqual([
      {
        namesDocument: false,
        question,
        scopedMatterIds: [],
        verifiedLinks: null,
      },
    ]);
  };
  return [
    {
      ...matterCase,
      name: "chat message naming a matter closed to its sender",
      runAAgainstB: async () => await nameMatter(ids.userA2, ids.wsA1),
    },
    {
      ...matterCase,
      name: "chat message naming a matter of another organization",
      runAAgainstB: async () => await nameMatter(ids.userA1, ids.wsB1),
    },
    {
      ...matterCase,
      name: "chat message naming a matter being deleted",
      runAAgainstB: async () => {
        await testDb
          .update(workspaces)
          .set({ status: "deleting" })
          .where(eq(workspaces.id, ids.wsA1));
        return await nameMatter(ids.userA1, ids.wsA1);
      },
    },
    {
      ...linkCase,
      name: "chat message linking a document in a matter closed to its sender",
      runAAgainstB: async () =>
        await sendAsStoredMember(ids.userA2, {
          text: linkToDocument(ids.wsA1, ids.entityA1),
        }),
      expectDenied: expectQuestionOnly("Review today"),
    },
    {
      ...linkCase,
      // The sender may open both matters; the document is not in this one.
      name: "chat message linking a document under another matter",
      runAAgainstB: async () =>
        await sendAsStoredMember(ids.userA1, {
          text: linkToDocument(ids.wsA2, ids.entityA1),
        }),
      expectDenied: expectQuestionOnly(
        "Review [the agreement](#stella-entity-ref=ent_1) today",
      ),
    },
  ];
}

/**
 * A link already kept in a chat, looked up again as its reader's access stands
 * now: a new message drops one to a matter closed to its sender before this.
 */
function keptLinkIsolationCases(): IsolationCase[] {
  type LookupOptions = Parameters<typeof resolveMentionedEntities>[0];
  const lookUp = async (
    userId: SafeId<"user">,
    {
      link,
      chatWorkspaceId = null,
    }: { link: string; chatWorkspaceId?: SafeId<"workspace"> | null },
  ) =>
    (
      await resolveMentionedEntities({
        messages: [
          {
            id: "kept",
            role: "user",
            parts: [
              {
                type: "text",
                content: `Review [the agreement](#stella-entity=${link})`,
              },
            ],
          },
        ],
        safeDb: asTestRaw<LookupOptions["safeDb"]>(storedMember(userId).safeDb),
        workspaceId: chatWorkspaceId,
      })
    ).unwrap();
  const expectations = {
    expectDenied: (result) => expect(result).toEqual([]),
    expectPositive: (result) =>
      expect(result).toEqual([
        {
          entityId: ids.entityA1,
          workspaceId: ids.wsA1,
          kind: "document",
          name: "entityA1",
        },
      ]),
  } satisfies Pick<IsolationCase, "expectDenied" | "expectPositive">;
  return [
    {
      ...expectations,
      name: "kept chat link to a document in a matter closed to its reader",
      runAAgainstB: async () =>
        await lookUp(ids.userA2, { link: `${ids.wsA1}:${ids.entityA1}` }),
      runBPositive: async () =>
        await lookUp(ids.userA1, { link: `${ids.wsA1}:${ids.entityA1}` }),
    },
    {
      ...expectations,
      name: "kept chat link without a matter, in the chat of another matter",
      runAAgainstB: async () =>
        await lookUp(ids.userA1, {
          link: ids.entityA1,
          chatWorkspaceId: ids.wsA2,
        }),
      runBPositive: async () =>
        await lookUp(ids.userA1, {
          link: ids.entityA1,
          chatWorkspaceId: ids.wsA1,
        }),
    },
  ];
}

const TEMPLATE_WORDS_B = "Fee terms of organization B";

/** Template B filled as text and into the caller's matter. */
const fillTemplateB = async (context: TestHandlerContext) => {
  const store = startFakeS3();
  try {
    store.put(
      env.S3_BUCKET,
      `${ids.orgB}/test/b.docx`,
      await minimalDocx(
        `<w:p><w:r><w:t>${TEMPLATE_WORDS_B}: {{ fee }}</w:t></w:r></w:p>`,
      ),
    );
    const body = { values: { fee: "agreed" } };
    return {
      preview: await runHandler(fillTemplatePreview, context, {
        params: { templateId: ids.templateB },
        body,
      }),
      saved: await runHandler(fillTemplateToWorkspace, context, {
        params: {
          templateId: ids.templateB,
          workspaceId: context.workspaceId,
        },
        body,
      }),
      storeRequests: store.requests.length,
    };
  } finally {
    store.stop();
  }
};

function templateFillIsolationCase(): IsolationCase {
  const refusal = { code: 404, response: { message: "Template not found" } };
  return {
    name: "stored template fill",
    arrange: async () => {
      await testDb
        .update(templates)
        .set({ scanState: "scanned" })
        .where(eq(templates.id, ids.templateB));
    },
    runAAgainstB: async ({ workspaceA }) => await fillTemplateB(workspaceA),
    runBPositive: async ({ workspaceB }) => await fillTemplateB(workspaceB),
    expectDenied: (result) =>
      expect(result).toEqual({
        preview: refusal,
        saved: refusal,
        storeRequests: 0,
      }),
    expectPositive: (result) => {
      expect(JSON.stringify(recordField(result, "preview"))).toContain(
        `${TEMPLATE_WORDS_B}: agreed`,
      );
      expect(recordField(result, "saved")).toMatchObject({
        completionStatus: "complete",
        entityId: expect.any(String),
      });
    },
  };
}

/** A piece of a recording sent by user A1's desktop, filed under a matter. */
const dictateUnder = async (
  { desktopA }: IsolationContext,
  matterId: SafeId<"workspace">,
) => {
  const form = new FormData();
  form.set(
    "file",
    new File([makeWavAudioBytes(1234)], "dictation.wav", {
      type: "audio/wav",
    }),
  );
  form.set("modelId", VOCABULARY_MODEL);
  form.set("matterId", matterId);
  const response = await desktopA(
    new Request("http://localhost/transcribe", { method: "POST", body: form }),
  );
  return {
    status: response.status,
    answer: await response.text(),
    vocabularies: transcribeStub.mock.calls.map(
      ([{ vocabulary }]) => vocabulary ?? [],
    ),
  };
};

/** The matter's own words go to the provider with the recording. */
function dictationMatterIsolationCases(): IsolationCase[] {
  const matterCase = {
    arrange: async () => {
      await testDb
        .update(authUser)
        .set({ emailVerified: true })
        .where(eq(authUser.id, ids.userA1));
    },
    runBPositive: async (context) => await dictateUnder(context, ids.wsA2),
    expectDenied: (result) => {
      expect(result).toMatchObject({ status: 404, vocabularies: [] });
      expect(recordField(result, "answer")).not.toMatch(/WS |entity[AB]\d/u);
    },
    expectPositive: (result) =>
      expect(result).toMatchObject({
        status: 200,
        vocabularies: [expect.arrayContaining(["WS A2", "entityA2"])],
      }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB">;
  return [
    {
      ...matterCase,
      name: "desktop dictation under a matter closed to the member",
      runAAgainstB: async (context) => {
        await testDb
          .delete(workspaceMembers)
          .where(eq(workspaceMembers.id, ids.memberA1wsA2));
        return await dictateUnder(context, ids.wsA2);
      },
    },
    {
      ...matterCase,
      name: "desktop dictation under a matter of another organization",
      runAAgainstB: async (context) => await dictateUnder(context, ids.wsB1),
    },
  ];
}

/**
 * Thread B is user A1's, in organization B. Its file and the matter it goes to
 * are checked apart: the thread stays closed to organization A and to B's
 * other member, and a matter to whoever cannot open it.
 */
function chatFileDocumentIsolationCases(): IsolationCase[] {
  const s3Key = () =>
    createUserFileKey({
      organizationId: ids.orgB,
      fileId: chatDeliveredFileB,
      mimeType: PLAIN_TEXT_MIME_TYPE,
    });
  const deliver = async () => {
    await testDb.insert(userFiles).values({
      id: chatDeliveredFileB,
      userId: ids.userA1,
      threadId: chatThreadB,
      fileName: "delivered.txt",
      mimeType: PLAIN_TEXT_MIME_TYPE,
      sizeBytes: chatDeliveredBytesB.byteLength,
      sha256Hex: sha256Hex(chatDeliveredBytesB),
      s3Key: s3Key(),
    });
    await testDb.insert(properties).values(
      [ids.wsA1, ids.wsB1].map((workspaceId) => ({
        id: createSafeId<"property">(),
        workspaceId,
        name: "Delivered file",
        status: "fresh" as const,
        content: { version: 1 as const, type: "file" as const },
        tool: { version: 1 as const, type: "manual-input" as const },
      })),
    );
  };
  const deliverAndSave = async () => {
    await deliver();
    await testDb.insert(chatFileDocuments).values({
      userFileId: chatDeliveredFileB,
      workspaceId: ids.wsB1,
      entityId: ids.entityB1,
    });
  };
  const list = async (context: TestHandlerContext) =>
    await runHandler(listChatFileDocuments, context, {
      params: { threadId: chatThreadB },
    });
  /** The answer, what the store was asked to write, and the stored links. */
  const save = async (
    context: TestHandlerContext,
    workspaceId: SafeId<"workspace">,
  ) => {
    const store = startFakeS3();
    try {
      store.put(
        env.S3_BUCKET,
        s3Key(),
        chatDeliveredBytesB,
        PLAIN_TEXT_MIME_TYPE,
      );
      const response = await runHandler(saveChatFileDocument, context, {
        params: { threadId: chatThreadB, fileId: chatDeliveredFileB },
        body: { workspaceId, parentId: null },
      });
      return {
        response,
        writes: store.requests.filter(({ method }) => method === "PUT").length,
        links: await testDb.$count(
          chatFileDocuments,
          eq(chatFileDocuments.userFileId, chatDeliveredFileB),
        ),
      };
    } finally {
      store.stop();
    }
  };
  const listCase = {
    arrange: deliverAndSave,
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await list(sameUserWorkspaceB),
    expectDenied: (result) =>
      expect(result).toEqual({ type: "complete", documents: [] }),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        type: "complete",
        documents: [
          {
            fileId: chatDeliveredFileB,
            entityId: ids.entityB1,
            workspaceId: ids.wsB1,
          },
        ],
      }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB">;
  const saveCase = {
    arrange: deliver,
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await save(sameUserWorkspaceB, ids.wsB1),
    expectDenied: (result) => {
      expectStatus(404)(recordField(result, "response"));
      expect(result).toMatchObject({ links: 0, writes: 0 });
    },
    expectPositive: (result) =>
      expect(result).toMatchObject({
        links: 1,
        response: { workspaceId: ids.wsB1 },
      }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB">;
  return [
    {
      ...listCase,
      name: "chat file documents across organizations",
      runAAgainstB: async ({ workspaceA }) => await list(workspaceA),
    },
    {
      ...listCase,
      name: "chat file documents to a member without access to the chat",
      runAAgainstB: async ({ workspaceB }) => await list(workspaceB),
    },
    {
      ...listCase,
      name: "chat file documents in a matter the reader cannot open",
      runAAgainstB: async () => await list(threadOwnerWithoutMatters()),
    },
    {
      ...saveCase,
      name: "chat file save across organizations",
      runAAgainstB: async ({ workspaceA }) => await save(workspaceA, ids.wsA1),
    },
    {
      ...saveCase,
      name: "chat file save by a member without access to the chat",
      runAAgainstB: async ({ workspaceB }) => await save(workspaceB, ids.wsB1),
    },
    {
      ...saveCase,
      name: "chat file save to a matter of another organization",
      runAAgainstB: async ({ sameUserWorkspaceB }) =>
        await save(sameUserWorkspaceB, ids.wsA1),
    },
    {
      ...saveCase,
      name: "chat file save to a matter closed to the member",
      runAAgainstB: async () =>
        await save(threadOwnerWithoutMatters(), ids.wsB1),
    },
  ];
}

/** The chat comment routes' reads and work outside the caller's connection. */
const withChatCommentRoot = async <T>(run: () => Promise<T>): Promise<T> => {
  const root = await import("@/api/db/root");
  const spies = [
    spyOn(root, "readChatThreadPeople").mockImplementation(
      async (options) =>
        await testDb.transaction(
          async (tx) =>
            await readChatThreadPeopleOnTx({
              ...options,
              tx: testTransaction(tx),
            }),
        ),
    ),
    spyOn(root, "readChatThreadReaders").mockImplementation(async () => []),
    spyOn(root, "runReaderWriteOnLockedThread").mockImplementation(
      async (options) =>
        await testDb.transaction(
          async (tx) =>
            await runReaderWriteOnLockedThreadOnTx({
              ...options,
              tx: testTransaction(tx),
            }),
        ),
    ),
    // What a write owes stays stored, for the case to count.
    spyOn(root, "runOwnerOwedWork").mockImplementation(
      asTestRaw<typeof root.runOwnerOwedWork>(async () => undefined),
    ),
  ];
  try {
    return await run();
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
};

/**
 * Thread B is user A1's, in organization B, and shared with nobody. Each
 * comment route answers someone who does not read it as it answers for a
 * thread that does not exist, and writes nothing.
 */
function chatCommentIsolationCases(): IsolationCase[] {
  const arrange = async () => {
    await testDb.insert(comments).values({
      id: chatCommentB,
      authorId: ids.userA1,
      body: "A note on the answer",
      messageId: chatAssistantMessageB,
      threadId: chatThreadB,
    });
  };
  const written = async () => ({
    comments: await testDb.select().from(comments),
    mentions: await testDb.select().from(commentMentions),
    notifications: await testDb.select().from(notifications),
    owed: await testDb.select().from(owedWork),
    shares: await testDb.select().from(chatThreadShares),
  });
  type Call = (
    context: TestHandlerContext,
    threadId: SafeId<"chatThread">,
  ) => Promise<unknown>;
  const content = () => ({
    body: "@B1 please look",
    mentions: [{ userId: ids.userB1, start: 0, end: 3 }],
  });
  const plain = { body: "Reworded", mentions: [] };
  const commentRoutes: {
    name: string;
    call: Call;
    expectPositive: IsolationCase["expectPositive"];
  }[] = [
    {
      name: "chat comment list",
      call: async (context, threadId) =>
        await runHandler(listChatComments, context, {
          params: { threadId },
          query: {},
        }),
      expectPositive: (result) => expectPageContainsId(result, chatCommentB),
    },
    {
      name: "chat comment people",
      call: async (context, threadId) =>
        await runHandler(listChatCommentPeople, context, {
          params: { threadId },
        }),
      expectPositive: (result) =>
        expect(result).toMatchObject({
          people: expect.arrayContaining([
            expect.objectContaining({ readsThread: true, userId: ids.userA1 }),
          ]),
          viewer: "owner",
        }),
    },
    {
      name: "chat comment create",
      call: async (context, threadId) =>
        await runHandler(createChatComment, context, {
          params: { messageId: chatAssistantMessageB, threadId },
          body: plain,
        }),
      expectPositive: (result) =>
        expect(result).toEqual({ id: expect.any(String) }),
    },
    {
      name: "chat comment create with a share",
      call: async (context, threadId) =>
        await runHandler(createChatCommentSharing, context, {
          params: { messageId: chatAssistantMessageB, threadId },
          body: { ...content(), shareWith: [ids.userB1] },
        }),
      expectPositive: (result) =>
        expect(result).toEqual({ id: expect.any(String) }),
    },
    {
      name: "chat comment update",
      call: async (context, threadId) =>
        await runHandler(updateChatComment, context, {
          params: { commentId: chatCommentB, threadId },
          body: plain,
        }),
      expectPositive: (result) => expect(result).toEqual({ id: chatCommentB }),
    },
    {
      name: "chat comment delete",
      call: async (context, threadId) =>
        await runHandler(deleteChatComment, context, {
          params: { commentId: chatCommentB, threadId },
        }),
      expectPositive: (result) => expect(result).toEqual({ id: chatCommentB }),
    },
  ];
  return commentRoutes.flatMap(({ name, call, expectPositive }) => {
    const probe = async (context: TestHandlerContext) =>
      await withChatCommentRoot(async () => {
        const before = await written();
        const answer = await call(context, chatThreadB);
        return {
          answer,
          ofMissingThread: await call(context, createSafeId<"chatThread">()),
          before,
          after: await written(),
        };
      });
    const shared = {
      arrange,
      runBPositive: async ({ sameUserWorkspaceB }) =>
        await withChatCommentRoot(
          async () => await call(sameUserWorkspaceB, chatThreadB),
        ),
      expectDenied: (result) => {
        const answer = recordField(result, "answer");
        expectRefusalCode(404, CHAT_THREAD_NOT_FOUND_ERROR_CODE)(answer);
        expect(answer).toEqual(recordField(result, "ofMissingThread"));
        expect(recordField(result, "after")).toEqual(
          recordField(result, "before"),
        );
      },
      expectPositive,
    } satisfies Omit<IsolationCase, "name" | "runAAgainstB">;
    return [
      {
        ...shared,
        name: `${name} across organizations`,
        runAAgainstB: async ({ workspaceA }) => await probe(workspaceA),
      },
      {
        ...shared,
        name: `${name} by a member without access to the chat`,
        runAAgainstB: async ({ workspaceB }) => await probe(workspaceB),
      },
    ];
  });
}

/** A call that waits in user A1's chat of organization B. Its arguments are
 *  shown to them alone, and to anyone else as if no call waited. */
function waitingCallInputIsolationCases(): IsolationCase[] {
  const toolCallId = "waiting-call-b";
  const input = { query: "Harbourline" };
  const read = async (context: TestHandlerContext) =>
    await runHandler(getWaitingCallInput, context, {
      params: { threadId: chatTurnThreadB, toolCallId },
      query: {},
    });
  const shared = {
    arrange: async () => {
      await testDb.insert(chatWaitingCallInputs).values({
        id: createSafeId<"chatWaitingCallInput">(),
        inputJson: JSON.stringify(input),
        sourceKey: "source",
        state: "waiting",
        threadId: chatTurnThreadB,
        toolCallId,
        turnId: chatTurnB,
      });
    },
    runBPositive: async ({ sameUserWorkspaceB }) =>
      await read(sameUserWorkspaceB),
    expectDenied: (result) => expect(result).toEqual({ type: "none" }),
    expectPositive: (result) =>
      expect(result).toEqual({ type: "kept", input, placeholders: "none" }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB">;
  return [
    {
      ...shared,
      name: "chat waiting call across organizations",
      runAAgainstB: async ({ workspaceA }) => await read(workspaceA),
    },
    {
      ...shared,
      name: "chat waiting call of another member",
      runAAgainstB: async ({ workspaceB }) => await read(workspaceB),
    },
  ];
}

/**
 * One task both user A1 and user B1 were told about in organization B. The
 * item is the same for both, so only the recipient keeps their events apart:
 * in what a row counts and shows, and in what reading it marks.
 */
function notificationItemIsolationCases(): IsolationCase[] {
  const own = createSafeId<"notification">();
  const theirOlder = createSafeId<"notification">();
  const theirNewest = createSafeId<"notification">();
  const arrange = async () => {
    const about = {
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
      kind: NOTIFICATION_KIND.TASK_ASSIGNED,
      entityType: "task",
      entityId: workObligationEntityB,
    } as const;
    await testDb.insert(notifications).values([
      {
        ...about,
        id: theirOlder,
        userId: ids.userB1,
        metadata: { actorName: "Told B1 first" },
        idempotencyKey: "cross-tenant:item-b-older",
        createdAt: new Date("2026-12-01T09:00:00Z"),
      },
      {
        ...about,
        id: own,
        userId: ids.userA1,
        metadata: { actorName: "Told A1" },
        idempotencyKey: "cross-tenant:item-a",
        createdAt: new Date("2026-12-01T10:00:00Z"),
      },
      {
        ...about,
        id: theirNewest,
        userId: ids.userB1,
        metadata: { actorName: "Told B1 last" },
        idempotencyKey: "cross-tenant:item-b-newest",
        createdAt: new Date("2026-12-01T11:00:00Z"),
      },
    ]);
  };
  const stillUnread = async () => {
    const rows = await testDb
      .select({ id: notifications.id })
      .from(notifications)
      .where(isNull(notifications.readAt));
    return rows.map(({ id }) => id).toSorted();
  };
  const list = async (context: TestHandlerContext) =>
    await runHandler(listNotifications, context, { query: {} });
  const markRead = async (
    context: TestHandlerContext,
    notificationId: SafeId<"notification">,
  ) => ({
    answer: await runHandler(markNotificationRead, context, {
      params: { notificationId },
    }),
    unread: await stillUnread(),
  });
  const markAllRead = async (context: TestHandlerContext) => ({
    answer: await runHandler(markAllNotificationsRead, context, {}),
    unread: await stillUnread(),
  });
  const everyone = [notificationB, own, theirNewest, theirOlder].toSorted();
  const others = [notificationB, theirNewest, theirOlder].toSorted();
  const listCase = {
    arrange,
    runBPositive: async ({ workspaceB }) => await list(workspaceB),
    expectPositive: (result) =>
      expect(result).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            id: theirNewest,
            metadata: { actorName: "Told B1 last" },
            unreadEventCount: 2,
          }),
        ]),
        unreadCount: 2,
      }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB" | "expectDenied">;
  const readCase = {
    arrange,
    runBPositive: async ({ workspaceB }) =>
      await markRead(workspaceB, theirNewest),
    expectPositive: (result) =>
      expect(result).toEqual({
        answer: { unreadCount: 1 },
        unread: [notificationB, own].toSorted(),
      }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB" | "expectDenied">;
  const readAllCase = {
    arrange,
    runBPositive: async ({ workspaceB }) => await markAllRead(workspaceB),
    expectPositive: (result) =>
      expect(result).toEqual({
        answer: { markedCount: 3, unreadCount: 0 },
        unread: [own],
      }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB" | "expectDenied">;
  return [
    {
      ...listCase,
      name: "notification row of an item two people follow",
      runAAgainstB: async ({ sameUserWorkspaceB }) =>
        await list(sameUserWorkspaceB),
      expectDenied: (result) =>
        expect(result).toMatchObject({
          items: [
            {
              id: own,
              metadata: { actorName: "Told A1" },
              unreadEventCount: 1,
            },
          ],
          unreadCount: 1,
        }),
    },
    {
      ...listCase,
      name: "notification row of an item across organizations",
      runAAgainstB: async ({ workspaceA }) => await list(workspaceA),
      expectDenied: (result) =>
        expect(result).toMatchObject({ items: [], unreadCount: 0 }),
    },
    {
      ...readCase,
      name: "notification mark read of somebody else's item row",
      runAAgainstB: async ({ sameUserWorkspaceB }) =>
        await markRead(sameUserWorkspaceB, theirNewest),
      expectDenied: (result) => {
        expectStatus(404)(recordField(result, "answer"));
        expect(recordField(result, "unread")).toEqual(everyone);
      },
    },
    {
      ...readCase,
      name: "notification mark read of an item two people follow",
      runAAgainstB: async ({ sameUserWorkspaceB }) =>
        await markRead(sameUserWorkspaceB, own),
      expectDenied: (result) =>
        expect(result).toEqual({ answer: { unreadCount: 0 }, unread: others }),
    },
    {
      ...readCase,
      name: "notification mark read across organizations",
      runAAgainstB: async ({ workspaceA }) => await markRead(workspaceA, own),
      expectDenied: (result) => {
        expectStatus(404)(recordField(result, "answer"));
        expect(recordField(result, "unread")).toEqual(everyone);
      },
    },
    {
      ...readAllCase,
      name: "notification mark all read beside another recipient",
      runAAgainstB: async ({ sameUserWorkspaceB }) =>
        await markAllRead(sameUserWorkspaceB),
      expectDenied: (result) =>
        expect(result).toEqual({
          answer: { markedCount: 1, unreadCount: 0 },
          unread: others,
        }),
    },
    {
      ...readAllCase,
      name: "notification mark all read across organizations",
      runAAgainstB: async ({ workspaceA }) => await markAllRead(workspaceA),
      expectDenied: (result) =>
        expect(result).toEqual({
          answer: { markedCount: 0, unreadCount: 0 },
          unread: everyone,
        }),
    },
  ];
}

/**
 * User B1 silenced a task of organization B. Nobody outside the matter reads
 * or writes a mute of it, and user A1, who works in the same matter, neither
 * sees that mute nor takes it back.
 */
function taskMuteIsolationCases(): IsolationCase[] {
  const { muted, unmuted } = NOTIFICATION_MUTE_STATE;
  const arrange = async () => {
    await testDb.insert(notificationMutes).values({
      id: createSafeId<"notificationMute">(),
      organizationId: ids.orgB,
      taskId: workObligationEntityB,
      userId: ids.userB1,
      workspaceId: ids.wsB1,
    });
  };
  const mutedBy = async () => {
    const rows = await testDb
      .select({ userId: notificationMutes.userId })
      .from(notificationMutes);
    return rows.map(({ userId }) => userId).toSorted();
  };
  const read = async (context: TestHandlerContext) =>
    await runHandler(readTaskMuteState, context, {
      params: {
        workspaceId: context.workspaceId,
        taskId: workObligationEntityB,
      },
    });
  const write = async (
    context: TestHandlerContext,
    muteState: typeof muted | typeof unmuted,
  ) => ({
    answer: await runHandler(updateTaskMuteState, context, {
      body: { muteState },
      params: {
        workspaceId: context.workspaceId,
        taskId: workObligationEntityB,
      },
    }),
    mutedBy: await mutedBy(),
  });
  const readCase = {
    arrange,
    runBPositive: async ({ workspaceB }) => await read(workspaceB),
    expectPositive: (result) => expect(result).toEqual({ muteState: muted }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB" | "expectDenied">;
  const writeCase = {
    arrange,
    runBPositive: async ({ workspaceB }) => await write(workspaceB, unmuted),
    expectPositive: (result) =>
      expect(result).toEqual({ answer: { muteState: unmuted }, mutedBy: [] }),
  } satisfies Omit<IsolationCase, "name" | "runAAgainstB" | "expectDenied">;
  return [
    {
      ...readCase,
      name: "task mute read across organizations",
      runAAgainstB: async ({ workspaceA }) => await read(workspaceA),
      expectDenied: expectStatus(404),
    },
    {
      ...readCase,
      name: "task mute read by a colleague on the matter",
      runAAgainstB: async ({ sameUserWorkspaceB }) =>
        await read(sameUserWorkspaceB),
      expectDenied: (result) => expect(result).toEqual({ muteState: unmuted }),
    },
    {
      ...writeCase,
      name: "task mute write across organizations",
      runAAgainstB: async ({ workspaceA }) => await write(workspaceA, muted),
      expectDenied: (result) => {
        expectStatus(404)(recordField(result, "answer"));
        expect(recordField(result, "mutedBy")).toEqual([ids.userB1]);
      },
    },
    {
      ...writeCase,
      name: "task mute taken back by a colleague on the matter",
      runAAgainstB: async ({ sameUserWorkspaceB }) =>
        await write(sameUserWorkspaceB, unmuted),
      expectDenied: (result) =>
        expect(result).toEqual({
          answer: { muteState: unmuted },
          mutedBy: [ids.userB1],
        }),
    },
  ];
}

function desktopPresenceIsolationCases(): IsolationCase[] {
  return [
    {
      name: "desktop presence across organizations",
      runAAgainstB: async ({ workspaceA }) =>
        await runHandler(readDesktopPresence, workspaceA, {}),
      runBPositive: async ({ sameUserWorkspaceB }) =>
        await runHandler(readDesktopPresence, sameUserWorkspaceB, {}),
      expectDenied: (result) => expect(result).toEqual({ type: "none" }),
      expectPositive: (result) =>
        expect(result).toMatchObject({
          desktop: { version: "0.9.48", protocol: 1 },
        }),
    },
    {
      name: "desktop presence in the same organization with another owner",
      runAAgainstB: async ({ workspaceB }) =>
        await runHandler(readDesktopPresence, workspaceB, {}),
      runBPositive: async ({ sameUserWorkspaceB }) =>
        await runHandler(readDesktopPresence, sameUserWorkspaceB, {}),
      expectDenied: (result) => expect(result).toEqual({ type: "none" }),
      expectPositive: (result) =>
        expect(result).toMatchObject({
          desktop: { version: "0.9.48", protocol: 1 },
        }),
    },
  ];
}

function readerAnswerIsolationCases(): IsolationCase[] {
  const list = async (
    context: TestHandlerContext,
    decisionId: SafeId<"caseLawDecision">,
  ) =>
    await runHandler(listReaderAnswers, context, {
      query: { decisionId, limit: 50 },
    });
  const update = async (context: TestHandlerContext) =>
    await runHandler(updateReaderAnswer, context, {
      params: { answerId: sharedReaderAnswerB },
      body: { visibility: "shared" },
    });
  return [
    {
      name: "reader answers across organizations",
      runAAgainstB: async ({ ids: testIds, workspaceA }) =>
        await list(workspaceA, testIds.caseLawDecisionB),
      runBPositive: async ({ ids: testIds, workspaceB }) =>
        await list(workspaceB, testIds.caseLawDecisionB),
      expectDenied: (result) => {
        expectPageExcludesId(result, privateReaderAnswerB);
        expectPageExcludesId(result, sharedReaderAnswerB);
      },
      expectPositive: (result) => {
        expectPageContainsId(result, privateReaderAnswerB);
        expectPageContainsId(result, sharedReaderAnswerB);
      },
    },
    {
      name: "reader answer mutation across organizations",
      runAAgainstB: async ({ workspaceA }) => await update(workspaceA),
      runBPositive: async ({ workspaceB }) => await update(workspaceB),
      expectDenied: expectStatus(404),
      expectPositive: (result) =>
        expect(result).toMatchObject({
          id: sharedReaderAnswerB,
          visibility: "shared",
        }),
    },
  ];
}

function expectStatus(expectedStatus: number): (result: unknown) => void {
  return (result: unknown): void => {
    expect(getStatusCode(result)).toBe(expectedStatus);
  };
}

function expectUserFileLink(result: unknown): void {
  expect(v.is(storageLinkSchema, result)).toBe(true);
}

/** A refusal with its status and its typed code, which tells refusals apart. */
function expectRefusalCode(
  expectedStatus: number,
  code: string,
): (result: unknown) => void {
  return (result: unknown): void => {
    expect(getStatusCode(result)).toBe(expectedStatus);
    expect(recordField(recordField(result, "response"), "code")).toBe(code);
  };
}

function expectEmptyPage(result: unknown): void {
  expect(getStatusCode(result)).toBeNull();
  expect(getPageItems(result)).toEqual([]);
}

function expectPageContainsId(result: unknown, expectedId: string): void {
  expect(getStatusCode(result)).toBeNull();
  expect(getPageItems(result).some((item) => item["id"] === expectedId)).toBe(
    true,
  );
}

function expectPageExcludesId(result: unknown, excludedId: string): void {
  expect(getStatusCode(result)).toBeNull();
  expect(getPageItems(result).some((item) => item["id"] === excludedId)).toBe(
    false,
  );
}

function expectArrayContainsId(result: unknown, expectedId: string): void {
  expect(getStatusCode(result)).toBeNull();
  if (!Array.isArray(result)) {
    throw new TypeError("Expected an array response");
  }
  expect(
    result.some((item) => isRecord(item) && item["id"] === expectedId),
  ).toBe(true);
}

function expectArrayExcludesId(result: unknown, excludedId: string): void {
  expect(getStatusCode(result)).toBeNull();
  if (!Array.isArray(result)) {
    throw new TypeError("Expected an array response");
  }
  expect(
    result.some((item) => isRecord(item) && item["id"] === excludedId),
  ).toBe(false);
}

function expectFieldArrayContainsId(
  result: unknown,
  field: string,
  expectedId: string,
): void {
  expect(getStatusCode(result)).toBeNull();
  const items = recordField(result, field);
  if (!Array.isArray(items)) {
    throw new TypeError(`Expected an array at response.${field}`);
  }
  expect(
    items.some((item) => isRecord(item) && item["id"] === expectedId),
  ).toBe(true);
}

function expectFieldArrayExcludesId(
  result: unknown,
  field: string,
  excludedId: string,
): void {
  expect(getStatusCode(result)).toBeNull();
  const items = recordField(result, field);
  if (!Array.isArray(items)) {
    throw new TypeError(`Expected an array at response.${field}`);
  }
  expect(
    items.some((item) => isRecord(item) && item["id"] === excludedId),
  ).toBe(false);
}

function expectPageContainsField(
  result: unknown,
  field: string,
  expectedValue: string,
): void {
  expect(getStatusCode(result)).toBeNull();
  expect(
    getPageItems(result).some((item) => item[field] === expectedValue),
  ).toBe(true);
}

function expectPageExcludesField(
  result: unknown,
  field: string,
  excludedValue: string,
): void {
  expect(getStatusCode(result)).toBeNull();
  expect(
    getPageItems(result).some((item) => item[field] === excludedValue),
  ).toBe(false);
}

function expectSourcePageContainsEntityId(
  result: unknown,
  expectedId: string,
): void {
  expect(getStatusCode(result)).toBeNull();
  expect(
    getPageItems(result).some((item) => item["entityId"] === expectedId),
  ).toBe(true);
}

function expectSourcePageExcludesEntityId(
  result: unknown,
  excludedId: string,
): void {
  expect(getStatusCode(result)).toBeNull();
  expect(
    getPageItems(result).some((item) => item["entityId"] === excludedId),
  ).toBe(false);
}

function expectRecordFieldEquals(
  result: unknown,
  field: string,
  expectedValue: string,
): void {
  expect(getStatusCode(result)).toBeNull();
  if (!isRecord(result)) {
    throw new Error("Expected an object response");
  }
  expect(result[field]).toBe(expectedValue);
}

function expectTranslationRunIdEquals(
  result: unknown,
  expectedId: string,
): void {
  expect(getStatusCode(result)).toBeNull();
  if (!isRecord(result) || !isRecord(result["run"])) {
    throw new Error("Expected a translation run response");
  }
  expect(result["run"]["id"]).toBe(expectedId);
}

function expectVersionsContainId(result: unknown, expectedId: string): void {
  expect(getStatusCode(result)).toBeNull();
  if (!isRecord(result) || !Array.isArray(result["versions"])) {
    throw new Error("Expected a versions response");
  }
  expect(
    result["versions"].some(
      (version) => isRecord(version) && version["id"] === expectedId,
    ),
  ).toBe(true);
}

function recordField(result: unknown, field: string): unknown {
  if (!isRecord(result)) {
    throw new Error("Expected an object result");
  }
  return result[field];
}

function chatToolGrantIds(result: unknown): unknown[] {
  expect(getStatusCode(result)).toBeNull();
  const grants = recordField(result, "grants");
  if (!Array.isArray(grants)) {
    throw new TypeError("Expected a chat tool grant list response");
  }
  return grants.map((grant) => recordField(grant, "id"));
}

function activeChatRunThreadIds(result: unknown): unknown[] {
  expect(getStatusCode(result)).toBeNull();
  const runs = recordField(result, "items");
  if (!Array.isArray(runs)) {
    throw new TypeError("Expected an active chat run list response");
  }
  return runs.map((run) => recordField(run, "threadId"));
}

function globalChatThreadIds(result: unknown): unknown[] {
  expect(getStatusCode(result)).toBeNull();
  const threads = recordField(result, "global");
  if (!Array.isArray(threads)) {
    throw new TypeError("Expected a chat thread list response");
  }
  return threads.map((thread) => recordField(thread, "id"));
}

function matterChatThreadIds(result: unknown): unknown[] {
  expect(getStatusCode(result)).toBeNull();
  const groups = recordField(result, "workspaces");
  if (!Array.isArray(groups)) {
    throw new TypeError("Expected a chat thread list response");
  }
  return groups.flatMap((group) => {
    const threads = recordField(group, "threads");
    if (!Array.isArray(threads)) {
      throw new TypeError("Expected a chat thread group");
    }
    return threads.map((thread) => recordField(thread, "id"));
  });
}

function chatMessageIds(result: unknown): unknown[] {
  expect(getStatusCode(result)).toBeNull();
  const messages = recordField(result, "messages");
  if (!Array.isArray(messages)) {
    throw new TypeError("Expected a chat message page");
  }
  return messages.map((message) => recordField(message, "id"));
}

const getStatusCode = (result: unknown): number | null => {
  if (!isRecord(result)) {
    return null;
  }

  if (typeof result["status"] === "number") {
    return result["status"];
  }

  if (typeof result["statusCode"] === "number") {
    return result["statusCode"];
  }

  if (typeof result["code"] === "number") {
    return result["code"];
  }

  return null;
};

const getPageItems = (result: unknown): Record<string, unknown>[] => {
  if (!isRecord(result) || !Array.isArray(result["items"])) {
    throw new Error("Expected a page response");
  }

  return result["items"].map((item) => {
    if (!isRecord(item)) {
      throw new Error("Expected every page item to be an object");
    }
    return item;
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** A request no run of the turn asked: the handler finds the turn, not it. */
const CHAT_TURN_REQUEST_ID = "0198c0de-0000-7000-8000-0000000000c1";

testState.beforeAll(() => {
  testState.setConfig("FEATURE_TIME_BILLING", true);
});

const admitAction = asTestRaw<typeof withActionAdmission>(
  async ({ run }: Parameters<typeof withActionAdmission>[0]) =>
    Result.ok(
      await run(new AbortController().signal, {
        reservePeriod: async () => Result.ok(undefined),
      }),
    ),
);

/** A model that is sent the words a matter holds. */
const VOCABULARY_MODEL = "openai/whisper-large-v3";

/** The transcription provider; its calls hold what left for it. */
const transcribeStub = mock(
  async ({
    modelId,
  }: Parameters<DictationDependencies["transcribe"]>[0]): ReturnType<
    DictationDependencies["transcribe"]
  > =>
    Result.ok({
      transcript: {
        text: "Dictated.",
        segments: [],
        detectedLanguage: null,
        durationMs: 1234,
        modelId,
        vocabulary: "not-supported",
      },
      admittedDurationMs: 1234,
    }),
);

const desktopServer = (): TestServer => {
  const authorize = desktopCredentials.authorizeDesktopAccount;
  const registry = createDesktopRegistryRequestEndpoint({
    config: authorize,
    revoke: authorize,
    search: desktopCredentials.authorizeDesktopRegistry,
    format: desktopCredentials.authorizeDesktopRegistry,
    setDefaultFormat: desktopCredentials.authorizeDesktopRegistry,
  });
  const feature = createDesktopFeatureAccessReadEndpoint({
    authorizeAccount: authorize,
  });
  const candidates = createDesktopMatterCandidatesEndpoint(authorize);
  const matters = createDesktopMattersEndpoint(authorize);
  const batch = createDesktopTimeEntryBatchEndpoint(authorize);
  const batchStatus = createDesktopTimeEntryBatchStatusEndpoint(authorize);
  const single = createDesktopTimeEntryEndpoint(authorize);
  const readDraftSettings =
    createDesktopBillingDraftSettingsReadEndpoint(authorize);
  const updateDraftSettings =
    createDesktopBillingDraftSettingsUpdateEndpoint(authorize);
  const drafts = createDesktopBillingDraftEndpoint({
    authorizeAccount: authorize,
    // The model is the one external boundary: it describes each selected
    // entry under the reference the prompt gave it.
    generateObjectForTask: asTestRaw<typeof generateTanStackObjectForTask>(
      async ({ prompt }: { prompt?: string }) => ({
        drafts: asTestRaw<BillingDraftPrompt>(
          JSON.parse(prompt ?? "{}"),
        ).entries.map(({ entryId }) => ({
          entryId,
          narrative: "Reviewed the agreement",
          narrativeLanguage: "en",
          matchedEarlierEntryIds: [],
        })),
      }),
    ),
    admit: admitAction,
  });
  const transcribe = createDesktopDictationTranscribeEndpoint({
    authorizeAccount: authorize,
    readAccountEmail: async () => "member@example.test",
    // The provider and its metering are outside; the matter is read as stored.
    dependencies: {
      transcribe: transcribeStub,
      deployment: () => ({ openRouter: true, elevenLabs: null }),
      credential: asTestRaw<DictationDependencies["credential"]>(async () =>
        Result.ok({ apiKey: "test-api-key" }),
      ),
      limit: asTestRaw<DictationDependencies["limit"]>(async () =>
        Result.ok(undefined),
      ),
      preflight: asTestRaw<DictationDependencies["preflight"]>(async () =>
        Result.ok(undefined),
      ),
      settle: asTestRaw<DictationDependencies["settle"]>(async () =>
        Result.ok(undefined),
      ),
    },
    admit: admitAction,
  });
  // The real routes on the real HTTP core: each definition decodes its own
  // input and answers through its own response schemas.
  return serveForTest(
    createHttpApp({
      middleware: [errorBoundary],
      routes: routes({
        "/registry": { PUT: registry },
        "/features": { GET: feature },
        "/candidates": { GET: candidates },
        "/matters": { GET: matters },
        "/batch": { PUT: batch },
        "/status": { PUT: batchStatus },
        "/single/:workspaceId": { PUT: single },
        "/draft-settings": { GET: readDraftSettings, PUT: updateDraftSettings },
        "/drafts": { POST: drafts },
        "/transcribe": { POST: transcribe },
      }),
    }),
  );
};

// One server answers both tenants; the credential decides who is calling.
let desktopRoutes: TestServer | undefined;

afterAll(async () => {
  await releaseTestDb();
  await desktopRoutes?.stop();
});

const desktopCaller = (tenant: "a" | "b") => async (request: Request) => {
  desktopRoutes ??= desktopServer();
  const credential =
    tenant === "a" ? desktopCredentials.a : desktopCredentials.b;
  return await desktopRoutes.fetch(await credential.signRequest(request));
};

const desktopDraftRequest = (matterId: string) =>
  new Request("http://localhost/drafts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      createDesktopBillingDraftRequest({
        matterId,
        entry: {
          date: DESKTOP_ENTRY.dateWorked,
          timezone: DESKTOP_ENTRY.timezoneId,
          durationMinutes: DESKTOP_ENTRY.durationMinutes,
        },
      }),
    ),
  });

/** A request as the desktop app sends it: its HTTP client names itself on
 *  every call, and the registry route admits no other agent. */
const desktopRequest = (path: string, body?: unknown) =>
  new Request(
    `http://localhost${path}`,
    body === undefined
      ? { headers: { "user-agent": DESKTOP_REGISTRY_REQUEST_USER_AGENT } }
      : {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            "user-agent": DESKTOP_REGISTRY_REQUEST_USER_AGENT,
          },
          body: JSON.stringify(body),
        },
  );
