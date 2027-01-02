import { panic, Result, UnhandledException } from "better-result";
import type { InferOk } from "better-result";
import { and, eq } from "drizzle-orm";

import { CHAT_SEND_MODE } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import {
  API_FILE_SECURITY_REJECTED_ERROR_CODE,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_INPUT_REFUSAL_CODE,
  CHAT_TURN_NOT_OWNED_ERROR_CODE,
} from "@stll/api-contract";
import {
  ACTION_ADMISSION_REFUSALS,
  isActionAdmissionCode,
} from "@stll/api-contract/action-admission";
import { isHarnessChatToolCall } from "@stll/api-contract/chat";
import { CONNECT_CONNECTOR_TOOL_NAME } from "@stll/api-contract/chat-connector";
import {
  hasLocalConsultTargets,
  isLocallySynthesizedConsult,
} from "@stll/api-contract/chat-consult";
import type { ChatConsultRequest } from "@stll/api-contract/chat-consult";
import type { ChatLocalRunDocument } from "@stll/api-contract/chat-local-run-document-call";
import { memberWaitsOf } from "@stll/api-contract/chat-member-wait";
import { CHAT_QUEUE_ERROR_CODE } from "@stll/api-contract/chat-queue";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS,
  CHAT_RUN_TARGET_KIND,
  type ChatRunTarget,
  localRunWebSearch,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  type ChatThreadContextMode,
} from "@stll/api-contract/chat-thread-shares";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import type { ChatTurnIntent } from "@stll/api-contract/chat-turn-request";
import { MAX_RUN_ATTACHMENTS } from "@stll/api-contract/desktop-runner";
import { CHAT_CONTEXT_FILE_MAX_MEGABYTES } from "@stll/chat-limits";
import { resolveUiLocale } from "@stll/locales";
import type { PermissionInput } from "@stll/permissions";
import type { SkillMetadata } from "@stll/skills/frontmatter";

import type { SafeDb, SafeDbError, ScopedDb } from "@/api/db/safe-db-types";
import { chatMessages, chatThreads } from "@/api/db/schema";
import { env } from "@/api/env";
import {
  type ActiveFileModelBinding,
  type ActiveFileSourceForModel,
  getActiveFileModelBinding,
  getActiveFileSourceForModel,
} from "@/api/handlers/chat/active-file-model-source";
import {
  type ActiveChatSkillContext,
  resolveActiveChatSkillContext,
} from "@/api/handlers/chat/active-skill-context";
import { readAgentPermissionsOnTx } from "@/api/handlers/chat/agent-permissions/load";
import {
  authorizeRequestedAnswerAgain,
  refuseAnswerAgainTurn,
  validateAnswerAgain,
} from "@/api/handlers/chat/answer-again";
import type { AnswerAgain } from "@/api/handlers/chat/answer-again";
import { createTurnAnswerQuoteChecker } from "@/api/handlers/chat/answer-quote-checks";
import { recordShownVersionUse } from "@/api/handlers/chat/answered-from-version";
import {
  bindActiveFile,
  withoutEditBinding,
} from "@/api/handlers/chat/bind-active-file";
import type { BoundActiveFile } from "@/api/handlers/chat/bind-active-file";
import type { TurnBrowserExtension } from "@/api/handlers/chat/browser-extension-capability";
import { loadBrowserSiteGrants } from "@/api/handlers/chat/browser-site-grants/load";
import {
  answerRefusedChatCommand,
  type ChatCommand,
  chatCommandOf,
  ChatCommandReplayedError,
  chatCommandReplayResponse,
  readChatCommandReceiptOutcome,
} from "@/api/handlers/chat/chat-command-receipts";
import {
  chatMessageFromPersisted,
  getAwaitedApprovalToolNames,
  getResumedUserInteraction,
  isChatPart,
  synchronizeToolResultContent,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import {
  CHAT_MEMBER_MESSAGE_PLACEMENT,
  claimStoredMessageTurn,
  persistAcceptedMessageWithClaim,
  persistClaimedReplayMessage,
  persistFailedChatTurn,
  persistInterruptedChatTurn,
  persistStoppedChatTurn,
  persistTerminalAssistantTurn,
  ServerStartedTurnPlaceChangedError,
} from "@/api/handlers/chat/chat-message-persistence";
import type {
  FlushChatSearchRepairs,
  StoredContinuationAnswers,
} from "@/api/handlers/chat/chat-message-persistence";
import {
  appendAnonymizedModeHintToChatSafePrompt,
  buildChatPromptCacheKey,
  buildChatSystemPromptParts,
  extractTitle,
  fitChatUntrustedPrompt,
} from "@/api/handlers/chat/chat-prompt";
import type {
  ChatPromptTarget,
  ChatSafePromptLayers,
  ChatToolAvailability,
  ChatUntrustedPromptParts,
} from "@/api/handlers/chat/chat-prompt";
import { resolveChatSandboxPlan } from "@/api/handlers/chat/chat-sandbox-plan";
import type {
  AnsweredInterrupts,
  ChatSendRequest,
  IncomingActiveDecision,
  IncomingActiveDraft,
  IncomingActiveExternal,
  IncomingActiveFile,
  IncomingActiveLibraryEdition,
  IncomingActiveStatute,
  IncomingActiveTemplate,
  IncomingUserContext,
} from "@/api/handlers/chat/chat-schema";
import {
  agUiSendMessageBodySchema,
  CHAT_EDIT_APPLY_MODE,
  CHAT_RUN_MODE,
  DEFAULT_CHAT_EDIT_APPLY_MODE,
  DEFAULT_DOCX_EDIT_REPRESENTATION,
  hasAgUiEnvelopeCorrelationMismatch,
  parseMessage,
  requireUserMessageContent,
  resolveTurnBrowserExtension,
  toolCallOwnershipOf,
  validateMessage,
} from "@/api/handlers/chat/chat-schema";
import { resolveChatScope } from "@/api/handlers/chat/chat-scope";
import {
  bindChatTurnRunId,
  CHAT_METERED_PROVIDER_TIMEOUT_MS,
  ChatTurnNotOwnedError,
  ChatTurnStopRequestedError,
  createChatTurnAcceptance,
  isChatTurnRunIdTaken,
  startChatTurnRun,
} from "@/api/handlers/chat/chat-turn-persistence";
import type {
  ChatTurnExecution,
  ChatTurnLoss,
  ChatTurnSource,
} from "@/api/handlers/chat/chat-turn-persistence";
import {
  CHAT_TURN_BOUNDARY_MODE,
  ChatTurnRun,
  chatTurnRunBoundOf,
  countChatTurnSettlement,
  processChatTurnOwnership,
} from "@/api/handlers/chat/chat-turn-run";
import type {
  ChatTurnObservation,
  ChatTurnOwnership,
  ChatTurnStoredSettlement,
} from "@/api/handlers/chat/chat-turn-run";
import { settleHistoryForRun } from "@/api/handlers/chat/chat-turn-settlement";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import type { ChatTurnFailureCode } from "@/api/handlers/chat/chat-turn-state";
import { COMPACTION_SUMMARY_MESSAGE_ID } from "@/api/handlers/chat/compaction";
import {
  connectorPromptSections,
  loadPromptConnectorCatalog,
} from "@/api/handlers/chat/connector-prompt";
import {
  extractIncomingMessageWorkspaceIds,
  threadDataScopeRevisionOf,
} from "@/api/handlers/chat/data-scope";
import { createTurnDecisionPassageStamper } from "@/api/handlers/chat/decision-passage-numbers";
import type { DecisionPassageNumbers } from "@/api/handlers/chat/decision-passage-numbers";
import {
  createDocumentPassageStamper,
  loadDocumentPassageSources,
} from "@/api/handlers/chat/document-passage-citations";
import {
  authorizeRequestedUserMessageEdit,
  refuseChatUserMessageEditTarget,
  refuseChatUserMessageEditTurn,
} from "@/api/handlers/chat/edit-user-message";
import { ChatError } from "@/api/handlers/chat/errors";
import { generateThreadTitle } from "@/api/handlers/chat/generate-thread-title";
import {
  chatMessageExistsForThread,
  readThreadPlaceholders,
  resolveTruncationTarget,
} from "@/api/handlers/chat/history-window";
import type { TruncationTarget } from "@/api/handlers/chat/history-window";
import { sourceScopesOfLatestUserMessage } from "@/api/handlers/chat/latest-source-scopes";
import {
  chatMessageTextWriterReader,
  urlsOfSendersLatestMessage,
} from "@/api/handlers/chat/latest-user-urls";
import type {
  LocalChatRun,
  LocalRunAppIssuer,
} from "@/api/handlers/chat/local-run-chunks";
import { openDocumentForLocalRun } from "@/api/handlers/chat/local-run-open-document";
import { openFileForLocalRun } from "@/api/handlers/chat/local-run-open-file";
import type { LocalRunOpenFile } from "@/api/handlers/chat/local-run-open-file";
import {
  refuseAnswerAgainOnComputer,
  resolveChatLocalRun,
  type ResolveChatLocalRunOptions,
  resolveLocalRunControl,
} from "@/api/handlers/chat/local-run-plan";
import { loadLocalRunMcpTools } from "@/api/handlers/chat/local-run-skills";
import { isExternalMcpToolPart } from "@/api/handlers/chat/mcp-tool-parts";
import {
  attachMentionedEntityContext,
  type MentionedEntity,
  resolveMentionedEntities,
} from "@/api/handlers/chat/mentioned-entities";
import {
  loadClientMessages,
  servedHistoryReader,
} from "@/api/handlers/chat/message-page";
import { holdSendWhileComputerAway } from "@/api/handlers/chat/offline-hold";
import { combinePassageStampers } from "@/api/handlers/chat/passage-stamper";
import { planMessagePersistence } from "@/api/handlers/chat/persist-message";
import { redactAuthoredSections } from "@/api/handlers/chat/prompt-sections";
import type { PromptSection } from "@/api/handlers/chat/prompt-sections";
import {
  type QueuedSendAnswer,
  queuedSendAnswerSchema,
} from "@/api/handlers/chat/queue/chat-queue-store";
import { chatThreadNotFound } from "@/api/handlers/chat/queue/shared";
import { createSteeredQueue } from "@/api/handlers/chat/queue/steered-message";
import {
  chatSkillUseOperationKey,
  loadRequestedSkillsPrompt,
  requestedSkillNames,
} from "@/api/handlers/chat/requested-skills-prompt";
import { ResumedAnswers } from "@/api/handlers/chat/resumed-answers";
import { systemPromptMaxChars } from "@/api/handlers/chat/run-instructions";
import {
  compactMessagesForContext,
  historyForResponse,
  markChatCompactionDue,
  selectMessagesForContextInput,
} from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import {
  loadThread,
  readThreadValidationState,
  refuseUnshownPlace,
} from "@/api/handlers/chat/send-message-thread";
import type { ChatThreadState } from "@/api/handlers/chat/send-message-thread";
import {
  CHAT_SEND_CONTEXT_IGNORED_EVENT,
  ignoredSendThreadFields,
} from "@/api/handlers/chat/send-thread-fields";
import { sendMattersOf } from "@/api/handlers/chat/send-thread-settings";
import type { SendThreadSettings } from "@/api/handlers/chat/send-thread-settings";
import { askedOnVersionOf } from "@/api/handlers/chat/shown-version-prompt";
import {
  enforceLoadedSkillHistoryBindings,
  historicalInstalledSkill,
} from "@/api/handlers/chat/skill-history-binding";
import {
  loadSkillLawNotices,
  type TurnLawNoticeOptions,
} from "@/api/handlers/chat/skill-law-notices";
import {
  hydrateMessages,
  localRunAttachmentsOf,
  streamChat,
} from "@/api/handlers/chat/stream-chat";
import type { StoredHistory } from "@/api/handlers/chat/stream-message-identity";
import { createChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import {
  createToolReadScopeRecorder,
  recordToolReadScope,
} from "@/api/handlers/chat/tool-read-scope";
import type { ToolReadScopeRecorder } from "@/api/handlers/chat/tool-read-scope";
import {
  intersectAccessibleWorkspaceIds,
  resolveToolWorkspaceIds,
} from "@/api/handlers/chat/tools/authorized-workspace-ids";
import { hasSuggestChangesApprovalResponse } from "@/api/handlers/chat/tools/auto-apply-suggest-changes-tools";
import {
  createCalendarTools,
  loadCalendarTools,
} from "@/api/handlers/chat/tools/calendar-tools";
import { resolveChatDocumentClients } from "@/api/handlers/chat/tools/chat-document-clients";
import {
  applyChatToolGrants,
  loadChatToolGrants,
  type StoredChatToolGrant,
} from "@/api/handlers/chat/tools/chat-tool-grants";
import {
  getChatTools,
  getChatValidationTools,
  resolveRegisteredDocxEditMode,
} from "@/api/handlers/chat/tools/chat-tools";
import { ChatTurnOffer } from "@/api/handlers/chat/tools/chat-turn-offer";
import {
  createLazyExternalMcpToolsLoader,
  loadExternalMcpToolsForUser,
} from "@/api/handlers/chat/tools/external-mcp-tools";
import type {
  LazyExternalMcpToolsLoader,
  LoadedExternalMcpConnector,
  LoadedExternalMcpTools,
} from "@/api/handlers/chat/tools/external-mcp-tools";
import { readableOpenLibraryEdition } from "@/api/handlers/chat/tools/library-tool-availability";
import {
  PAST_CHAT_SCOPE_TYPE,
  resolvePastChatScope,
} from "@/api/handlers/chat/tools/past-chat-tools";
import type { ResolveCurrentChatExecutionContext } from "@/api/handlers/chat/tools/registry-adapter/current-execution-context";
import {
  hydrateRegistryToolInputRefs,
  resolveRegistryToolInputRefs,
} from "@/api/handlers/chat/tools/registry-adapter/input-ref-hydration";
import {
  hydrateRegistryToolOutputRefs,
  resolveRegistryToolOutputRefs,
} from "@/api/handlers/chat/tools/registry-adapter/output-ref-resolution";
import {
  type ChatSkillToolContext,
  chatToolNamesForSkills,
} from "@/api/handlers/chat/tools/skill-tool-availability";
import { scopedExternalConnectors } from "@/api/handlers/chat/tools/source-scope";
import { restrictChatToolsToScope } from "@/api/handlers/chat/tools/tool-scope";
import { resolveChatTurnModel } from "@/api/handlers/chat/turn-model";
import { loadTurnOrganization } from "@/api/handlers/chat/turn-organization";
import {
  type ChatTurnPlace,
  decideChatTurnPlace,
} from "@/api/handlers/chat/turn-place";
import { loadTurnPromptSources } from "@/api/handlers/chat/turn-prompt-sources";
import {
  chatConsultParticipants,
  chatStreamPlaceOf,
} from "@/api/handlers/chat/turn-stream-place";
import { cloudToolAvailability } from "@/api/handlers/chat/turn-tool-availability";
import {
  type AssistantTurnFailure,
  type CompletedTurnFollowUps,
  persistReleasedTurn,
  persistStreamedTurn,
  type StreamedTurnPersistence,
  type StreamedTurnSettlementContext,
} from "@/api/handlers/chat/turns/settle";
import type {
  ChatMessage,
  PersistableChatMessage,
  PersistableTerminalAssistantMessage,
} from "@/api/handlers/chat/types";
import {
  createRawChatFilePart,
  readChatModelPdf,
} from "@/api/handlers/chat/upload-files";
import type { UploadedChatFile } from "@/api/handlers/chat/upload-files";
import { refreshLinkedDocumentBeforeAgentEdit } from "@/api/handlers/sharepoint/sync/agent-write";
import { createVisualResourceOrigin } from "@/api/handlers/visual-sandbox/resource-origin";
import { createVisualStore } from "@/api/handlers/visual-sandbox/store";
import { SSE_MEDIA_TYPE } from "@/api/http/cache";
import type { ResponseHeaders } from "@/api/http/context";
import { HTTP_FAILURE } from "@/api/http/errors";
import type { HttpStatusResponse } from "@/api/http/status";
import { resolveSkillBindingScope } from "@/api/lib/agent-skills/binding";
import type { SkillBindingScope } from "@/api/lib/agent-skills/binding";
import type { ModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import { SKILL_CONTENT_TOOL_NAME } from "@/api/lib/agent-skills/skill-content-tools";
import { captureError, detached } from "@/api/lib/analytics/capture";
import type {
  HandlerConfig,
  SafeHandlerGenerator,
} from "@/api/lib/api-handlers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { arrayOrEmpty } from "@/api/lib/array";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { CONTENT_DELIVERY_AUDIT_ACTION } from "@/api/lib/audited-download";
import {
  type AccessibleWorkspace,
  usableWorkspaceIds,
} from "@/api/lib/auth/accessible-workspace";
import { loadFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import type { ServerStartedChatTurn } from "@/api/lib/auth/member-caller";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { getOrganizationRegistryDispatch } from "@/api/lib/business-registries/credentials";
import {
  canUseChatThreadForGeneratedDocumentDraft,
  createGeneratedDocumentActiveDraftContext,
  hasPersistedGeneratedDocumentActiveDraftContext,
} from "@/api/lib/chat/active-draft-context";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import { announceChatCommentsChange } from "@/api/lib/chat/comment-announcement";
import type { AnnounceChatCommentsChange } from "@/api/lib/chat/comment-announcement";
import { isReadyGeneratedDocumentDraft } from "@/api/lib/chat/created-draft";
import { resolveCredentialMemberExecutionContext } from "@/api/lib/chat/credential-member-execution-context";
import {
  expandThreadDataScope,
  reviseThreadDataScope,
} from "@/api/lib/chat/data-scope";
import { readLocalRunApprovalCeiling } from "@/api/lib/chat/local-run-approval-ceiling";
import { readLocalRunSettings } from "@/api/lib/chat/local-run-settings";
import { matterIdsWithheldFrom } from "@/api/lib/chat/model-ingress-guard";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  CHAT_REF_INPUT_STATE,
  type ChatEntityRefContext,
  type ChatRefInputState,
  type ChatUnresolvedInputRefContext,
  isChatRefContext,
  resolveChatRefInputState,
} from "@/api/lib/chat/ref-token";
import { turnRunTarget } from "@/api/lib/chat/run-target";
import type { TurnPlacement } from "@/api/lib/chat/run-target";
import { headOf } from "@/api/lib/chat/text-head";
import {
  refuseComputerWhileCoworking,
  sharedScopeRefusalOf,
} from "@/api/lib/chat/thread-access";
import { personalContextAllowed } from "@/api/lib/chat/thread-context-mode";
import {
  type ChatThreadNamesRead,
  readChatThreadNames,
} from "@/api/lib/chat/thread-names";
import { createChatToolDefectMemo } from "@/api/lib/chat/tool-defect-memo";
import { rewriteWorkspaceUrlsToMentions } from "@/api/lib/chat/workspace-url-mentions";
import { readMemoryInAnswers } from "@/api/lib/db/account-row";
import type { UserDispatchSource } from "@/api/lib/db/audit-recording";
import { requireCurrentActiveWorkspaceMemberPermission } from "@/api/lib/db/member-authority";
import type {
  LocalRunAttachment,
  MessageFileAttachment,
} from "@/api/lib/desktop-runner/control";
import { shownVersionOf } from "@/api/lib/entity-versions/shown-version";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { FileScanRejectedError } from "@/api/lib/file-scan/scan-upload";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { lockLiveVersionField } from "@/api/lib/files/live-version-field";
import { createFileKey } from "@/api/lib/files/utils";
import type { ModelPdf } from "@/api/lib/files/visible-pdf";
import {
  type ZipNameCodePage,
  zipNameCodePageFor,
} from "@/api/lib/files/zip-name-code-page";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { getAppBaseUrl } from "@/api/lib/mcp-connectors/app-urls";
import { getDisabledNativeToolSlugs } from "@/api/lib/mcp-connectors/catalog-metadata";
import { loadConnectableMcpConnectorsForUser } from "@/api/lib/mcp-upstream/connections";
import type { MemberRole } from "@/api/lib/member-roles";
import { resolveMemorySourceWorkspaceIds } from "@/api/lib/memory/memory-provenance";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { roleForDisplay } from "@/api/lib/permission-authorization";
import {
  quotedPromptName,
  sanitizeForPrompt,
  untrustedText,
} from "@/api/lib/prompt-safety";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/rate-limit/action-admission";
import { startExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import type { ExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import { brandPersistedChatMessageId } from "@/api/lib/safe-id-boundaries";
import { MAX_FILENAME_LENGTH } from "@/api/lib/sanitize-filename";
import {
  extractFileTextResult,
  resolveExtractionMimeType,
} from "@/api/lib/search/extract-content";
import { flushChatThreadSearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { memberSessionStreamBinding } from "@/api/lib/sse";
import { validateTanStackDevModelOverride } from "@/api/lib/tanstack-ai-models";
import { recordLibraryUsesAfterCommit } from "@/api/lib/templates/library-usage/record";
import { previewVisual } from "@/api/lib/visual-preview";
import { loadWebSearchProvidersForOrg } from "@/api/lib/web-search/load-org-keys";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";
import { isLocalDevOpen } from "@/api/runtime-mode";

const COMPLETED_TURN_FOLLOW_UPS_FAILED = failureSink({
  event: "chat.turn.completed_follow_ups_failed",
  expected: [],
});

/** The audit of a turn refused under the network policy was not written. */
const NETWORK_REFUSAL_AUDIT_FAILED = failureSink({
  event: "chat.local_run.network_refusal_audit_failed",
  expected: [],
});

/**
 * Dev model overrides (`body.devModelId`) are local-only: reject them outside
 * dev. A cloud turn's override is then checked against the organization's
 * provider config (`decideChatTurnPlace`).
 */
const assertDevModelOverride = (
  devModelId: string | undefined,
): Result<void, HandlerError<400>> =>
  !devModelId || isLocalDevOpen()
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 400,
          message: "Dev model overrides are only available locally.",
        }),
      );

const normalizeOptionalArray = <T>(value: T[] | undefined): T[] => {
  if (value === undefined) {
    return [];
  }
  return value;
};

const config = {
  effect: "write",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason:
      "Processes document inputs in the chat operation and returns its response stream.",
  },
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  responseMediaType: SSE_MEDIA_TYPE,
  // Beside the turn's stream: a message that waits for the member's computer.
  response: { 202: queuedSendAnswerSchema },
  mcp: { type: "internal", reason: "realtime_stream" },
  // Its turn's place decides whether the send spends a budget
  // (`decideChatTurnPlace`), so the wrapper meters none.
  body: agUiSendMessageBodySchema,
} satisfies HandlerConfig;

/**
 * One warning for a send that carried context its thread does not run with: a
 * thread that holds a message keeps its own skill and subject decision. Names
 * the fields only, never what they carried.
 */
const warnIgnoredSendContext = ({
  body,
  thread,
}: {
  body: Pick<ChatSendRequest, "activeDecision" | "activeSkill">;
  thread: ChatThreadState;
}): void => {
  const ignoredFields = ignoredSendThreadFields({
    request: {
      activeSkill: body.activeSkill,
      subjectDecisionId: body.activeDecision?.decisionId ?? null,
    },
    resolved: thread.data.sendFields,
  });
  if (ignoredFields.length > 0) {
    logger.warn(CHAT_SEND_CONTEXT_IGNORED_EVENT, {
      "chat.send.ignored_fields": ignoredFields,
    });
  }
};

const validateActiveDraftContext = async ({
  activeDraft,
  organizationId,
  safeDb,
  userId,
}: {
  activeDraft: IncomingActiveDraft | undefined;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
}): Promise<
  Result<
    { originDataWorkspaceIds: readonly SafeId<"workspace">[] } | null,
    HandlerError<404> | SafeDbError
  >
> => {
  if (activeDraft === undefined) {
    return Result.ok(null);
  }
  const rows = await safeDb((tx) =>
    tx
      .select({
        content: chatMessages.content,
        dataWorkspaceIds: chatThreads.dataWorkspaceIds,
        id: chatMessages.id,
        role: chatMessages.role,
      })
      .from(chatMessages)
      .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
      .where(
        and(
          eq(chatMessages.userId, userId),
          eq(chatMessages.id, activeDraft.originChatMessageId),
          eq(chatThreads.id, activeDraft.originChatThreadId),
          eq(chatThreads.userId, userId),
          eq(chatThreads.organizationId, organizationId),
        ),
      )
      .limit(1),
  );
  if (Result.isError(rows)) {
    return Result.err(rows.error);
  }
  const originMessage = rows.value.at(0);
  if (
    originMessage?.role !== "assistant" ||
    !isReadyGeneratedDocumentDraft({
      persistedContent: originMessage.content,
      fileName: activeDraft.fileName,
      toolCallId: activeDraft.toolCallId,
    })
  ) {
    return Result.err(
      new HandlerError({
        status: 404,
        message: "Active generated document draft not found",
      }),
    );
  }

  return Result.ok({
    originDataWorkspaceIds: originMessage.dataWorkspaceIds,
  });
};

/** Stores with a message what the server checked about the open document. */
const stampValidatedMessage = ({
  activeDraft,
  message,
  shownVersion,
}: {
  activeDraft: IncomingActiveDraft | undefined;
  message: PersistableChatMessage;
  shownVersion: ShownVersion | undefined;
}): PersistableChatMessage => {
  const askedOnVersion =
    message.role === "user" ? askedOnVersionOf(shownVersion) : undefined;
  if (activeDraft === undefined && askedOnVersion === undefined) {
    return message;
  }

  return toPersistableChatMessage({
    id: message.id,
    role: message.role,
    parts: message.parts,
    ...(message.createdAt === undefined
      ? {}
      : { createdAt: message.createdAt }),
    metadata: {
      ...message.metadata,
      ...(activeDraft === undefined
        ? {}
        : {
            activeDraftContext: createGeneratedDocumentActiveDraftContext({
              originChatMessageId: activeDraft.originChatMessageId,
              originChatThreadId: activeDraft.originChatThreadId,
              toolCallId: activeDraft.toolCallId,
            }),
          }),
      ...(askedOnVersion === undefined ? {} : { askedOnVersion }),
    },
  });
};

type ClaimedChatTurnOwnership =
  | { status: "unclaimed" }
  | {
      status: "preflight";
      execution: ChatTurnExecution;
      owningAssistantMessage?: PersistableChatMessage | undefined;
    }
  | {
      status: "failure-pending";
      execution: ChatTurnExecution;
      failure: { code: ChatTurnFailureCode; retryable: boolean };
      owningAssistantMessage?: PersistableChatMessage | undefined;
    }
  | { status: "with-run" };

type ChatSendLifecycleOptions = {
  ownership?: ChatTurnOwnership;
  startAdmission?: typeof startExecutionAdmission;
  flushSearchRepairs: FlushChatSearchRepairs;
  externalMcpToolsLoader: LazyExternalMcpToolsLoader;
  /** The boundary mode the turn's settlement is counted under. */
  mode: ChatTurnObservation["mode"];
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  /** What the response says of the answers a continuation resumed with. */
  resumedAnswers: ResumedAnswers;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
  /** The sender's organization role as the send starts. */
  senderRole: MemberRole;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
  rollbackSideEffects: typeof rollbackUnpersistedChatSideEffects;
};

/**
 * A streamed turn's `onFinish` boundary. The response is already streaming,
 * so no outer catch settles the turn: without this it stays `running` until
 * its lease lapses and the thread is dead. One boundary for every failure,
 * expected or thrown, so the turn row is settled exactly once before the
 * stream reports the error. Returns what the row now holds, for the run to
 * count.
 */
const settleStreamedAssistantTurn = async ({
  persist,
  run,
  runFollowUps,
  threadId,
}: {
  persist: () => Promise<StreamedTurnPersistence>;
  run: ChatTurnRun;
  runFollowUps: (followUps: CompletedTurnFollowUps) => Promise<void>;
  threadId: SafeId<"chatThread">;
}): Promise<ChatTurnStoredSettlement> => {
  const settled = (
    await Result.tryPromise({
      try: persist,
      catch: (cause): AssistantTurnFailure => ({
        code: "internal",
        error: new HandlerError({
          status: 500,
          message: "Failed to settle assistant turn",
          cause,
        }),
      }),
    })
  ).andThen((result) => result);
  if (Result.isError(settled)) {
    const { code, error } = settled.error;
    await run.fail(code, true);
    throw error;
  }
  // The turn is stored from here, so a follow-up that throws is reported and
  // never reaches the boundary above: a completed turn cannot then read as
  // failed.
  const { followUps, settlement } = settled.value;
  if (followUps !== null) {
    const followedUp = await Result.tryPromise(
      async () => await runFollowUps(followUps),
    );
    if (Result.isError(followedUp)) {
      observeFailure(followedUp.error, {
        sink: COMPLETED_TURN_FOLLOW_UPS_FAILED,
        ctx: { threadId },
      });
    }
  }
  return settlement;
};

const CHECKPOINT_RESTORATION_FAILED = failureSink({
  event: "chat.send.checkpoint_restoration_failed",
  expected: [],
});

const CHAT_SEND_ACTION_KIND = "chat.send";

/**
 * What failing a turn before its run started left: the stored failure, the
 * wait on the member it goes back to, a failure still to store (`cleanup`
 * tries again), or nothing, as the turn was lost.
 */
type FailedPreflightEnd = "awaiting-user" | "pending" | "stored" | ChatTurnLoss;

/**
 * Owns every resource that must be settled when a send stops before its run
 * starts. Starting the run hands the claimed turn over for good.
 */
export class ChatSendLifecycle {
  private readonly options: ChatSendLifecycleOptions;
  private readonly ownership: ChatTurnOwnership;
  private admission: ExecutionAdmission | undefined;
  private checkpoint: PersistableChatMessage | undefined;
  private claimedTurn: ClaimedChatTurnOwnership = { status: "unclaimed" };
  /** Ends this process's record of the claim; a no-op once ended. */
  private releaseClaim: () => void = () => undefined;
  private connectorsHandedOff = false;
  private pendingSideEffects:
    | {
        threadState: ChatThreadState;
        uploadedFiles: UploadedChatFile[];
      }
    | undefined;

  constructor(options: ChatSendLifecycleOptions) {
    this.options = options;
    this.ownership = options.ownership ?? processChatTurnOwnership;
  }

  /** Once accepted durably, a turn belongs to its lease rather than a viewer. */
  isClientConnectionAborted(signal: AbortSignal): boolean {
    switch (this.claimedTurn.status) {
      case "unclaimed":
        return signal.aborted;
      case "preflight":
      case "failure-pending":
      case "with-run":
        return false;
      default:
        return panic(this.claimedTurn satisfies never);
    }
  }

  /**
   * Count a turn settled before its run started, once its row holds the
   * outcome. No model is resolved yet. A turn another owner settled first is
   * not this send's to count, and a settlement that failed leaves the turn
   * claimed, for `cleanup` to store and count once.
   */
  private countPreflightSettlement(
    outcome: "cancelled" | "failed" | "interrupted",
    failureCode: ChatTurnFailureCode | null,
    settlement: Result<unknown, unknown>,
  ): void {
    if (Result.isError(settlement)) {
      return;
    }
    countChatTurnSettlement(
      { mode: this.options.mode, provider: "none" },
      outcome,
      failureCode,
    );
  }

  adoptThread(threadState: ChatThreadState): void {
    this.pendingSideEffects = { threadState, uploadedFiles: [] };
  }

  trackUploadedFiles(uploadedFiles: UploadedChatFile[]): void {
    if (this.pendingSideEffects === undefined) {
      panic("Cannot track chat uploads without rollback ownership");
    }
    this.pendingSideEffects.uploadedFiles = uploadedFiles;
  }

  releaseSideEffects(): void {
    this.pendingSideEffects = undefined;
  }

  claimTurn(
    execution: ChatTurnExecution,
    owningAssistantMessage: PersistableChatMessage | undefined,
    storedAnswers: StoredContinuationAnswers | undefined,
  ): void {
    this.claimedTurn = {
      status: "preflight",
      execution,
      ...(owningAssistantMessage === undefined
        ? {}
        : { owningAssistantMessage }),
    };
    this.releaseClaim = this.ownership.holdClaim({
      execution,
      safeDb: this.options.safeDb,
    });
    // Accepting a continuation stored the member's answers: from here every
    // answer to the request, a refusal included, says they are kept.
    if (storedAnswers !== undefined) {
      this.options.resumedAnswers.kept(storedAnswers);
    }
  }

  async admitExecution({
    organizationId,
    checkpoint,
  }: {
    organizationId: SafeId<"organization">;
    checkpoint: PersistableChatMessage | undefined;
  }): Promise<Result<ModelDispatchAdmission, HandlerError>> {
    const acquired = await (
      this.options.startAdmission ?? startExecutionAdmission
    )({
      organizationId,
      userId: this.options.userId,
      organizationStateDb: this.options.scopedDb,
      mode: "concurrency-only",
      actionKind: "chat.send",
    });
    if (Result.isError(acquired)) {
      return acquired;
    }
    this.admission = acquired.value;
    this.checkpoint = checkpoint;
    return Result.ok(acquired.value.modelAdmission);
  }

  async reserveExecutionPeriod(
    runId: string,
  ): Promise<Result<void, HandlerError>> {
    if (this.claimedTurn.status !== "preflight") {
      panic("Cannot reserve a phase without a durable execution owner");
    }
    if (this.admission === undefined) {
      return Result.ok(undefined);
    }
    return await this.admission.reservePeriod(
      {
        actionKind: CHAT_SEND_ACTION_KIND,
        logicalPhaseId: JSON.stringify([this.claimedTurn.execution.id, runId]),
      },
      this.options.scopedDb,
    );
  }

  get admissionSignal(): AbortSignal | undefined {
    return this.admission?.signal;
  }

  async checkAdmission(): Promise<Result<void, HandlerError>> {
    if (!this.admission?.signal.aborted) {
      return Result.ok(undefined);
    }
    const error: unknown = this.admission.signal.reason;
    const refusal = new HandlerError({
      ...(ActionAdmissionError.is(error)
        ? actionAdmissionRefusal(error)
        : {
            status: 503 as const,
            code: "service_unavailable",
            message: "Action admission is unavailable",
          }),
      cause: error,
    });
    if (this.claimedTurn.status !== "preflight") {
      return Result.err(refusal);
    }
    const restored = await this.restorePreExecutionCheckpoint();
    if (restored === "chat-gone") {
      return Result.err(chatThreadNotFound());
    }
    if (restored === "not-restorable") {
      const settled = await this.refuseCurrentTurn(refusal);
      if (Result.isError(settled)) {
        return settled;
      }
    }
    return Result.err(refusal);
  }

  /**
   * How the turn was lost, if `error` says that settling it found it no longer
   * this send's: another owner's outcome stands, or the turn went with its
   * chat. The send then lets go of it, with nothing left to store or report.
   */
  private releaseLostTurn(error: unknown): ChatTurnLoss | undefined {
    if (!ChatTurnNotOwnedError.is(error)) {
      return undefined;
    }
    this.claimedTurn = { status: "unclaimed" };
    return error.loss;
  }

  /**
   * Put a continuation that lost its admission back to the wait on the member
   * it answered, and say what became of the turn; `not-restorable` for any
   * other turn, which is still to be settled.
   */
  private async restorePreExecutionCheckpoint(): Promise<
    Exclude<FailedPreflightEnd, "stored"> | "not-restorable"
  > {
    if (
      (this.claimedTurn.status !== "preflight" &&
        this.claimedTurn.status !== "failure-pending") ||
      !this.admission?.signal.aborted ||
      this.checkpoint === undefined
    ) {
      return "not-restorable";
    }
    const interaction = memberWaitsOf(this.checkpoint).at(0);
    if (interaction === undefined) {
      return "not-restorable";
    }
    // No tools have executed before handoff. Restore only this original
    // awaiting snapshot, through the same execution fence as normal settlement.
    const restored = await ResumedAnswers.restoreAwaitingCheckpoint(
      this.options.resumedAnswers,
      {
        checkpoint: this.checkpoint,
        interaction,
        owner: {
          execution: this.claimedTurn.execution,
          flushSearchRepairs: this.options.flushSearchRepairs,
          recordAuditEvent: this.options.recordAuditEvent,
          safeDb: this.options.safeDb,
          threadId: this.options.threadId,
          userId: this.options.userId,
          workspaceId: this.options.workspaceId,
        },
      },
    );
    if (Result.isOk(restored)) {
      this.claimedTurn = { status: "unclaimed" };
      return "awaiting-user";
    }
    const loss = this.releaseLostTurn(restored.error);
    if (loss !== undefined) {
      return loss;
    }
    observeFailure(restored.error, {
      sink: CHECKPOINT_RESTORATION_FAILED,
      ctx: {
        source: "chat-admission-checkpoint-restoration",
        threadId: this.options.threadId,
      },
    });
    return "pending";
  }

  /**
   * Hand the claimed turn to its run, with the connector clients the run's
   * tools use: from here the run alone settles the turn and closes them. The
   * run gets nothing of the request, so it behaves the same once the request
   * is gone.
   */
  startRun(
    connectors: LoadedExternalMcpTools | undefined,
    runsOn: ChatRunTarget["kind"],
  ): ChatTurnRun {
    if (this.claimedTurn.status !== "preflight") {
      return panic("Cannot start a run for a turn this send does not hold");
    }
    const run = new ChatTurnRun({
      ownership: this.ownership,
      admission: this.admission,
      continuation:
        this.checkpoint === undefined
          ? undefined
          : {
              answers: this.options.resumedAnswers,
              checkpoint: this.checkpoint,
            },
      connectors,
      bound: chatTurnRunBoundOf(runsOn),
      mode: this.options.mode,
      owner: {
        flushSearchRepairs: this.options.flushSearchRepairs,
        execution: this.claimedTurn.execution,
        owningAssistantMessage: this.claimedTurn.owningAssistantMessage,
        recordAuditEvent: this.options.recordAuditEvent,
        safeDb: this.options.safeDb,
        sender: {
          organizationId: this.options.organizationId,
          role: this.options.senderRole,
        },
        threadId: this.options.threadId,
        userId: this.options.userId,
        workspaceId: this.options.workspaceId,
      },
    });
    this.claimedTurn = { status: "with-run" };
    this.releaseClaim();
    this.connectorsHandedOff = connectors !== undefined;
    return run;
  }

  /** Store the claimed turn as failed, and say what became of it. */
  async failCurrentTurn(
    code: ChatTurnFailureCode,
    retryable: boolean,
  ): Promise<FailedPreflightEnd> {
    if (this.claimedTurn.status !== "preflight") {
      panic("Cannot fail a chat turn this send does not hold");
    }
    const restored = await this.restorePreExecutionCheckpoint();
    if (restored !== "not-restorable") {
      return restored;
    }
    const failureResult = await persistFailedChatTurn({
      code,
      execution: this.claimedTurn.execution,
      flushSearchRepairs: this.options.flushSearchRepairs,
      recordAuditEvent: this.options.recordAuditEvent,
      retryable,
      owningAssistantMessage: this.claimedTurn.owningAssistantMessage,
      safeDb: this.options.safeDb,
      threadId: this.options.threadId,
      unstarted: this.options.resumedAnswers.unstarted(),
      userId: this.options.userId,
      workspaceId: this.options.workspaceId,
    });
    this.countPreflightSettlement("failed", code, failureResult);
    if (Result.isError(failureResult)) {
      const loss = this.releaseLostTurn(failureResult.error);
      if (loss !== undefined) {
        return loss;
      }
      this.claimedTurn = {
        status: "failure-pending",
        execution: this.claimedTurn.execution,
        failure: { code, retryable },
        ...(this.claimedTurn.owningAssistantMessage === undefined
          ? {}
          : {
              owningAssistantMessage: this.claimedTurn.owningAssistantMessage,
            }),
      };
      captureError(
        failureResult.error,
        handlerErrorContext("chat.failCurrentTurn.failureResult_error", {
          threadId: this.options.threadId,
        }),
      );
      return "pending";
    }
    this.claimedTurn = { status: "unclaimed" };
    return "stored";
  }

  async refuseCurrentTurn(
    error: HandlerError,
  ): Promise<Result<void, HandlerError>> {
    if (this.claimedTurn.status !== "preflight") {
      panic("Cannot refuse a chat turn this send does not hold");
    }
    const settled = await persistTerminalAssistantTurn({
      execution: this.claimedTurn.execution,
      failure: { code: "boundary-refusal", retryable: false },
      outcome: isActionAdmissionCode(error.code)
        ? {
            type: "failed",
            error: "unknown",
            refusal: {
              ...ACTION_ADMISSION_REFUSALS[error.code],
              code: error.code,
              ...(error.hint === undefined ? {} : { hint: error.hint }),
              ...(error.retryAfterMs === undefined
                ? {}
                : { retryAfterMs: error.retryAfterMs }),
              ...(error.contactUrl === undefined
                ? {}
                : { contactUrl: error.contactUrl }),
            },
          }
        : {
            type: "failed",
            error:
              error.status === 429 ? "quota_exhausted" : "provider_unavailable",
          },
      owningAssistantMessage: this.claimedTurn.owningAssistantMessage,
      recordAuditEvent: this.options.recordAuditEvent,
      safeDb: this.options.safeDb,
      threadId: this.options.threadId,
      unstarted: this.options.resumedAnswers.unstarted(),
      userId: this.options.userId,
      workspaceId: this.options.workspaceId,
      flushSearchRepairs: this.options.flushSearchRepairs,
    });
    if (Result.isError(settled)) {
      const loss = this.releaseLostTurn(settled.error);
      if (loss === "chat-gone") {
        return Result.err(chatThreadNotFound());
      }
      if (loss === undefined) {
        return Result.err(
          new HandlerError({
            status: 500,
            message: "Failed to store the refused chat turn",
            cause: settled.error,
          }),
        );
      }
    }
    this.claimedTurn = { status: "unclaimed" };
    return Result.ok(undefined);
  }

  /** The user stopped the turn before its provider call started. */
  async stopCurrentTurn() {
    if (this.claimedTurn.status !== "preflight") {
      return panic("Cannot stop a chat turn this send does not hold");
    }
    const settlementResult = await persistStoppedChatTurn({
      execution: this.claimedTurn.execution,
      flushSearchRepairs: this.options.flushSearchRepairs,
      owningAssistantMessage: this.claimedTurn.owningAssistantMessage,
      recordAuditEvent: this.options.recordAuditEvent,
      safeDb: this.options.safeDb,
      threadId: this.options.threadId,
      unstarted: this.options.resumedAnswers.unstarted(),
      userId: this.options.userId,
      workspaceId: this.options.workspaceId,
    });
    if (Result.isOk(settlementResult)) {
      this.countPreflightSettlement("cancelled", null, settlementResult);
      this.claimedTurn = { status: "unclaimed" };
    } else {
      this.releaseLostTurn(settlementResult.error);
    }
    return settlementResult;
  }

  async interruptCurrentTurn() {
    if (this.claimedTurn.status !== "preflight") {
      return panic("Cannot interrupt a chat turn this send does not hold");
    }
    if ((await this.restorePreExecutionCheckpoint()) !== "not-restorable") {
      return Result.ok(undefined);
    }
    const settlementResult = await persistInterruptedChatTurn({
      execution: this.claimedTurn.execution,
      flushSearchRepairs: this.options.flushSearchRepairs,
      owningAssistantMessage: this.claimedTurn.owningAssistantMessage,
      recordAuditEvent: this.options.recordAuditEvent,
      safeDb: this.options.safeDb,
      threadId: this.options.threadId,
      unstarted: this.options.resumedAnswers.unstarted(),
      userId: this.options.userId,
      workspaceId: this.options.workspaceId,
    });
    if (Result.isOk(settlementResult)) {
      this.countPreflightSettlement("interrupted", null, settlementResult);
      this.claimedTurn = { status: "unclaimed" };
      return Result.ok(undefined);
    }
    const { error } = settlementResult;
    if (ChatTurnNotOwnedError.is(error)) {
      this.releaseLostTurn(error);
      return Result.ok(undefined);
    }
    // The request answers a refused stop as the unhandled failure it reached
    // the handler as before the refusal was typed.
    return Result.err(
      ChatTurnStopRequestedError.is(error)
        ? new UnhandledException({ cause: error })
        : error,
    );
  }

  async cleanup(): Promise<void> {
    try {
      const failureToPersist = await (async () => {
        // Admission can be lost while a failed settlement write is in flight.
        // Its original pending interaction still owns the turn in that case.
        if ((await this.restorePreExecutionCheckpoint()) !== "not-restorable") {
          return undefined;
        }
        switch (this.claimedTurn.status) {
          case "failure-pending":
            return this.claimedTurn;
          case "preflight":
            return {
              status: "failure-pending" as const,
              execution: this.claimedTurn.execution,
              failure: { code: "internal" as const, retryable: true },
              ...(this.claimedTurn.owningAssistantMessage === undefined
                ? {}
                : {
                    owningAssistantMessage:
                      this.claimedTurn.owningAssistantMessage,
                  }),
            };
          case "unclaimed":
          case "with-run":
            return undefined;
          default:
            this.claimedTurn satisfies never;
            return panic(`Unhandled claimed turn: ${String(this.claimedTurn)}`);
        }
      })();
      if (failureToPersist !== undefined) {
        const failureResult = await persistFailedChatTurn({
          code: failureToPersist.failure.code,
          execution: failureToPersist.execution,
          flushSearchRepairs: this.options.flushSearchRepairs,
          owningAssistantMessage: failureToPersist.owningAssistantMessage,
          recordAuditEvent: this.options.recordAuditEvent,
          retryable: failureToPersist.failure.retryable,
          safeDb: this.options.safeDb,
          threadId: this.options.threadId,
          unstarted: this.options.resumedAnswers.unstarted(),
          userId: this.options.userId,
          workspaceId: this.options.workspaceId,
        });
        this.countPreflightSettlement(
          "failed",
          failureToPersist.failure.code,
          failureResult,
        );
        if (
          Result.isError(failureResult) &&
          this.releaseLostTurn(failureResult.error) === undefined
        ) {
          captureError(
            failureResult.error,
            handlerErrorContext("chat.cleanup.failureResult_error", {
              source: "send-message-claimed-turn-preflight-cleanup",
              threadId: this.options.threadId,
            }),
          );
        }
      }
      if (this.pendingSideEffects !== undefined) {
        const rollbackResult = await this.options.rollbackSideEffects({
          organizationId: this.options.organizationId,
          recordAuditEvent: this.options.recordAuditEvent,
          safeDb: this.options.safeDb,
          threadId: this.options.threadId,
          threadState: this.pendingSideEffects.threadState,
          uploadedFiles: this.pendingSideEffects.uploadedFiles,
          userId: this.options.userId,
        });
        if (Result.isError(rollbackResult)) {
          captureError(
            rollbackResult.error,
            handlerErrorContext("chat.cleanup.rollbackResult_error", {
              source: "send-message-unpersisted-side-effect-rollback",
              threadId: this.options.threadId,
            }),
          );
        }
      }
      if (!this.connectorsHandedOff) {
        await this.options.externalMcpToolsLoader.closeIfLoaded();
      }
    } finally {
      this.releaseClaim();
      if (this.claimedTurn.status !== "with-run") {
        await this.admission?.release();
      }
    }
  }
}

/** Answers a send whose turn was lost before its run started. */
const lostTurnRefusal = (end: FailedPreflightEnd): HandlerError<404 | 409> =>
  end === "chat-gone"
    ? chatThreadNotFound()
    : new HandlerError({
        code: CHAT_TURN_NOT_OWNED_ERROR_CODE,
        status: 409,
        message: "Chat turn lost its durable execution owner",
      });

/**
 * Establish durable run ownership before pre-dispatch work, then recheck the
 * connection and execution owner immediately before streaming. A stop during
 * preparation ends the turn here. Every refusal leaves the turn settled.
 */
const prepareDispatch = async ({
  phase,
  execution,
  isClientConnectionAborted,
  lifecycle,
  runId,
  safeDb,
}: {
  phase: "bind" | "dispatch";
  execution: ChatTurnExecution;
  isClientConnectionAborted: () => boolean;
  lifecycle: ChatSendLifecycle;
  runId: string;
  safeDb: SafeDb;
}): Promise<Result<void, HandlerError<400 | 404 | 409 | 500>>> => {
  if (isClientConnectionAborted()) {
    await lifecycle.failCurrentTurn("internal", true);
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Client disconnected before stream started",
      }),
    );
  }
  const writeRun = phase === "bind" ? bindChatTurnRunId : startChatTurnRun;
  const leaseRenewal = await writeRun({
    execution,
    runId,
    safeDb,
  });
  if (Result.isError(leaseRenewal)) {
    await lifecycle.failCurrentTurn("internal", true);
    return Result.err(
      new HandlerError({
        status: 500,
        message:
          phase === "bind"
            ? "Failed to bind chat run"
            : "Failed to renew chat execution lease",
        cause: leaseRenewal.error,
      }),
    );
  }
  switch (leaseRenewal.value) {
    case "owned":
      return Result.ok(undefined);
    case "stop-requested": {
      const stopped = await lifecycle.stopCurrentTurn();
      if (Result.isError(stopped)) {
        if (ChatTurnNotOwnedError.is(stopped.error)) {
          return Result.err(lostTurnRefusal(stopped.error.loss));
        }
        await lifecycle.failCurrentTurn("internal", true);
        return Result.err(
          new HandlerError({
            status: 500,
            message: "Failed to store the stopped chat turn",
            cause: stopped.error,
          }),
        );
      }
      return Result.err(
        new HandlerError({
          code: CHAT_TURN_NOT_OWNED_ERROR_CODE,
          status: 409,
          message: "Chat turn was stopped",
        }),
      );
    }
    case "lost":
      return Result.err(
        lostTurnRefusal(await lifecycle.failCurrentTurn("internal", true)),
      );
    case "run-taken":
      await lifecycle.failCurrentTurn("internal", false);
      return Result.err(
        new HandlerError({
          status: 409,
          message: "The run id already names another chat turn",
        }),
      );
    default:
      leaseRenewal.value satisfies never;
      return panic(`Unhandled standing: ${String(leaseRenewal.value)}`);
  }
};

type ThreadValidationState = InferOk<
  Awaited<ReturnType<typeof readThreadValidationState>>
>;

/**
 * The tools whose awaited approvals the incoming message answers: a replay of
 * the stored assistant message that awaits them. An answer resumes on the
 * tool's gate, so a grant stored while its card waited applies to the next
 * request.
 */
const answeredApprovalToolNamesOf = ({
  incomingMessage,
  persistedMessage,
}: {
  incomingMessage: Pick<PersistableChatMessage, "id" | "role">;
  persistedMessage: ThreadValidationState["persistedMessage"];
}): ReadonlySet<string> =>
  getAwaitedApprovalToolNames(
    incomingMessage.role === "assistant" && persistedMessage !== null
      ? chatMessageFromPersisted({
          content: persistedMessage.content,
          id: incomingMessage.id,
          role: persistedMessage.role,
        })
      : null,
  );

type ContinuedAnswerOptions = {
  incomingMessage: Pick<PersistableChatMessage, "id" | "role">;
  persistedMessage: ThreadValidationState["persistedMessage"];
};

/** What the turn this request goes on with has stored of its answer. */
const continuedAnswer = ({
  incomingMessage,
  persistedMessage,
}: ContinuedAnswerOptions) =>
  incomingMessage.role === "assistant" && persistedMessage?.role === "assistant"
    ? chatMessageFromPersisted({
        content: persistedMessage.content,
        id: incomingMessage.id,
        role: persistedMessage.role,
      })
    : undefined;

type MemberCommandRequest = {
  headers: Readonly<Record<string, string>>;
  message: { role: string };
  rewritesHistory: boolean;
};

/**
 * A member's send or answer under their client's id. An edit or a
 * regeneration carries no command.
 */
const memberCommandOf = ({
  headers,
  message,
  rewritesHistory,
}: MemberCommandRequest) =>
  rewritesHistory
    ? Result.ok(undefined)
    : chatCommandOf(headers, message.role === "assistant" ? "answer" : "send");

/**
 * A request's member command after its receipt check: a retry of one already
 * accepted is refused with its turn, so it is not run again. Every target
 * takes this path, a cloud and a local turn alike.
 */
const receiptedMemberCommand = async ({
  safeDb,
  threadId,
  ...sent
}: MemberCommandRequest & {
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
}) =>
  await Result.gen(async function* () {
    const command = yield* memberCommandOf(sent);
    if (command === undefined) {
      return Result.ok(undefined);
    }
    const receipted = yield* Result.await(
      readChatCommandReceiptOutcome({ command, safeDb, threadId }),
    );
    return receipted === undefined ? Result.ok(command) : Result.err(receipted);
  });

/** What the receipt of a request's command, if it carries one, says. */
const commandReceiptOutcome = async ({
  command,
  ...scope
}: {
  command: ChatCommand | undefined;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
}) =>
  command === undefined
    ? Result.ok(undefined)
    : await readChatCommandReceiptOutcome({ command, ...scope });

/** A send's refusal as answered: a replayed command names its turn. */
const answeredSendRefusal = <E>(
  error: E | ChatCommandReplayedError,
  headers: ResponseHeaders,
) =>
  ChatCommandReplayedError.is(error)
    ? chatCommandReplayResponse(error, headers)
    : error;

/** The audit source of a turn's events: the member's, or what the server started it from. */
const chatTurnAuditSource = (
  started: ServerStartedChatTurn | undefined,
): UserDispatchSource => {
  if (started === undefined) {
    return "chat";
  }
  switch (started.type) {
    case "queue":
      return "chat_queue";
    case "limit-resume":
      return "chat_limit_resume";
    default:
      started satisfies never;
      return panic("Unknown server-started chat turn");
  }
};

type LatestMessagePlan = ReturnType<typeof planMessagePersistence>;

type UserMessageRewrite =
  { type: "planned"; plan: LatestMessagePlan } | { type: "missing_target" };

/**
 * The plan of a send that rewrites a stored user message. An edit writes the
 * edited message and the run answers it, never the stored copy it replaces.
 * A regeneration answers the stored message again and writes it back as
 * stored: the client's copy only names it, and a changed text is an edit,
 * kept and attributed as one. Any other send keeps its own plan.
 */
const planUserMessageRewrite = ({
  answerAgain,
  base,
  message,
  turnIntent,
}: {
  answerAgain: AnswerAgain | null;
  base: LatestMessagePlan;
  message: PersistableChatMessage;
  turnIntent: ChatTurnIntent | undefined;
}): UserMessageRewrite => {
  if (turnIntent === undefined) {
    return { type: "planned", plan: base };
  }
  if (
    turnIntent !== CHAT_TURN_INTENT.answerAgain &&
    base.persistencePlan.type !== "none"
  ) {
    return { type: "missing_target" };
  }
  switch (turnIntent) {
    // Its message is the server's own and takes a new id, so it is new to
    // the history it follows.
    case CHAT_TURN_INTENT.answerAgain: {
      const { memoryExtractionEligible } =
        answerAgain ?? panic("No question was answered again");
      return {
        type: "planned",
        plan: {
          existingIds: base.existingIds,
          messages: base.messages,
          persistencePlan: {
            copyOf: { memoryExtractionEligible },
            message,
            type: "insert",
          },
        },
      };
    }
    case CHAT_TURN_INTENT.edit:
      return {
        type: "planned",
        plan: {
          existingIds: base.existingIds,
          messages: base.messages.map((stored) =>
            stored.id === message.id ? message : stored,
          ),
          persistencePlan: { message, messageId: message.id, type: "update" },
        },
      };
    case CHAT_TURN_INTENT.regenerate: {
      const stored = base.messages.find(
        ({ id, role }) => id === message.id && role === "user",
      );
      return stored === undefined
        ? { type: "missing_target" }
        : {
            type: "planned",
            plan: {
              existingIds: base.existingIds,
              messages: base.messages,
              persistencePlan: {
                message: stored,
                messageId: stored.id,
                type: "update",
              },
            },
          };
    }
    default:
      turnIntent satisfies never;
      return panic("unhandled chat turn intent");
  }
};

type AcceptIncomingTurnOptions = {
  /** Who asked for the turn: the member, or their queue sending for them. */
  source: ChatTurnSource;
  /** What a request that answers a question again stores; else null. */
  answerAgain: AnswerAgain | null;
  accessibleSet: ReadonlySet<string>;
  accessibleWorkspaceIds: SafeId<"workspace">[];
  /** The request, with where its turn runs. */
  body: ChatSendRequest & { runTarget: ChatRunTarget };
  /** What `body.runTarget` rests on: the request, or its thread. */
  placement: TurnPlacement;
  effectiveContextMatterIds: SafeId<"workspace">[];
  lifecycle: ChatSendLifecycle;
  organizationId: SafeId<"organization">;
  place: ChatTurnPlace;
  recordAuditEvent: AuditRecorder;
  /** The interrupts a continuation answers (`validateMessage`). */
  answeredInterrupts: AnsweredInterrupts;
  safeDb: SafeDb;
  thread: ChatThreadState;
  uploadedMessage: PersistableChatMessage;
  userId: SafeId<"user">;
  /** The thread settings the request carries, stored as it is accepted. */
  threadSettings: SendThreadSettings;
  validationThreadState: ThreadValidationState;
  workspaceId: SafeId<"workspace"> | null;
  announceCommentsChange: AnnounceChatCommentsChange;
  flushSearchRepairs: FlushChatSearchRepairs;
  /** The member's command the request carries, its receipt already read. */
  command: ChatCommand | undefined;
};

type MemberMessageAcceptance = Pick<
  Parameters<typeof persistAcceptedMessageWithClaim>[0],
  "placement" | "refuseTurn"
>;

/** Where the member's message goes, and how a refusal to put it there reads. */
const memberMessageAcceptanceOf = ({
  replacesHistory,
  turnIntent,
}: {
  replacesHistory: boolean;
  turnIntent: ChatSendRequest["turnIntent"];
}): MemberMessageAcceptance => {
  if (!replacesHistory) {
    return { placement: { type: CHAT_MEMBER_MESSAGE_PLACEMENT.append } };
  }
  const { rewrite: type } = CHAT_MEMBER_MESSAGE_PLACEMENT;
  switch (turnIntent) {
    case CHAT_TURN_INTENT.edit:
      return {
        placement: { type, kind: CHAT_MESSAGE_REWRITE_KIND.edit },
        refuseTurn: refuseChatUserMessageEditTurn,
      };
    case CHAT_TURN_INTENT.answerAgain:
      return {
        placement: { type, kind: CHAT_MESSAGE_REWRITE_KIND.regenerate },
        refuseTurn: refuseAnswerAgainTurn,
      };
    case CHAT_TURN_INTENT.regenerate:
    case undefined:
      return {
        placement: { type, kind: CHAT_MESSAGE_REWRITE_KIND.regenerate },
      };
    default:
      turnIntent satisfies never;
      return panic("Unhandled chat turn intent");
  }
};

type PrepareAgentSandboxRunOptions = Pick<
  Parameters<typeof resolveChatSandboxPlan>[0],
  "organizationId" | "userId" | "workspaceIds"
> & { place: ChatTurnPlace };

/** The sandbox run of an agent turn; undefined for a turn of any other kind. */
const prepareAgentSandboxRun = async ({
  place,
  ...run
}: PrepareAgentSandboxRunOptions) => {
  if (place.type !== "cloud" || place.sandbox === null) {
    return Result.ok(undefined);
  }
  const { models, sandbox } = place;
  return await Result.tryPromise({
    try: async () =>
      await resolveChatSandboxPlan({
        ...run,
        approvals: sandbox.approvals,
        dataClass: "customer",
        managedAIResidency: models.managedAIResidency,
        runId: Bun.randomUUIDv7(),
      }),
    catch: (cause) =>
      cause instanceof HandlerError
        ? cause
        : new HandlerError({
            cause,
            message: "Failed to prepare agent sandbox run",
            status: 500,
          }),
  });
};

/** Persists the incoming message and establishes the turn's durable owner. */
const acceptIncomingTurn = async ({
  source,
  answerAgain,
  accessibleSet,
  accessibleWorkspaceIds,
  body,
  effectiveContextMatterIds,
  lifecycle,
  organizationId,
  place,
  placement,
  recordAuditEvent,
  answeredInterrupts,
  safeDb,
  thread,
  threadSettings,
  uploadedMessage,
  userId,
  validationThreadState,
  workspaceId,
  announceCommentsChange,
  flushSearchRepairs,
  command,
}: AcceptIncomingTurnOptions) =>
  await Result.gen(async function* () {
    const parsedMessage = parseMessage({
      accessibleWorkspaceIds,
      message: uploadedMessage,
    });
    const isExplicitRegeneration =
      body.turnIntent === CHAT_TURN_INTENT.regenerate;
    // An edit rewrites a user message this thread already stores; it was
    // authorized before the turn was read (`authorizeRequestedUserMessageEdit`)
    // and every later refusal carries the edit's typed codes.
    const isEdit = body.turnIntent === CHAT_TURN_INTENT.edit;
    if (
      isExplicitRegeneration &&
      (parsedMessage.message.role !== "user" ||
        body.truncateAfterMessageId !== undefined)
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Regeneration requires one unambiguous user-message target",
        }),
      );
    }
    const replayTargetMessageId =
      body.truncateAfterMessageId ??
      (isExplicitRegeneration ? parsedMessage.message.id : undefined);
    const replacesHistory =
      answerAgain !== null || replayTargetMessageId !== undefined;

    let messagesForPersistence: ChatThreadState["data"]["messages"] =
      thread.data.messages;
    // Every decision below reads this history; acceptance holds the turn to it.
    let plannedOnHistory = thread.data.historySnapshot;
    let deleteMessageIdsBeforeLatest: SafeId<"chatMessage">[] = [];
    let storedBeforeRewrite: TruncationTarget["storedMessages"] = [];
    let incomingMessageExists = false;
    if (answerAgain !== null) {
      messagesForPersistence = answerAgain.retainedMessages;
      storedBeforeRewrite = answerAgain.storedMessages;
      plannedOnHistory = answerAgain.snapshot;
      deleteMessageIdsBeforeLatest = answerAgain.removedMessageIds;
    } else if (replayTargetMessageId !== undefined) {
      if (
        parsedMessage.message.role !== "user" ||
        parsedMessage.message.id !== replayTargetMessageId
      ) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Truncation target must match the incoming user message",
          }),
        );
      }
      const truncationTarget = yield* Result.await(
        resolveTruncationTarget({
          safeDb,
          threadId: body.threadId,
          targetMessageId: replayTargetMessageId,
        }),
      );
      if (truncationTarget === null) {
        return Result.err(
          isEdit
            ? refuseChatUserMessageEditTarget()
            : new HandlerError({
                status: 400,
                message: "Truncation target was not found in the chat thread",
              }),
        );
      }
      messagesForPersistence = truncationTarget.messagesForPersistence;
      storedBeforeRewrite = truncationTarget.storedMessages;
      plannedOnHistory = truncationTarget.snapshot;
      deleteMessageIdsBeforeLatest =
        truncationTarget.deleteMessageIdsBeforeLatest;
      if (isExplicitRegeneration && truncationTarget.hasLaterUserMessage) {
        return Result.err(
          new HandlerError({
            status: 409,
            message: "Only the latest user turn can be regenerated",
          }),
        );
      }
    } else {
      incomingMessageExists = yield* Result.await(
        chatMessageExistsForThread({
          messageId: brandPersistedChatMessageId(parsedMessage.message.id),
          safeDb,
          threadId: body.threadId,
        }),
      );
    }

    const baseLatestMessagePlan = planMessagePersistence({
      message: parsedMessage.message,
      storedMessages: messagesForPersistence,
      incomingMessageExists,
    });
    const rewrite = planUserMessageRewrite({
      answerAgain,
      base: baseLatestMessagePlan,
      message: parsedMessage.message,
      turnIntent: body.turnIntent,
    });
    if (rewrite.type === "missing_target") {
      return Result.err(
        isEdit
          ? refuseChatUserMessageEditTarget()
          : new HandlerError({
              status: 409,
              message: "Regeneration target is not a persisted user message",
            }),
      );
    }
    const latestMessagePlan = rewrite.plan;
    if (
      replayTargetMessageId !== undefined &&
      latestMessagePlan.persistencePlan.type !== "update"
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Truncation requires updating an existing message",
        }),
      );
    }

    const incomingMessageWorkspaceIds = extractIncomingMessageWorkspaceIds({
      mentions: parsedMessage.mentions,
      message: parsedMessage.message,
    }).filter((id) => accessibleSet.has(id));
    const dataScopeRevision = replacesHistory
      ? threadDataScopeRevisionOf({
          after: latestMessagePlan.messages,
          before: readableMessagesOf(storedBeforeRewrite),
          threadWorkspaceId: workspaceId,
          usableWorkspaceIds: accessibleSet,
        })
      : { added: incomingMessageWorkspaceIds, leaving: [] };
    const dataScopeAfterIncomingMessage = reviseThreadDataScope(
      thread.data.dataWorkspaceIds,
      dataScopeRevision,
    );
    const toolWorkspaceIds = resolveToolWorkspaceIds({
      pinnedIds: effectiveContextMatterIds,
      accessibleWorkspaceIds,
    });
    const sandboxRunResult = await prepareAgentSandboxRun({
      organizationId,
      place,
      userId,
      workspaceIds: toolWorkspaceIds,
    });
    if (Result.isError(sandboxRunResult)) {
      return yield* Result.err(sandboxRunResult.error);
    }
    const sandboxRun = sandboxRunResult.value;
    const newTurnUserMessageId =
      parsedMessage.message.role === "user" &&
      latestMessagePlan.persistencePlan.type !== "none"
        ? parsedMessage.message.id
        : answerAgain?.userMessageId;
    const turnAcceptance =
      newTurnUserMessageId === undefined
        ? undefined
        : createChatTurnAcceptance({
            organizationId,
            placement,
            source,
            threadId: body.threadId,
            userId,
            userMessageId: newTurnUserMessageId,
            workspaceId,
          });
    // A turn the server starts (a queued message, a resume after a usage
    // limit) is sent only as a new turn that takes what it names; one that
    // would not store a new turn is not the server's to send.
    if (source.type !== "member" && turnAcceptance === undefined) {
      return Result.err(
        new HandlerError({
          status: 409,
          code: CHAT_QUEUE_ERROR_CODE.notDue,
          message: "The queued message is not the next one the queue may send",
        }),
      );
    }
    const persistenceProps = {
      acceptedSendMode: body.sendMode,
      recordAuditEvent,
      safeDb,
      threadId: body.threadId,
      turnAcceptance,
      userId,
      workspaceId,
      persistencePlan: latestMessagePlan.persistencePlan,
      dataScopeExpansion: replacesHistory
        ? undefined
        : { newWorkspaceIds: incomingMessageWorkspaceIds },
      flushSearchRepairs,
    } as const;

    // Accepting the request may add these matters to its thread; a refusal
    // of one names it.
    const namingRefusedMatters = async <T, E>(
      accepting: Promise<Result<T, E>>,
    ) => {
      const accepted = await accepting;
      return Result.isError(accepted)
        ? Result.err(
            await sharedScopeRefusalOf(accepted.error, {
              addedMatterIds: [
                ...dataScopeRevision.added,
                ...effectiveContextMatterIds,
              ],
              safeDb,
            }),
          )
        : accepted;
    };

    let turnExecution: ChatTurnExecution | null;
    let storedAnswers: StoredContinuationAnswers | undefined;
    let superseded: PersistableTerminalAssistantMessage | undefined;
    if (parsedMessage.message.role === "assistant" && answerAgain === null) {
      if (latestMessagePlan.persistencePlan.type !== "update") {
        return Result.err(
          new HandlerError({
            status: 409,
            message: "Interactive replay must update its owning message",
          }),
        );
      }
      const replay = persistClaimedReplayMessage({
        ...persistenceProps,
        command,
        answeredInterrupts,
        claim: {
          acceptedTurnId: null,
          continuationInteraction:
            getResumedUserInteraction({
              awaited: memberWaitsOf(
                validationThreadState.persistedMessage === null
                  ? null
                  : chatMessageFromPersisted({
                      content: validationThreadState.persistedMessage.content,
                      id: parsedMessage.message.id,
                      role: validationThreadState.persistedMessage.role,
                    }),
              ),
              message: parsedMessage.message,
            }) ?? undefined,
          incomingMessageId: parsedMessage.message.id,
          incomingMessageRole: parsedMessage.message.role,
          organizationId,
          runTarget: body.runTarget,
          threadId: body.threadId,
          userId,
          workspaceId,
        },
        persistencePlan: latestMessagePlan.persistencePlan,
        threadSettings,
      });
      ({ answers: storedAnswers, execution: turnExecution } =
        yield* Result.await(namingRefusedMatters(replay)));
      if (turnExecution !== null) {
        lifecycle.releaseSideEffects();
      }
    } else if (turnAcceptance === undefined) {
      const { persistencePlan } = latestMessagePlan;
      if (persistencePlan.type !== "none") {
        return panic("A user message to store starts a turn of its own");
      }
      turnExecution = yield* Result.await(
        namingRefusedMatters(
          claimStoredMessageTurn({
            ...persistenceProps,
            persistencePlan,
            claim: {
              acceptedTurnId: null,
              incomingMessageId: parsedMessage.message.id,
              incomingMessageRole: parsedMessage.message.role,
              organizationId,
              runTarget: body.runTarget,
              threadId: body.threadId,
              userId,
              workspaceId,
            },
            threadSettings,
          }),
        ),
      );
      // The message was already stored: when this command's own first
      // attempt stored it and took the turn, its receipt says so.
      if (turnExecution === null) {
        const receipted = yield* Result.await(
          commandReceiptOutcome({ command, safeDb, threadId: body.threadId }),
        );
        if (receipted !== undefined) {
          return Result.err(receipted);
        }
      }
    } else {
      const accepted = await persistAcceptedMessageWithClaim({
        ...persistenceProps,
        deleteMessageIds: deleteMessageIdsBeforeLatest,
        dataScopeRevision: replacesHistory ? dataScopeRevision : undefined,
        ...memberMessageAcceptanceOf({
          turnIntent: body.turnIntent,
          replacesHistory,
        }),
        plannedContextMode: thread.data.writeAccess.contextMode,
        plannedOnHistory,
        threadSettings,
        turnAcceptance,
        command,
      });
      if (Result.isError(accepted)) {
        if (ServerStartedTurnPlaceChangedError.is(accepted.error)) {
          if (source.type !== "member") {
            source.onPlaceChanged?.();
          }
          return Result.err(
            new HandlerError({
              status: 409,
              code: CHAT_QUEUE_ERROR_CODE.notDue,
              message: accepted.error.message,
            }),
          );
        }
        return await namingRefusedMatters(
          Promise.resolve(Result.err(accepted.error)),
        );
      }
      ({ execution: turnExecution, superseded } = accepted.value);
      if (deleteMessageIdsBeforeLatest.length > 0) {
        // People's comments on them stay, and stand elsewhere now.
        announceCommentsChange({
          organizationId,
          threadId: body.threadId,
          userId,
        });
      }
    }
    if (
      turnAcceptance !== undefined &&
      latestMessagePlan.persistencePlan.type !== "none"
    ) {
      lifecycle.releaseSideEffects();
    }
    if (turnExecution === null) {
      return Result.err(
        new HandlerError({
          code: CHAT_TURN_NOT_OWNED_ERROR_CODE,
          status: 409,
          message: "Chat turn has no durable execution owner",
        }),
      );
    }
    const owningAssistantMessage =
      parsedMessage.message.role === "assistant"
        ? parsedMessage.message
        : undefined;
    lifecycle.claimTurn(turnExecution, owningAssistantMessage, storedAnswers);
    const supersededMessage = superseded;
    return Result.ok({
      dataScopeAfterIncomingMessage,
      deleteMessageIdsBeforeLatest,
      // The run continues the thread as accepting the turn stored it.
      latestMessagePlan:
        supersededMessage === undefined
          ? latestMessagePlan
          : {
              ...latestMessagePlan,
              messages: latestMessagePlan.messages.map((message) =>
                message.id === supersededMessage.id
                  ? supersededMessage
                  : message,
              ),
            },
      owningAssistantMessage,
      parsedMessage,
      replacesHistory,
      // The messages accepting the turn rewrote, which the page holds.
      rewrittenOnAcceptance:
        supersededMessage === undefined ? [] : [supersededMessage.id],
      sandboxRun,
      toolWorkspaceIds,
      turnExecution,
    });
  });

type LoadStoredHistoryOptions = {
  /** Every stored message the run was handed except the one it continues. */
  historyIds: readonly SafeId<"chatMessage">[];
  /** The messages accepting the turn rewrote. */
  rewrittenOnAcceptance: readonly SafeId<"chatMessage">[];
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
};

/** What the client is shown of a run's history as stored, read the way the
 *  thread's page serves it. */
const loadStoredHistory = async ({
  historyIds,
  rewrittenOnAcceptance,
  safeDb,
  threadId,
}: LoadStoredHistoryOptions): Promise<Result<StoredHistory, SafeDbError>> => {
  const rewritten = await loadClientMessages({
    messageIds: rewrittenOnAcceptance,
    safeDb,
    threadId,
  });
  if (Result.isError(rewritten)) {
    return Result.err(rewritten.error);
  }
  if (rewritten.value.length !== rewrittenOnAcceptance.length) {
    panic("A stored message the run was handed is gone");
  }
  return Result.ok({
    loadServed: servedHistoryReader({ historyIds, safeDb, threadId }),
    rewrittenOnAcceptance: rewritten.value,
  });
};

type ChatToolsInput = Parameters<typeof getChatTools>[0];

type ValidateIncomingMessageOptions = Parameters<typeof validateMessage>[0] & {
  answerAgain: AnswerAgain | null;
};

/** An answer given again is judged over the server's own copy of its message. */
const validateIncomingMessage = async ({
  answerAgain,
  ...incoming
}: ValidateIncomingMessageOptions) =>
  answerAgain === null
    ? await validateMessage(incoming)
    : validateAnswerAgain({
        answerAgain,
        ownership: incoming.toolCallOwnership,
        tools: incoming.tools,
      });

type PrepareValidatedIncomingMessageOptions = {
  dependencies: {
    caseLawDb?: SendMessageDependencies["caseLawDb"];
    loadWebSearchProviders: typeof loadWebSearchProvidersForOrg;
    uploadMessageFiles: typeof uploadMessageFilesWithRollback;
  };
  authorization: {
    accessibleWorkspaceIds: SafeId<"workspace">[];
    memberRole: ChatToolsInput["memberRole"];
    pinServerValidatedWorkspaceId: ChatToolsInput["pinServerValidatedWorkspaceId"];
    requestedContextMatterIds: SafeId<"workspace">[];
    workspaceStatusById: ChatToolsInput["workspaceStatusById"];
  };
  lifecycle: ChatSendLifecycle;
  persistence: {
    recordAuditEvent: AuditRecorder;
    safeDb: SafeDb;
    scopedDb: ChatToolsInput["scopedDb"];
  };
  prerequisites: {
    activeDraftContext: InferOk<
      Awaited<ReturnType<typeof validateActiveDraftContext>>
    >;
    activeFileForTools: ChatToolsInput["activeFile"];
    validationThreadState: ThreadValidationState;
  };
  request: {
    /** What a request that answers a question again stores; else null. */
    answerAgain: AnswerAgain | null;
    body: ChatSendRequest;
    isClientConnectionAborted: () => boolean;
    organizationId: SafeId<"organization">;
    resume: Parameters<typeof validateMessage>[0]["resume"];
    userId: SafeId<"user">;
    userEmail: string;
    workspaceId: SafeId<"workspace"> | null;
  };
  tools: {
    featureAccessSnapshot: FeatureAccessSnapshot;
    disabledNativeToolSlugs: ChatToolsInput["disabledNativeToolSlugs"];
    registryDispatch: ChatToolsInput["registryDispatch"];
    docxEditRepresentation: NonNullable<
      ChatToolsInput["docxEditRepresentation"]
    >;
    editApplyMode: NonNullable<ChatToolsInput["editApplyMode"]>;
    externalMcpToolsLoader: LazyExternalMcpToolsLoader;
    refRegistry: ReturnType<typeof createChatRefRegistry>;
    toolDefectMemo: ReturnType<typeof createChatToolDefectMemo>;
    validationActiveSkillContext: ActiveChatSkillContext | null;
  };
};

/** An upload a legal hold refused answers with the shared hold refusal. */
const uploadRefusal = <UploadError>(
  error: UploadError | LegalHoldActiveError,
) => (LegalHoldActiveError.is(error) ? legalHoldRefusal(error) : error);

/** Validates the provider-facing message and adopts thread/file rollback ownership. */
const prepareValidatedIncomingMessage = async ({
  dependencies: { caseLawDb, loadWebSearchProviders, uploadMessageFiles },
  authorization: {
    accessibleWorkspaceIds,
    memberRole,
    pinServerValidatedWorkspaceId,
    requestedContextMatterIds,
    workspaceStatusById,
  },
  lifecycle,
  persistence: { recordAuditEvent, safeDb, scopedDb },
  prerequisites: {
    activeDraftContext,
    activeFileForTools,
    validationThreadState,
  },
  request: {
    answerAgain,
    body,
    isClientConnectionAborted,
    organizationId,
    resume,
    userId,
    userEmail,
    workspaceId,
  },
  tools: {
    featureAccessSnapshot,
    disabledNativeToolSlugs,
    registryDispatch,
    docxEditRepresentation,
    editApplyMode,
    externalMcpToolsLoader,
    refRegistry,
    toolDefectMemo,
    validationActiveSkillContext,
  },
}: PrepareValidatedIncomingMessageOptions) =>
  await Result.gen(async function* () {
    if (isClientConnectionAborted()) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Client disconnected before AI work started",
        }),
      );
    }

    // Resolve the org's web-search providers once (BYOK key first,
    // platform env key as fallback) and reuse for both the validation
    // and streaming tool sets.
    const webSearchProviders = await scopedDb(
      async (tx) => await loadWebSearchProviders(tx, organizationId),
    );

    if (isClientConnectionAborted()) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Client disconnected before AI work started",
        }),
      );
    }

    // Agent runs cannot use per-user external connectors. Keep them out of
    // validation too, so an invalid external-tool part is rejected by the
    // tool schema without starting connector discovery. Normal streaming
    // still reuses a validation-triggered load through the memoized loader.
    const externalToolsForValidation =
      turnRunModeOf(body) === CHAT_RUN_MODE.agent
        ? undefined
        : await resolveExternalToolsForValidation(
            body.message,
            externalMcpToolsLoader,
          );

    if (isClientConnectionAborted()) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Client disconnected before AI work started",
        }),
      );
    }

    // Tool input schemas don't depend on `accessibleWorkspaceIds`
    // (scope is checked at execute time, not in the schema), so we
    // can validate the incoming message against the broad set and
    // then rebuild the tools with the narrowed `effective` set
    // before streaming. This lets the picker's scope actually
    // govern tool authorization rather than just being persisted.
    // Validation tools include the broadest workspace surface, but
    // still honor thread/org gates for tools whose presence is an
    // explicit user or administrator opt-in.
    const validationTools = getChatValidationTools({
      // Validation never executes tools. Keep the schema available for
      // persisted calls even after this user's calendar grant is revoked.
      calendarTools: createCalendarTools({
        safeDb,
        recordAuditEvent,
        organizationId,
        userId,
        createAbortSignal: () =>
          panic("Validation-only calendar tools must not execute"),
      }),
      featureAccessSnapshot,
      organizationId,
      memberRole,
      pinServerValidatedWorkspaceId,
      requestWorkspaceId: workspaceId,
      refRegistry,
      toolDefectMemo,
      safeDb,
      scopedDb,
      threadId: body.threadId,
      workspaceId,
      userId,
      userEmail,
      pastChatScope: { type: PAST_CHAT_SCOPE_TYPE.allChats },
      // Schema validation runs against the user's full accessible
      // set; per-tool scope checks happen at execute time below.
      toolWorkspaceIds: resolveToolWorkspaceIds({
        pinnedIds: [],
        accessibleWorkspaceIds,
      }),
      activeFile: activeFileForTools,
      // Validation admits persisted browser calls from any client; the
      // streaming set below registers the tool only when this request's
      // client reports a live extension.
      browserExtension: {
        protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
        status: "connected",
      },
      editApplyMode,
      docxEditRepresentation,
      webSearchEnabled: validationThreadState.webSearchEnabled,
      webSearchProviders,
      externalTools: externalToolsForValidation,
      disabledNativeToolSlugs,
      registryDispatch,
      activeSkillContext: validationActiveSkillContext,
      recordAuditEvent,
      resolveMemorySourceWorkspaceIds: () =>
        resolveMemorySourceWorkspaceIds({
          accessibleWorkspaceIds: new Set(accessibleWorkspaceIds),
          contextMatterIds: [],
          dataWorkspaceIds: [],
          registeredWorkspaceIds: refRegistry.getRegisteredWorkspaceIds(),
          workspaceId,
        }),
      workspaceStatusById,
    });

    const validatedMessageResult = await validateIncomingMessage({
      answerAgain,
      message: body.message,
      persistedMessage: validationThreadState.persistedMessage,
      refRegistry,
      resume,
      safeDb,
      threadId: body.threadId,
      toolCallOwnership: toolCallOwnershipOf(body.runTarget),
      tools: validationTools,
      userId,
    });
    if (Result.isError(validatedMessageResult)) {
      // The wrapping try/finally closes `externalMcpToolsLoader` on this
      // exit path too (a no-op if this message never needed the external
      // tools) — no explicit close needed here.
      return Result.err(validatedMessageResult.error);
    }
    const validatedMessage = validatedMessageResult.value;
    // Judged on the text the model would read, after the composer HTML is
    // normalized, and before the thread is created or changed: a refused
    // message leaves nothing behind and reaches no provider.
    const contentResult = requireUserMessageContent(
      parseMessage({
        accessibleWorkspaceIds,
        message: validatedMessage.message,
      }).message,
    );
    if (Result.isError(contentResult)) {
      return Result.err(contentResult.error);
    }

    // Captured once and threaded through to generateThreadTitle below: the
    // generator's guard compares the thread's live title against this
    // value to detect any rename (even one whose titleSource column went
    // stale) rather than trusting titleSource alone.
    const initialThreadTitle = extractTitle(validatedMessage.message.parts);

    const thread = yield* Result.await(
      loadThread({
        caseLawDb,
        expectedThread: body.expectedThread,
        initialDataWorkspaceIds:
          activeDraftContext === null
            ? []
            : activeDraftContext.originDataWorkspaceIds,
        // The pins as sent (validated with `requestedContextMatterIds`);
        // undefined when the send names none.
        initialContextMatterIds: body.contextMatterIds,
        initialActiveSkill: body.activeSkill,
        organizationId,
        recordAuditEvent,
        safeDb,
        subjectDecisionId: body.activeDecision?.decisionId ?? null,
        threadId: body.threadId,
        title: initialThreadTitle,
        userId,
        workspaceId,
      }),
    );
    // Own the thread from creation through the first durable message. The
    // enclosing finally is the sole rollback boundary for every later
    // return, error, or SDK short-circuit before that persistence succeeds.
    lifecycle.adoptThread(thread);
    warnIgnoredSendContext({ body, thread });

    const activeDraft = body.activeDraft;
    if (activeDraft !== undefined) {
      const hasPersistedContext = thread.data.firstSend
        ? false
        : yield* Result.await(
            safeDb(async (tx) =>
              hasPersistedGeneratedDocumentActiveDraftContext({
                generatedDraft: {
                  originChatMessageId: activeDraft.originChatMessageId,
                  originChatThreadId: activeDraft.originChatThreadId,
                  toolCallId: activeDraft.toolCallId,
                },
                organizationId,
                threadId: thread.data.id,
                tx,
                userId,
              }),
            ),
          );
      if (
        !canUseChatThreadForGeneratedDocumentDraft({
          firstSend: thread.data.firstSend,
          hasPersistedContext,
        })
      ) {
        return Result.err(
          new HandlerError({
            status: 409,
            message:
              "Active generated document draft is not bound to this chat",
          }),
        );
      }
    }

    const stampedValidatedMessage = {
      ...validatedMessage,
      message: stampValidatedMessage({
        activeDraft: body.activeDraft,
        message: validatedMessage.message,
        shownVersion: activeFileForTools?.shownVersion,
      }),
    };

    // An existing thread takes the pins a send names once the send is
    // accepted; a send that names none keeps the stored ones, so re-sends
    // from cached transports don't silently widen access. Pins are always
    // intersected with the currently accessible set so a revoked workspace
    // cannot be re-authorized through a stale stored pin.
    const sendMatters = sendMattersOf({
      accessibleIds: accessibleWorkspaceIds,
      named:
        body.contextMatterIds === undefined
          ? undefined
          : requestedContextMatterIds,
      threadExists: thread.type === "existing",
    });
    const effectiveContextMatterIds = intersectAccessibleWorkspaceIds({
      pinnedIds:
        sendMatters.type === "named"
          ? sendMatters.matterIds
          : thread.data.contextMatterIds,
      accessibleWorkspaceIds,
    });

    const threadPlaceholders =
      body.sendMode === CHAT_SEND_MODE.anonymized
        ? yield* Result.await(
            readThreadPlaceholders({
              history: {
                messages: thread.data.messages,
                snapshot: thread.data.historySnapshot,
              },
              safeDb,
              threadId: thread.data.id,
            }),
          )
        : { listed: [], stored: [] };
    const thirdPartyBoundary = createChatThirdPartyBoundary({
      anonymizationScopeId: workspaceId ?? body.threadId,
      organizationId,
      placeholderStore: {
        type: "thread",
        safeDb,
        stored: threadPlaceholders.stored,
        threadId: thread.data.id,
      },
      scopedDb,
      sendMode: body.sendMode,
      threadRestorations: threadPlaceholders.listed,
      workspaceId: workspaceId ?? undefined,
    });

    // Uploads are durable, so stop before them when any earlier validation or
    // thread read observed a client disconnect. A created thread is taken
    // back on this exit path too.
    if (isClientConnectionAborted()) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Client disconnected before AI work started",
        }),
      );
    }

    const uploadResult = await (async () => {
      switch (body.turnIntent) {
        case undefined:
        case CHAT_TURN_INTENT.edit:
          return await uploadMessageFiles({
            message: stampedValidatedMessage.message,
            organizationId,
            recordAuditEvent,
            safeDb,
            threadId: thread.data.id,
            threadState: thread,
            userId,
          });
        // A regeneration answers the stored message again: the client's copy
        // only names it, so none of its file parts is stored. Only a new
        // message or an edit brings files of its own.
        case CHAT_TURN_INTENT.answerAgain:
        case CHAT_TURN_INTENT.regenerate:
          return Result.ok({
            message: stampedValidatedMessage.message,
            uploadedFiles: [],
          });
        default:
          body.turnIntent satisfies never;
          return panic("Unhandled chat turn intent");
      }
    })();
    if (Result.isError(uploadResult)) {
      // The upload helper already cleans a partial upload (and a newly
      // created thread) before returning an error.
      lifecycle.releaseSideEffects();
      return Result.err(uploadRefusal(uploadResult.error));
    }
    lifecycle.trackUploadedFiles(uploadResult.value.uploadedFiles);

    return Result.ok({
      effectiveContextMatterIds,
      initialThreadTitle,
      sendMatters,
      answeredInterrupts: validatedMessage.answeredInterrupts,
      thirdPartyBoundary,
      thread,
      uploadedFiles: uploadResult.value.uploadedFiles,
      uploadedMessage: uploadResult.value.message,
      webSearchProviders,
    });
  });

type AssembleTurnSystemPromptOptions = {
  chatContext: {
    systemSafe: ChatSafePromptLayers;
    systemUntrusted: ChatUntrustedPromptParts;
  };
  connectorSections: readonly PromptSection[];
  promptTarget: ChatPromptTarget;
  requestedSkillsPrompt: PromptSection;
  sendMode: ChatSendMode;
  withheldMatterIds: readonly SafeId<"workspace">[];
};

// The "safe" half is whatever the prompt builder declared safe. The
// anonymized-mode hint is a fixed assembler-owned addition, so callers cannot
// brand arbitrary strings as safe. The external MCP catalog is
// organization/user-configured text and requested skill bodies are
// user-authored, so both ride with the dynamic suffix and cross the boundary
// in anonymized mode.
const assembleTurnSystemPrompt = ({
  chatContext,
  connectorSections,
  promptTarget,
  requestedSkillsPrompt,
  sendMode,
  withheldMatterIds,
}: AssembleTurnSystemPromptOptions) => {
  const systemSafe =
    sendMode === CHAT_SEND_MODE.anonymized
      ? appendAnonymizedModeHintToChatSafePrompt(
          chatContext.systemSafe,
          promptTarget,
        )
      : chatContext.systemSafe;
  return {
    systemSafe,
    systemUntrusted: fitChatUntrustedPrompt({
      maxChars: systemPromptMaxChars(promptTarget),
      parts: redactAuthoredSections(
        [
          ...chatContext.systemUntrusted,
          ...connectorSections,
          requestedSkillsPrompt,
        ],
        withheldMatterIds,
      ),
      safeLayers: systemSafe,
    }),
  };
};

// An approval or question can split one answer over several sends. Only
// carry loads from this answer, after the history binding check has removed
// instructions the turn can no longer use.
const resumedSkillIds = (
  history: readonly ChatMessage[],
  messageId: string | undefined,
): Set<SafeId<"agentSkill">> => {
  const skillIds = new Set<SafeId<"agentSkill">>();
  if (messageId === undefined) {
    return skillIds;
  }
  const answer = history.find((message) => message.id === messageId);
  if (!answer) {
    return skillIds;
  }
  for (const part of answer.parts) {
    if (
      part.type === "tool-call" &&
      part.name === SKILL_CONTENT_TOOL_NAME.load
    ) {
      const loaded = historicalInstalledSkill(part);
      if (loaded !== null) {
        skillIds.add(loaded.skillId);
      }
    }
  }
  return skillIds;
};

export type SendMessageDependencies = {
  caseLawDb?: Parameters<typeof buildChatSystemPromptParts>[0]["caseLawDb"];
  legislationDb?: Parameters<
    typeof buildChatSystemPromptParts
  >[0]["legislationDb"];
  startAdmission?: typeof startExecutionAdmission;
  compactMessagesForContext: typeof compactMessagesForContext;
  createRefRegistry: typeof createChatRefRegistry;
  announceCommentsChange: AnnounceChatCommentsChange;
  flushSearchRepairs: FlushChatSearchRepairs;
  loadExternalMcpTools: typeof loadExternalMcpToolsForUser;
  loadWebSearchProviders: typeof loadWebSearchProvidersForOrg;
  /**
   * The gateway a turn bound for the member's computer runs through. Defaults
   * to this process's own.
   */
  localRunRuntime?: ResolveChatLocalRunOptions["runtime"];
  /** The tools a run on the member's computer is served over MCP. */
  loadLocalRunMcpTools?: typeof loadLocalRunMcpTools;
  /**
   * Rebuilds live authority when a delayed registry tool runs. Defaults to
   * fresh credential-boundary membership, matter, and database scopes.
   */
  resolveCurrentExecutionContext?: ResolveCurrentChatExecutionContext;
  rollbackSideEffects: typeof rollbackUnpersistedChatSideEffects;
  streamResponse: typeof streamChat;
  loadSkillLawNotices?:
    | ((
        options: TurnLawNoticeOptions,
      ) => ReturnType<typeof loadSkillLawNotices>)
    | undefined;
  /** Where a new thread's title is generated; this process's own by default. */
  titleCompletionDeps?: Parameters<
    typeof generateThreadTitle
  >[0]["completionDeps"];
  uploadMessageFiles: typeof uploadMessageFilesWithRollback;
};

export const SEND_MESSAGE_DEPENDENCIES: SendMessageDependencies = {
  compactMessagesForContext,
  createRefRegistry: createChatRefRegistry,
  announceCommentsChange: announceChatCommentsChange,
  flushSearchRepairs: flushChatThreadSearchRepairs,
  loadExternalMcpTools: loadExternalMcpToolsForUser,
  loadWebSearchProviders: loadWebSearchProvidersForOrg,
  rollbackSideEffects: rollbackUnpersistedChatSideEffects,
  streamResponse: streamChat,
  uploadMessageFiles: uploadMessageFilesWithRollback,
};

/**
 * The thread's names, read by a request that owns the thread's turn; a read
 * that fails fails the turn.
 */
const readOwnedTurnThreadNames = async ({
  lifecycle,
  safeDb,
  threadId,
}: {
  lifecycle: ChatSendLifecycle;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
}): Promise<Result<ChatThreadNamesRead, SafeDbError>> => {
  const read = await safeDb(
    async (tx) => await readChatThreadNames({ threadId, tx }),
  );
  if (Result.isError(read)) {
    await lifecycle.failCurrentTurn("persistence", true);
  }
  return read;
};

const settleInternalPreflight = async <T, E>(
  pending: Promise<Result<T, E>>,
  lifecycle: ChatSendLifecycle,
): Promise<Result<T, E>> => {
  const result = await pending;
  if (Result.isError(result)) {
    await lifecycle.failCurrentTurn("internal", true);
  }
  return result;
};

type RecordPromptReadsOptions = {
  lifecycle: ChatSendLifecycle;
  matterIds: readonly SafeId<"workspace">[];
  recorder: ToolReadScopeRecorder<SafeDbError | HandlerError>;
  safeDb: SafeDb;
};

/**
 * The prompt holds these matters' memories: a turn whose chat cannot carry one
 * of them never reaches a model.
 */
const recordPromptReads = async ({
  lifecycle,
  matterIds,
  recorder,
  safeDb,
}: RecordPromptReadsOptions) => {
  const recorded = await recorder.recordPromptReads(matterIds);
  if (Result.isOk(recorded)) {
    return recorded;
  }
  await lifecycle.failCurrentTurn("internal", true);
  return Result.err(
    await sharedScopeRefusalOf(recorded.error, {
      addedMatterIds: matterIds,
      safeDb,
    }),
  );
};

const currentExecutionContextReader = (dependencies: SendMessageDependencies) =>
  dependencies.resolveCurrentExecutionContext ??
  resolveCredentialMemberExecutionContext;

type LoadTurnPromptTargetOptions = Omit<
  Parameters<typeof loadLocalRunMcpTools>[0],
  "openDocument"
> & {
  /** The chat tools a turn on stella's models registers. */
  cloudTools: () => ChatToolAvailability;
  consult: ChatConsultRequest | undefined;
  loadMcpTools: typeof loadLocalRunMcpTools;
  /** The document a run on the computer may suggest changes to. */
  loadOpenDocument: () => ReturnType<typeof openDocumentForLocalRun>;
  runTarget: ChatRunTarget | undefined;
};

type TurnPromptTarget = {
  openDocument: ChatLocalRunDocument | null;
  promptTarget: ChatPromptTarget;
};

/**
 * What reads the turn's prompt and the tools it has. The model that writes a
 * consult's answer has none, and its turn offers none. A coding agent on the
 * member's computer answers with its own tools and the ones its own MCP
 * session will be served, read the way that session reads them, so its prompt
 * names none of stella's cloud tools or settings, and says how its web search
 * and stella's write tools run at the turn's permission level. A turn bound
 * for a computer runs there or is refused, so the run target alone decides.
 */
const loadTurnPromptTarget = async ({
  cloudTools,
  consult,
  loadMcpTools,
  loadOpenDocument,
  runTarget,
  ...run
}: LoadTurnPromptTargetOptions): Promise<
  Result<TurnPromptTarget, HandlerError<500> | SafeDbError>
> => {
  if (consult !== undefined) {
    return Result.ok({
      openDocument: null,
      promptTarget: {
        type: "consult_answer",
        writtenOn: isLocallySynthesizedConsult(consult) ? "computer" : "stella",
      },
    });
  }
  if (
    runTarget === undefined ||
    runTarget.kind === CHAT_RUN_TARGET_KIND.cloud
  ) {
    return Result.ok({
      openDocument: null,
      promptTarget: { type: "cloud", tools: cloudTools() },
    });
  }
  const opened = await loadOpenDocument();
  if (Result.isError(opened)) {
    return Result.err(opened.error);
  }
  const openDocument = opened.value;
  const served = await loadMcpTools({ ...run, openDocument });
  return served.map((tools) => ({
    openDocument,
    promptTarget: {
      type: "local_run",
      ...tools,
      // By the permission level alone: the run's start replaces it once the
      // picked computer takes the member's standing permission
      // (`instructionsWithWebSearch`).
      webSearch: localRunWebSearch({
        approvals: runTarget.approvals,
        granted: [],
        harness: runTarget.harness,
        network: "open",
      }),
      stellaWrites:
        CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS[runTarget.harness][
          runTarget.approvals
        ],
    },
  }));
};

/** A turn on the computer gets its files, unless a raw copy would defeat anonymization. */
const turnCopiesFiles = (
  localRun: LocalChatRun | undefined,
  sendMode: ChatSendMode,
) => localRun !== undefined && sendMode !== CHAT_SEND_MODE.anonymized;

const interfaceLanguageOf = (userContext: IncomingUserContext | undefined) =>
  userContext === undefined
    ? undefined
    : (resolveUiLocale(userContext.locale) ?? undefined);

type LocalRunForTurnOptions = {
  attachments: readonly LocalRunAttachment[];
  localRun: LocalChatRun | undefined;
  openDocument: ChatLocalRunDocument | null;
  origin: LocalRunAppIssuer;
};

const localRunForTurn = ({
  attachments,
  localRun,
  openDocument,
  origin,
}: LocalRunForTurnOptions): LocalChatRun | undefined =>
  localRun
    ?.withAttachments(attachments)
    .withOpenDocument(openDocument)
    .withResourceOrigin(origin);

const validateConsultTurn = ({
  consult,
  messageRole,
  resume,
}: {
  consult: unknown;
  messageRole: string;
  resume: readonly { interruptId: string }[] | undefined;
}): Result<void, HandlerError> => {
  if (
    consult !== undefined &&
    (resume !== undefined || messageRole !== "user")
  ) {
    return Result.err(
      new HandlerError({
        status: 422,
        code: CHAT_CONTINUATION_REJECTED_ERROR_CODE,
        message:
          "Multi-model consult cannot be combined with a tool approval or interrupt continuation.",
      }),
    );
  }
  return Result.ok(undefined);
};

/** The check of a synced document's SharePoint file before the turn failed. */
const SHAREPOINT_REFRESH_FAILED = failureSink({
  event: "chat.send.sharepoint_refresh_failed",
  expected: [],
});

/** Pulling a newer SharePoint file writes a version of the document. */
const SHAREPOINT_REFRESH_PERMISSIONS = {
  entity: ["update"],
} as const satisfies PermissionInput;

/**
 * How this turn's changes to the open document are made. A run on the member's
 * computer always leaves them for review, whatever the send says: it never
 * writes a version, so nothing is pulled or bound for one. An approval response
 * on `suggest_changes` pins the turn to auto: only the apply variant requests
 * approval, and the composer selection may have changed since the call was
 * issued.
 */
const turnEditApplyMode = ({
  editApplyMode,
  message,
  runTarget,
}: Pick<
  ChatSendRequest,
  "editApplyMode" | "message" | "runTarget"
>): NonNullable<ChatToolsInput["editApplyMode"]> => {
  if (runTarget?.kind === CHAT_RUN_TARGET_KIND.local) {
    return CHAT_EDIT_APPLY_MODE.manual;
  }
  return hasSuggestChangesApprovalResponse(message.parts)
    ? CHAT_EDIT_APPLY_MODE.auto
    : (editApplyMode ?? DEFAULT_CHAT_EDIT_APPLY_MODE);
};

type RefreshAutomaticEditTargetOptions = Omit<
  Parameters<typeof resolveRegisteredDocxEditMode>[0],
  "recordAuditEventAvailable" | "requestWorkspaceId" | "toolWorkspaceIds"
> & {
  accessibleWorkspaceIds: readonly SafeId<"workspace">[];
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/**
 * An automatic edit of a SharePoint-synced document starts from the file's
 * newest content: on a turn that registers the automatic edit, a newer file
 * is pulled before the turn binds the edit to the current version. A check
 * SharePoint refuses is left to the write, which reports it.
 */
const refreshAutomaticEditTarget = async ({
  accessibleWorkspaceIds,
  activeFile,
  organizationId,
  recordAuditEvent,
  safeDb,
  userId,
  workspaceId,
  ...docxEdit
}: RefreshAutomaticEditTargetOptions): Promise<void> => {
  if (
    activeFile === undefined ||
    workspaceId === null ||
    resolveRegisteredDocxEditMode({
      ...docxEdit,
      activeFile,
      recordAuditEventAvailable: true,
      requestWorkspaceId: workspaceId,
      toolWorkspaceIds: intersectAccessibleWorkspaceIds({
        pinnedIds: [workspaceId],
        accessibleWorkspaceIds,
      }),
    }) !== CHAT_EDIT_APPLY_MODE.auto
  ) {
    return;
  }
  const refreshed = await refreshLinkedDocumentBeforeAgentEdit({
    writer: {
      safeDb,
      authority: {
        type: "current-member",
        authorize: async (tx, matterMode) => {
          await requireCurrentActiveWorkspaceMemberPermission({
            db: tx,
            matterMode,
            organizationId,
            userId,
            workspaceId,
            permissions: SHAREPOINT_REFRESH_PERMISSIONS,
          });
        },
      },
      organizationId,
      workspaceId,
      userId,
      recordAuditEvent,
    },
    entityId: activeFile.entityId,
    now: new Date(),
  });
  if (Result.isError(refreshed)) {
    observeFailure(refreshed.error, {
      sink: SHAREPOINT_REFRESH_FAILED,
      ctx: { workspaceId, entityId: activeFile.entityId },
    });
  }
};

const sendThreadSettingsOf = ({
  matters,
  requestedRunTarget,
  resumed,
  thread,
}: {
  matters: SendThreadSettings["matters"];
  requestedRunTarget: ChatSendRequest["runTarget"];
  resumed: boolean;
  thread: AcceptIncomingTurnOptions["thread"];
}): SendThreadSettings => ({
  adoption: thread.type === "existing" ? thread.adoption : null,
  matters,
  runTarget: {
    requested: requestedRunTarget,
    resumed,
  },
});

/**
 * The stored turn a send goes on with. A rewrite starts a turn of its own; any
 * other send of a message whose turn has not ended goes on with that turn.
 */
const continuedTurnOf = (
  { turnIntent }: Pick<ChatSendRequest, "turnIntent">,
  { activeTurn }: Pick<ThreadValidationState, "activeTurn">,
) => (turnIntent === undefined ? activeTurn : null);

export const createSendMessage = (
  dependencies: SendMessageDependencies = SEND_MESSAGE_DEPENDENCIES,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      body: transportBody,
      createAuditRecorder,
      getAccessibleWorkspaces,
      getWorkspaceAccess,
      headers,
      memberRole,
      pinServerValidatedWorkspaceId,
      recordAuditEvent,
      request,
      safeDb,
      scopedDb,
      session,
      set,
      user,
      getOrgAISettings,
    }): SafeHandlerGenerator<
      Response | HttpStatusResponse<202, QueuedSendAnswer>
    > {
      const requestedBody = transportBody.forwardedProps;
      const parentRunId =
        "parentRunId" in requestedBody ? requestedBody.parentRunId : undefined;
      const resume =
        "resume" in requestedBody ? requestedBody.resume : undefined;
      let acceptedLifecycle: ChatSendLifecycle | undefined = undefined;
      const isClientConnectionAborted = () =>
        acceptedLifecycle === undefined
          ? request.signal.aborted
          : acceptedLifecycle.isClientConnectionAborted(request.signal);

      if (isClientConnectionAborted()) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Client disconnected before AI work started",
          }),
        );
      }

      if (hasAgUiEnvelopeCorrelationMismatch(transportBody)) {
        return Result.err(
          new HandlerError({
            status: 400,
            message:
              "AG-UI envelope correlation does not match forwarded input",
          }),
        );
      }

      yield* assertDevModelOverride(requestedBody.devModelId);
      if (parentRunId === requestedBody.runId) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "AG-UI child run must differ from its parent run",
          }),
        );
      }
      yield* validateConsultTurn({
        consult: requestedBody.consult,
        messageRole: requestedBody.message.role,
        resume,
      });
      if (
        resume !== undefined &&
        new Set(resume.map(({ interruptId }) => interruptId)).size !==
          resume.length
      ) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "AG-UI interrupt resume contains duplicate ids",
          }),
        );
      }
      const externalMcpNullUnionStrategy = "json-schema";

      const accessibleWorkspaces = yield* Result.await(
        Result.tryPromise(async () => await getAccessibleWorkspaces()),
      );
      const accessibleWorkspaceIds = usableWorkspaceIds(accessibleWorkspaces);
      // Real per-workspace statuses for the projected write tools' MCP context.
      // The usable ID set includes archived workspaces, so the write handlers'
      // `ensureActiveWorkspace` gate must see the true status (not a default) to
      // keep archived matters read-only.
      const workspaceStatusById = new Map<
        string,
        AccessibleWorkspace["status"]
      >(
        accessibleWorkspaces.map((workspace) => [
          workspace.id,
          workspace.status,
        ]),
      );
      const scope = yield* resolveChatScope({
        admitted: "active",
        getWorkspaceAccess,
        workspaceId: requestedBody.workspaceId,
      });

      const workspaceId =
        scope.scope === "workspace" ? scope.workspaceId : null;
      // An edit replaces one of the requester's own user messages and drops
      // every later turn: authorize it before anything else reads or writes
      // the thread.
      yield* Result.await(
        authorizeRequestedUserMessageEdit({
          body: requestedBody,
          organizationId: session.activeOrganizationId,
          safeDb,
          userId: user.id,
        }),
      );
      const answerAgain = yield* Result.await(
        authorizeRequestedAnswerAgain({
          body: requestedBody,
          organizationId: session.activeOrganizationId,
          safeDb,
          userId: user.id,
        }),
      );
      const registryDispatchResult = Result.tryPromise({
        try: async () =>
          await getOrganizationRegistryDispatch({
            organizationId: session.activeOrganizationId,
            scopedDb,
          }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Failed to load business registry availability",
            cause,
          }),
      });
      const turnOrganization = yield* Result.await(
        loadTurnOrganization({
          organizationId: session.activeOrganizationId,
          safeDb,
        }),
      );
      const disabledNativeToolSlugs = getDisabledNativeToolSlugs({
        practiceJurisdictions: turnOrganization.practiceJurisdictions,
        nativeToolOverrides: turnOrganization.nativeToolOverrides,
      });
      const registryDispatch = yield* Result.await(registryDispatchResult);

      // The body's contextMatterIds is the AI's "draw-from" set —
      // distinct from the chat's own scope (workspaceId/global). It
      // may include the chat's matter plus any others the user wants
      // in scope, validated against the user's accessible matters.
      // Empty (or omitted) means "no matters pinned" — the AI is
      // expected to discover relevant matters via the readonly
      // Stella API instead of being preloaded with thousands of IDs.
      const requestedContextMatterIds = normalizeOptionalArray(
        requestedBody.contextMatterIds,
      );
      const accessibleSet = new Set<string>(accessibleWorkspaceIds);
      if (!requestedContextMatterIds.every((id) => accessibleSet.has(id))) {
        return Result.err(
          new HandlerError({
            status: 403,
            message: "contextMatterIds includes inaccessible matter",
          }),
        );
      }

      // Records tool calls that failed with a server defect so every toolset
      // built this turn refuses to re-execute the identical call (see
      // `ChatToolDefectMemo`).
      const toolDefectMemo = createChatToolDefectMemo();
      // `hasActiveDocxFileClient` is narrower than the combined
      // `suggest_changes` gate: only the file overlay
      // (`file-chat-overlay.tsx`) mounts the auto-run watcher that resolves
      // the folio-agents `read_document` / `find_text` tools via
      // `addToolResult`. Template Studio has no such watcher, so a tool call
      // there would hang the session until reload. `docxSuggestionSurface`
      // picks which client executor resolves `suggest_changes`, hence which
      // per-surface schema the model sees. Computed once and reused for tool
      // registration (validation + streaming), the matching prompt guidance
      // below, and, from the same helper, the composer's skill-availability
      // check.
      const {
        docxSuggestionSurface,
        hasActiveDocxEditClient,
        hasActiveDocxFileClient,
      } = resolveChatDocumentClients({
        activeFileSupportsDocxEdits:
          requestedBody.activeFile?.supportsDocxEdits === true,
        hasActiveDraft: requestedBody.activeDraft !== undefined,
        hasActiveTemplate: requestedBody.activeTemplate !== undefined,
      });
      // Per-turn DOCX-edit review-mode setting: which of the two mutually
      // exclusive `suggest_changes` variants (client-executed queue for
      // manual, server-executed apply for auto) `getChatTools` registers,
      // and (for auto) which redline representation it applies with.
      // Resolved once (the apply mode by `turnEditApplyMode`, when the turn's
      // place is known) and reused for both the validation and streaming tool
      // sets below, matching every other per-turn setting on this path.
      const docxEditRepresentation =
        requestedBody.docxEditRepresentation ??
        DEFAULT_DOCX_EDIT_REPRESENTATION;
      const activeFile = requestedBody.activeFile;
      // An accepted command's retry is answered before anything checks the
      // request against the thread, which the first attempt has changed, or
      // pulls the document it names.
      const command = yield* Result.await(
        receiptedMemberCommand({
          headers,
          message: requestedBody.message,
          rewritesHistory: requestedBody.turnIntent !== undefined,
          safeDb,
          threadId: requestedBody.threadId,
        }).then((receipted) =>
          receipted.mapError((error) =>
            answeredSendRefusal(error, set.headers),
          ),
        ),
      );
      const validationThreadState = yield* Result.await(
        readThreadValidationState({
          caseLawDb: dependencies.caseLawDb,
          initialActiveSkill: requestedBody.activeSkill,
          messageId: requestedBody.message.id,
          organizationId: session.activeOrganizationId,
          safeDb,
          threadId: requestedBody.threadId,
          userId: user.id,
          workspaceId,
        }),
      );
      yield* refuseUnshownPlace({
        shown: requestedBody.shownPlace,
        settled: validationThreadState.settledRunTarget,
      });
      // Every decision below reads where the turn runs from here, so a send
      // that names no target (the phone's) runs where its thread runs, exactly
      // as one that restates it, and a queued one where the queue placed it.
      const placement = yield* Result.await(
        turnRunTarget({
          continued: continuedTurnOf(requestedBody, validationThreadState),
          serverStarted: session.serverStartedTurn,
          send: requestedBody,
          readApprovalCeiling: async () =>
            await readLocalRunApprovalCeiling(
              safeDb,
              session.activeOrganizationId,
            ),
          thread: validationThreadState.runTarget,
        }),
      );
      const body = { ...requestedBody, runTarget: placement.runTarget };
      yield* refuseComputerWhileCoworking(
        body.runTarget,
        validationThreadState.writeAccess,
      );
      yield* refuseAnswerAgainOnComputer({
        answersAgain: answerAgain !== null,
        runTarget: body.runTarget,
      });
      // Before anything is written: a turn stella's models cannot answer
      // leaves nothing behind, and one on a computer goes on without them.
      const place = yield* Result.await(
        decideChatTurnPlace({
          consult: body.consult,
          devModelId: body.devModelId,
          getOrgAISettings,
          organizationId: session.activeOrganizationId,
          runMode: body.runMode,
          runTarget: body.runTarget,
          safeDb,
          thread: validationThreadState.modelSelection,
          userId: user.id,
        }),
      );
      const editApplyMode = turnEditApplyMode(body);
      await refreshAutomaticEditTarget({
        accessibleWorkspaceIds,
        activeFile,
        editApplyMode,
        hasActiveDocxEditClient,
        memberRole,
        organizationId: session.activeOrganizationId,
        recordAuditEvent,
        safeDb,
        userId: user.id,
        workspaceId,
        workspaceStatusById,
      });
      const boundActiveFile = yield* Result.await(
        bindActiveFile({ activeFile, editApplyMode, safeDb, workspaceId }),
      );
      // Validation only builds tool schemas and never shows the model a ref;
      // the registry that does is built once this request owns the turn.
      const validationRefRegistry = createChatRefRegistry(
        validationThreadState.threadNames.refBindings,
        validationThreadState.threadNames.retiredRefs,
      );
      const activeDraftContext = yield* Result.await(
        validateActiveDraftContext({
          activeDraft: body.activeDraft,
          organizationId: session.activeOrganizationId,
          safeDb,
          userId: user.id,
        }),
      );
      const validationActiveSkillContext = yield* Result.await(
        resolveActiveChatSkillContext({
          activeSkill: validationThreadState.activeSkill,
          memberRole,
          organizationId: session.activeOrganizationId,
          safeDb,
          userId: user.id,
        }),
      );
      // Lazy and memoized: connector discovery only runs once some caller
      // actually needs the tools (validation only needs them when
      // `messageNeedsExternalMcpValidation` is true; the streaming pass
      // always needs them), and at most once per send no matter how many
      // callers ask — `createLazyExternalMcpToolsLoader` caches the first
      // call's promise, so a validation-triggered load is reused by the
      // streaming pass instead of running discovery twice.
      // The lifecycle owner tracks whether closing loaded connectors passed to
      // the streaming response, so every earlier exit still closes them once.
      const externalMcpToolsLoader = createLazyExternalMcpToolsLoader(
        async () =>
          await dependencies.loadExternalMcpTools({
            executionAudit: {
              recordAuditEvent,
              safeDb,
              threadId: body.threadId,
            },
            nullUnionStrategy: externalMcpNullUnionStrategy,
            organizationId: session.activeOrganizationId,
            permit: grantThirdPartyOutboundPermit(),
            safeDb,
            userId: user.id,
          }),
      );
      const lifecycle = new ChatSendLifecycle({
        startAdmission: dependencies.startAdmission ?? startExecutionAdmission,
        flushSearchRepairs: dependencies.flushSearchRepairs,
        externalMcpToolsLoader,
        mode: CHAT_TURN_BOUNDARY_MODE[body.sendMode],
        organizationId: session.activeOrganizationId,
        recordAuditEvent,
        resumedAnswers: new ResumedAnswers({ headers: set.headers }),
        safeDb,
        scopedDb,
        senderRole: roleForDisplay(memberRole),
        threadId: body.threadId,
        userId: user.id,
        workspaceId,
        rollbackSideEffects: dependencies.rollbackSideEffects,
      });
      acceptedLifecycle = lifecycle;

      // The try/finally starts immediately after the loader is constructed
      // (rather than just around the streaming pass) so that a throw from
      // any of the awaited steps below — web-search provider load,
      // tool-set construction, message validation — still closes
      // `externalMcpToolsLoader` (a no-op if nothing was ever loaded)
      // instead of leaking MCP clients. The streaming pass takes over connector
      // ownership once it starts consuming the clients; until then this
      // `finally` is the sole owner. `Result.gen`'s `yield*` short-circuit resumes the
      // generator via `.return()`, which unwinds this `finally` like a normal
      // early `return` would.
      try {
        const featureAccessSnapshot = yield* Result.await(
          loadFeatureAccessSnapshot({
            safeDb,
            organizationId: session.activeOrganizationId,
            userId: user.id,
          }),
        );
        // Read live, not from the cached session: turning memory off holds
        // from the next message on every device. Only asked where memory is
        // on at all; without it there is nothing to take away.
        const memoryInAnswers = isFeatureEnabled(
          featureAccessSnapshot,
          AI_MEMORY_FEATURE_ID,
          {
            organizationId: session.activeOrganizationId,
            userId: user.id,
          },
        )
          ? yield* Result.await(
              safeDb(async (tx) => await readMemoryInAnswers(tx, user.id)),
            )
          : false;
        const preparedIncomingMessage = yield* Result.await(
          prepareValidatedIncomingMessage({
            dependencies: {
              caseLawDb: dependencies.caseLawDb,
              loadWebSearchProviders: dependencies.loadWebSearchProviders,
              uploadMessageFiles: dependencies.uploadMessageFiles,
            },
            authorization: {
              accessibleWorkspaceIds,
              memberRole,
              pinServerValidatedWorkspaceId,
              requestedContextMatterIds,
              workspaceStatusById,
            },
            lifecycle,
            persistence: { recordAuditEvent, safeDb, scopedDb },
            prerequisites: {
              activeDraftContext,
              activeFileForTools: boundActiveFile,
              validationThreadState,
            },
            request: {
              answerAgain,
              body,
              isClientConnectionAborted,
              organizationId: session.activeOrganizationId,
              resume,
              userId: user.id,
              userEmail: user.email,
              workspaceId,
            },
            tools: {
              featureAccessSnapshot,
              disabledNativeToolSlugs,
              registryDispatch,
              docxEditRepresentation,
              editApplyMode,
              externalMcpToolsLoader,
              refRegistry: validationRefRegistry,
              toolDefectMemo,
              validationActiveSkillContext,
            },
          }),
        );
        const {
          effectiveContextMatterIds,
          initialThreadTitle,
          sendMatters,
          answeredInterrupts,
          thirdPartyBoundary,
          thread,
          uploadedFiles,
          uploadedMessage,
          webSearchProviders,
        } = preparedIncomingMessage;

        // Whether a turn may be asked to run on a computer at all. Which
        // computer takes it is decided once the turn is stored, as its run
        // starts, so a computer that cannot take it fails the turn the
        // member's message is stored with.
        const localRun = yield* Result.await(
          resolveChatLocalRun({
            runTarget: body.runTarget,
            agentSandboxRequested: body.runMode === CHAT_RUN_MODE.agent,
            resumesPausedRun: resume !== undefined,
            featureAccessSnapshot,
            userId: user.id,
            organizationId: session.activeOrganizationId,
            chatThreadId: body.threadId,
            workspaceIds: resolveToolWorkspaceIds({
              pinnedIds: effectiveContextMatterIds,
              accessibleWorkspaceIds,
            }),
            readApprovalCeiling: async () =>
              await readLocalRunApprovalCeiling(
                safeDb,
                session.activeOrganizationId,
              ),
            readLocalRunSettings: async () =>
              await readLocalRunSettings(safeDb, session.activeOrganizationId),
            readBrowserSiteGrants: async () =>
              personalContextAllowed(
                thread.data.writeAccess.contextMode,
                "browser",
              )
                ? (
                    await loadBrowserSiteGrants({
                      organizationId: session.activeOrganizationId,
                      safeDb,
                      userId: user.id,
                    })
                  ).map((grants) => grants.map(({ origin }) => origin))
                : Result.ok([]),
            readAgentPermissions: async () =>
              await safeDb(
                async (tx) =>
                  await readAgentPermissionsOnTx(tx, {
                    organizationId: session.activeOrganizationId,
                    userId: user.id,
                  }),
              ),
            auditNetworkRefusal: async ({ harness, network }) => {
              const recorded = await safeDb(
                async (tx) =>
                  await recordAuditEvent(tx, {
                    action: AUDIT_ACTION.LOCAL_RUN_NETWORK_POLICY_REFUSED,
                    resourceType: AUDIT_RESOURCE_TYPE.ORGANIZATION_SETTINGS,
                    resourceId: session.activeOrganizationId,
                    metadata: {
                      harness,
                      localRunNetworkMode: network,
                      chatThreadId: body.threadId,
                    },
                  }),
              );
              if (recorded.isErr()) {
                observeFailure(recorded.error, {
                  sink: NETWORK_REFUSAL_AUDIT_FAILED,
                  ctx: { threadId: body.threadId },
                });
              }
            },
            steeredQueue: createSteeredQueue({
              organizationId: session.activeOrganizationId,
              recordAuditEvent,
              safeDb,
              threadId: body.threadId,
              userId: user.id,
            }),
            ...(dependencies.localRunRuntime === undefined
              ? {}
              : { runtime: dependencies.localRunRuntime }),
          }),
        );
        const threadSettings = sendThreadSettingsOf({
          matters: sendMatters,
          requestedRunTarget: requestedBody.runTarget,
          resumed: resume !== undefined,
          thread,
        });
        const held = yield* Result.await(
          holdSendWhileComputerAway({
            body: requestedBody,
            control: resolveLocalRunControl(dependencies.localRunRuntime),
            lifecycle,
            localRun,
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            runTarget: body.runTarget,
            safeDb,
            serverStartedTurn: session.serverStartedTurn,
            threadSettings,
            uploadedFiles,
            uploadedMessage,
            userId: user.id,
            workspaceId,
          }),
        );
        if (held !== null) {
          return Result.ok(held);
        }
        // One decision for the turn: the prompt's browser line and the
        // browser tool offer both read it, so they cannot disagree.
        const turnBrowserExtension = resolveTurnBrowserExtension({
          reported: body.browserExtension,
          runsLocally: localRun !== undefined,
        });

        const modelAdmission = yield* Result.await(
          lifecycle.admitExecution({
            organizationId: session.activeOrganizationId,
            checkpoint:
              body.message.role === "assistant" &&
              validationThreadState.persistedMessage !== null
                ? toPersistableChatMessage(
                    chatMessageFromPersisted({
                      content: validationThreadState.persistedMessage.content,
                      id: body.message.id,
                      role: validationThreadState.persistedMessage.role,
                    }),
                  )
                : undefined,
          }),
        );
        yield* Result.await(lifecycle.checkAdmission());

        const acceptedTurnResult = await acceptIncomingTurn({
          source: session.serverStartedTurn ?? { type: "member" },
          place,
          placement,
          accessibleSet,
          accessibleWorkspaceIds,
          body,
          effectiveContextMatterIds,
          lifecycle,
          organizationId: session.activeOrganizationId,
          recordAuditEvent,
          safeDb,
          answeredInterrupts,
          thread,
          threadSettings,
          uploadedMessage,
          userId: user.id,
          validationThreadState,
          workspaceId,
          announceCommentsChange: dependencies.announceCommentsChange,
          flushSearchRepairs: dependencies.flushSearchRepairs,
          command,
          answerAgain,
        });
        if (Result.isError(acceptedTurnResult)) {
          return Result.err(
            answeredSendRefusal(acceptedTurnResult.error, set.headers),
          );
        }
        const {
          dataScopeAfterIncomingMessage,
          deleteMessageIdsBeforeLatest,
          latestMessagePlan,
          owningAssistantMessage,
          parsedMessage,
          replacesHistory,
          rewrittenOnAcceptance,
          sandboxRun,
          toolWorkspaceIds,
          turnExecution,
        } = acceptedTurnResult.value;
        // From here the member's message and its turn are stored, so every
        // answer names the turn, a refusal included: a client then knows
        // from the response alone that the thread holds what it sent. A
        // stream refused before it opens (`ChatTurnFailureResponse`) gets the
        // header from here too.
        set.headers[CHAT_RESPONSE_HEADER.turnId] = turnExecution.id;
        set.headers[CHAT_RESPONSE_HEADER.turnLevel] = body.runTarget.approvals;

        const skillBindingScope = yield* Result.await(
          settleInternalPreflight(
            resolveSkillBindingScope({
              homeWorkspaceId: workspaceId,
              otherWorkspaceIds: [
                ...effectiveContextMatterIds,
                ...dataScopeAfterIncomingMessage,
              ],
              safeDb,
            }),
            lifecycle,
          ),
        );

        const runIdTaken = yield* Result.await(
          isChatTurnRunIdTaken({
            execution: turnExecution,
            runId: body.runId,
            safeDb,
          }),
        );
        if (runIdTaken) {
          await lifecycle.failCurrentTurn("internal", false);
          return Result.err(
            new HandlerError({
              status: 409,
              message: "The run id already names another chat turn",
            }),
          );
        }

        yield* Result.await(
          prepareDispatch({
            phase: "bind",
            execution: turnExecution,
            isClientConnectionAborted,
            lifecycle,
            runId: body.runId,
            safeDb,
          }),
        );
        const phaseAdmission = await lifecycle.reserveExecutionPeriod(
          body.runId,
        );
        if (Result.isError(phaseAdmission)) {
          yield* Result.await(
            lifecycle.refuseCurrentTurn(phaseAdmission.error),
          );
          return Result.err(phaseAdmission.error);
        }

        // Refs live as long as the thread, not the request: an interactive
        // answer is a new request, and every ref its history shows the model
        // must keep its target. Read now that this request owns the turn:
        // a request that settled while this one prepared has stored its
        // names, and none can settle until this one does.
        const threadNames = yield* Result.await(
          readOwnedTurnThreadNames({
            lifecycle,
            safeDb,
            threadId: body.threadId,
          }),
        );
        const refRegistry = dependencies.createRefRegistry(
          threadNames.refBindings,
          threadNames.retiredRefs,
        );

        // Before acceptance, a disconnected viewer may abandon preparation.
        // Once claimed, the lifecycle ignores viewer loss and preserves the
        // accepted message, execution admission, and provider budgets.
        if (isClientConnectionAborted()) {
          yield* Result.await(lifecycle.interruptCurrentTurn());
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Client disconnected before stream started",
            }),
          );
        }

        const engineHistory = settleHistoryForRun({
          messages: latestMessagePlan.messages,
          resumedMessageId: owningAssistantMessage?.id,
        });
        const authorizedHistory = yield* Result.await(
          settleInternalPreflight(
            enforceLoadedSkillHistoryBindings({
              messages: engineHistory,
              organizationId: session.activeOrganizationId,
              safeDb,
              scope: skillBindingScope,
              userId: user.id,
            }),
            lifecycle,
          ),
        );
        const messagesForContextInput = await selectMessagesForContextInput({
          caseLawDb: dependencies.caseLawDb,
          messages: authorizedHistory,
          safeDb,
          skipCheckpoint: replacesHistory,
          threadId: body.threadId,
        });

        // Compaction can issue a metered provider request. The turn was claimed
        // above, so a concurrent send is rejected before either request starts
        // this work. Its terminal state remains explicit on every preflight exit.
        const createMeteredAIAbortSignal = () => {
          const deadline = AbortSignal.timeout(
            CHAT_METERED_PROVIDER_TIMEOUT_MS,
          );
          return lifecycle.admissionSignal === undefined
            ? deadline
            : AbortSignal.any([deadline, lifecycle.admissionSignal]);
        };
        if (isClientConnectionAborted()) {
          yield* Result.await(lifecycle.interruptCurrentTurn());
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Client disconnected before AI work started",
            }),
          );
        }

        // Never fails the turn: a failed compaction carries the newest history
        // that fits instead (`compactChatMessages`).
        const messagesForContext = await historyForResponse({
          body,
          compact: dependencies.compactMessagesForContext,
          place,
          input: {
            abortSignal: createMeteredAIAbortSignal(),
            admission: modelAdmission,
            boundary: thirdPartyBoundary,
            messages: messagesForContextInput,
            organizationId: session.activeOrganizationId,
            safeDb,
            tenantWorkspaceIds: accessibleWorkspaceIds,
            threadId: body.threadId,
            userId: user.id,
            workspaceId,
          },
        });
        if (isClientConnectionAborted()) {
          yield* Result.await(lifecycle.interruptCurrentTurn());
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Client disconnected before AI work started",
            }),
          );
        }

        // A turn the server started (from the member's queue, or after a
        // usage limit reset) says so on every event its tools record.
        const chatAuditSource = chatTurnAuditSource(session.serverStartedTurn);
        // Reads the assistant makes without an approval, such as a skill
        // loaded by `load-skill`.
        const recordReadAuditEvent = createAuditRecorder({
          execution: {
            performer: {
              type: "agent",
              id: "stella-assistant",
              name: "Stella AI",
            },
            trigger: {
              type: "user_dispatch",
              userId: user.id,
              source: chatAuditSource,
              sourceId: body.threadId,
            },
            runId: parsedMessage.message.id,
          },
        });
        // Every input the turn's tool set is built from except the skill
        // catalog and connector tools, which are known only later. Skill
        // availability is decided over the same inputs before the catalog
        // reaches the prompt, so an offered skill always has its tools.
        const storedAnswer =
          answerAgain === null
            ? continuedAnswer({
                incomingMessage: body.message,
                persistedMessage: validationThreadState.persistedMessage,
              })
            : answerAgain.message;
        const visualOrigin = createVisualResourceOrigin({
          persistedParts: arrayOrEmpty(storedAnswer?.parts),
        });
        const visualTools = {
          origin: visualOrigin,
          preview: async (document: string) =>
            previewVisual({
              document,
              functionArn: env.VISUAL_PREVIEW_FUNCTION_NAME,
            }),
          createStore: (toolSafeDb: SafeDb) =>
            createVisualStore({
              organizationId: session.activeOrganizationId,
              recordAuditEvent,
              safeDb: toolSafeDb,
              threadId: body.threadId,
              userId: user.id,
              workspaceId,
            }),
        };
        const calendarTools = yield* Result.await(
          loadCalendarTools({
            safeDb,
            recordAuditEvent,
            organizationId: session.activeOrganizationId,
            userId: user.id,
            createAbortSignal: createMeteredAIAbortSignal,
          }),
        );
        const { libraryReadable } = turnOrganization;
        const chatToolContext = {
          calendarTools,
          libraryReadable,
          contextMode: thread.data.writeAccess.contextMode,
          memoryInAnswers,
          visualTools,
          appTools: { origin: visualOrigin },
          featureAccessSnapshot,
          createAIAbortSignal: createMeteredAIAbortSignal,
          organizationId: session.activeOrganizationId,
          memberRole,
          pinServerValidatedWorkspaceId,
          requestWorkspaceId: workspaceId,
          refRegistry,
          resolveCurrentExecutionContext:
            currentExecutionContextReader(dependencies),
          toolDefectMemo,
          safeDb,
          scopedDb,
          threadId: body.threadId,
          workspaceId,
          thirdPartyBoundary,
          excludedChatHistoryMessageIds: deleteMessageIdsBeforeLatest,
          pastChatScope: resolvePastChatScope({
            threadWorkspaceId: workspaceId,
            contextMatterIds: effectiveContextMatterIds,
          }),
          userId: user.id,
          userEmail: user.email,
          toolWorkspaceIds,
          activeFile: boundActiveFile,
          hasActiveDocxEditClient,
          hasActiveDocxFileClient,
          docxSuggestionSurface,
          browserExtension: turnBrowserExtension,
          editApplyMode,
          docxEditRepresentation,
          webSearchEnabled: thread.data.webSearchEnabled,
          webSearchProviders,
          disabledNativeToolSlugs,
          registryDispatch,
          recordAuditEvent: createAuditRecorder({
            execution: {
              // Every tool that receives this recorder is classified as a
              // mutation and executes only after the current user approves it.
              approval: {
                status: "approved",
                userId: user.id,
              },
              performer: {
                type: "agent",
                id: "stella-assistant",
                name: "Stella AI",
              },
              trigger: {
                type: "user_dispatch",
                userId: user.id,
                source: chatAuditSource,
                sourceId: body.threadId,
              },
              runId: parsedMessage.message.id,
            },
            ...(workspaceId === null ? {} : { workspaceId }),
          }),
          recordReadAuditEvent,
          resolveMemorySourceWorkspaceIds: () =>
            resolveMemorySourceWorkspaceIds({
              accessibleWorkspaceIds: accessibleSet,
              contextMatterIds: effectiveContextMatterIds,
              dataWorkspaceIds: dataScopeAfterIncomingMessage,
              registeredWorkspaceIds: refRegistry.getRegisteredWorkspaceIds(),
              workspaceId,
            }),
          workspaceStatusById,
        } satisfies ChatSkillToolContext;
        let skillToolNames: ReadonlySet<string> | undefined;
        const offeredToolNamesForSkills = () => {
          skillToolNames ??= chatToolNamesForSkills({
            ...chatToolContext,
            toolScope: body.toolScope,
          });
          return skillToolNames;
        };
        const promptTargetResult = await loadTurnPromptTarget({
          cloudTools: () =>
            cloudToolAvailability({
              activeSkillContext: validationActiveSkillContext,
              context: { ...chatToolContext, toolScope: body.toolScope },
              offeredToolNames: offeredToolNamesForSkills,
            }),
          consult: body.consult,
          loadMcpTools:
            dependencies.loadLocalRunMcpTools ?? loadLocalRunMcpTools,
          loadOpenDocument: async () =>
            await openDocumentForLocalRun({
              activeFile: boundActiveFile,
              matterStatus: (matterId) => workspaceStatusById.get(matterId),
              runWorkspaceIds: toolWorkspaceIds,
              safeDb,
              sendMode: body.sendMode,
              workspaceId,
            }),
          organizationId: session.activeOrganizationId,
          runId: body.runId,
          runTarget: body.runTarget,
          userId: user.id,
          workspaceIds: toolWorkspaceIds,
        });
        if (Result.isError(promptTargetResult)) {
          await lifecycle.failCurrentTurn("internal", true);
          return Result.err(promptTargetResult.error);
        }
        const { openDocument, promptTarget } = promptTargetResult.value;
        const promptToolNames = (): ReadonlySet<string> => {
          switch (promptTarget.type) {
            case "cloud":
              return offeredToolNamesForSkills();
            case "local_run":
              return promptTarget.stellaTools;
            case "consult_answer":
              return new Set();
            default:
              promptTarget satisfies never;
              return panic("Unhandled chat prompt target");
          }
        };
        const versionUse = recordShownVersionUse(
          shownVersionOf(boundActiveFile),
        );
        const chatContextResult = await prepareChatContext({
          onShownVersionRead: versionUse.onShownVersionRead,
          caseLawDb: dependencies.caseLawDb,
          legislationDb: dependencies.legislationDb,
          copiesFilesToComputer: turnCopiesFiles(localRun, body.sendMode),
          readsLocalConsultAttachments:
            hasLocalConsultTargets(body.consult) &&
            body.sendMode !== CHAT_SEND_MODE.anonymized,
          promptTarget,
          recordAuditEvent,
          featureAccessSnapshot,
          activeDecision: body.activeDecision,
          activeDraft: body.activeDraft,
          activeExternal: body.activeExternal,
          activeFile:
            promptTarget.type === "cloud"
              ? boundActiveFile
              : withoutEditBinding(activeFile, boundActiveFile),
          activeLibraryEdition: readableOpenLibraryEdition({
            activeLibraryEdition: body.activeLibraryEdition,
            memberRole,
          }),
          activeSkillContext: validationActiveSkillContext,
          activeStatute: body.activeStatute,
          activeTemplate: body.activeTemplate,
          contextMatterIds: effectiveContextMatterIds,
          contextMode: thread.data.writeAccess.contextMode,
          skillBindingScope,
          hasReachableMatter: toolWorkspaceIds.length > 0,
          messageWindow: messagesForContext.messages,
          organizationId: session.activeOrganizationId,
          offeredToolNamesForSkills: promptToolNames,
          safeDb,
          sendMode: body.sendMode,
          sentMessageId:
            parsedMessage.message.role === "user" &&
            body.turnIntent !== CHAT_TURN_INTENT.regenerate
              ? parsedMessage.message.id
              : undefined,
          threadId: thread.data.id,
          browserExtension: turnBrowserExtension,
          userContext: body.userContext,
          userId: user.id,
          workspaceId,
          refRegistry,
        });
        if (Result.isError(chatContextResult)) {
          await lifecycle.failCurrentTurn(
            "internal",
            !(chatContextResult.error instanceof HandlerError) ||
              chatContextResult.error.status >= 500,
          );
          return Result.err(chatContextResult.error);
        }
        const chatContext = chatContextResult.value;

        if (isClientConnectionAborted()) {
          yield* Result.await(lifecycle.interruptCurrentTurn());
          return Result.err(
            new HandlerError({
              status: 400,
              message: "Client disconnected before AI work started",
            }),
          );
        }

        // Normal streaming needs external MCP tools. Agent runs reach tools only
        // through their workspace-scoped Stella MCP binding, so loading per-user
        // external connectors here would create unused clients.
        // Stored approval grants load with them: the API, not the browser,
        // decides which approval-gated calls run without a prompt, and agent
        // runs keep every approval gate.
        const toolSourcesResult = shouldLoadExternalMcpToolsForStreaming(
          turnRunModeOf(body),
        )
          ? await loadStreamingToolSources({
              chatThreadId: body.threadId,
              contextMode: thread.data.writeAccess.contextMode,
              externalMcpToolsLoader,
              organizationId: session.activeOrganizationId,
              safeDb,
              userId: user.id,
            })
          : Result.ok(NO_STREAMING_TOOL_SOURCES);
        if (Result.isError(toolSourcesResult)) {
          await lifecycle.failCurrentTurn("connector-discovery", true);
          return Result.err(toolSourcesResult.error);
        }
        const { chatToolGrants, externalConnectors, externalMcpTools } =
          toolSourcesResult.value;

        // Streaming tools mirror the surface the user is on: only the
        // DOCX file-overlay client knows how to satisfy
        // suggest_changes (it queues into the review store and
        // sends the output back via TanStack ChatClient.addToolResult).
        // PDF/file overlays
        // still send active-file context, but they must not expose the
        // DOCX edit tool or the model can chase an impossible path. The
        // folio-agents `read_document`/`find_text` tools are narrower
        // still — `hasActiveDocxFileClient` only, since Template Studio
        // mounts no watcher to resolve them.
        // Source chips on the latest user message (corpora, registries,
        // connectors) limit this turn to the sources they name. Read from
        // history (which holds the incoming message once accepted) so an
        // approval continuation stays scoped.
        const sourceScopes = sourceScopesOfLatestUserMessage(
          latestMessagePlan.messages,
        );
        // Addresses `fetch_url` may read without a search: only those the
        // sender wrote, never another member's in a shared thread.
        const latestUserMessageUrls = yield* Result.await(
          settleInternalPreflight(
            urlsOfSendersLatestMessage({
              messages: latestMessagePlan.messages,
              persistencePlan: latestMessagePlan.persistencePlan,
              senderUserId: user.id,
              readWriter: chatMessageTextWriterReader({
                safeDb,
                threadId: thread.data.id,
              }),
            }),
            lifecycle,
          ),
        );
        const owningAssistantMessageId = owningAssistantMessage?.id;
        const usedSkillIds = resumedSkillIds(
          authorizedHistory,
          owningAssistantMessageId,
        );
        // Only a turn on stella's models is offered these. A harness reaches
        // its tools through its own MCP session, and a consult's participants
        // on a computer are offered none.
        const chatTools: ChatToolMap =
          place.type === "cloud"
            ? applyChatToolGrants({
                answeredApprovalToolNames: answeredApprovalToolNamesOf({
                  incomingMessage: body.message,
                  persistedMessage: validationThreadState.persistedMessage,
                }),
                externalConnectors,
                grants: chatToolGrants,
                tools: getChatTools({
                  ...chatToolContext,
                  ...place.models,
                  usageLane: place.usageLane,
                  downloadSource: callerDownloadSource(session),
                  interfaceLanguage: interfaceLanguageOf(body.userContext),
                  // The same selection `streamChat` runs the turn on: a `deep`
                  // subagent runs on the parent's own model.
                  subagentTurnModel: resolveChatTurnModel({
                    messages: chatContext.hydratedMessages,
                    owningAssistantMessageId,
                    requestedModelId: place.modelId,
                    requestedReasoningEffort: place.reasoningEffort,
                    canServe: (modelId) =>
                      Result.isOk(
                        validateTanStackDevModelOverride(
                          modelId,
                          place.models.orgAIConfig,
                        ),
                      ),
                  }),
                  sourceScopes,
                  mentionedEntities: chatContext.mentionedEntities,
                  latestUserMessageUrls,
                  storedAnswer,
                  externalConnectors,
                  modelAdmission,
                  externalTools: externalMcpTools?.tools,
                  organizationAIInstructions:
                    chatContext.organizationAIInstructions,
                  skillMetadata: chatContext.skillMetadata,
                  skillBindingScope: chatContext.skillBindingScope,
                  activeSkillContext: chatContext.activeSkillContext,
                  onShownVersionRead: versionUse.onShownVersionRead,
                  onSkillLoaded: (skillId) => {
                    usedSkillIds.add(skillId);
                  },
                  skillUseOperationKey: chatSkillUseOperationKey(
                    chatContext.hydratedMessages,
                  ),
                }),
              })
            : {};
        // A named scope narrows the streaming turn to its server-defined
        // allowlist (validation above stays broad so persisted tool parts
        // keep validating). The scope name is schema-validated; unknown
        // names never reach this point.
        const toolReadScope = createToolReadScopeRecorder({
          accessibleWorkspaceIds: accessibleSet,
          persist: async (newWorkspaceIds) =>
            await expandThreadDataScope({
              newWorkspaceIds,
              recordAuditEvent,
              safeDb,
              threadId: body.threadId,
              threadWorkspaceId: workspaceId,
            }),
          refRegistry,
        });
        const streamingTools = recordToolReadScope({
          recorder: toolReadScope,
          tools:
            body.toolScope === undefined
              ? chatTools
              : restrictChatToolsToScope(chatTools, body.toolScope),
        });
        const offer = await ChatTurnOffer.of({
          connectorTools: externalMcpTools?.source,
          consult: body.consult,
          place: place.type,
          sandboxRun,
          tools: streamingTools,
        });

        const promptSources = await loadTurnPromptSources({
          requestedSkills: {
            type: "required",
            load: async () =>
              loadRequestedSkillsPrompt({
                activeSkillContext: chatContext.activeSkillContext,
                promptTarget,
                bindingScope: chatContext.skillBindingScope,
                catalog: chatContext.skillMetadata,
                messages: chatContext.hydratedMessages,
                organizationId: session.activeOrganizationId,
                recordAuditEvent: recordReadAuditEvent,
                safeDb,
                userId: user.id,
              }),
          },
          connectorCatalog: {
            type: "optional",
            load: async () =>
              await loadPromptConnectorCatalog(promptTarget, {
                hasConnectTool:
                  streamingTools[CONNECT_CONNECTOR_TOOL_NAME] !== undefined,
                load: async () =>
                  await loadConnectableMcpConnectorsForUser({
                    organizationId: session.activeOrganizationId,
                    safeDb,
                    userId: user.id,
                  }),
              }),
          },
        });
        if (Result.isError(promptSources)) {
          await lifecycle.failCurrentTurn("internal", true);
          return Result.err(promptSources.error);
        }
        const storedHistory = await loadStoredHistory({
          historyIds: latestMessagePlan.messages.flatMap(({ id }) =>
            id === owningAssistantMessage?.id
              ? []
              : [brandPersistedChatMessageId(id)],
          ),
          rewrittenOnAcceptance,
          safeDb,
          threadId: body.threadId,
        });
        if (Result.isError(storedHistory)) {
          await lifecycle.failCurrentTurn("internal", true);
          return Result.err(storedHistory.error);
        }
        const { systemSafe, systemUntrusted } = assembleTurnSystemPrompt({
          chatContext,
          connectorSections: connectorPromptSections(promptTarget, {
            connectable: promptSources.value.connectableConnectors,
            connected: scopedExternalConnectors(
              sourceScopes,
              externalConnectors,
            ),
          }),
          promptTarget,
          requestedSkillsPrompt: promptSources.value.requestedSkills.section,
          sendMode: body.sendMode,
          withheldMatterIds: matterIdsWithheldFrom(
            place.type === "computer"
              ? {
                  type: "local_run",
                  scopedMatterIds: chatContext.scopedMatterIds,
                }
              : { type: "cloud" },
            accessibleWorkspaceIds,
          ),
        });

        yield* Result.await(
          recordPromptReads({
            lifecycle,
            matterIds: chatContext.memoryMatterIds,
            recorder: toolReadScope,
            safeDb,
          }),
        );

        yield* Result.await(lifecycle.checkAdmission());
        yield* Result.await(
          prepareDispatch({
            phase: "dispatch",
            execution: turnExecution,
            isClientConnectionAborted,
            lifecycle,
            runId: body.runId,
            safeDb,
          }),
        );

        yield* Result.await(lifecycle.checkAdmission());

        // The skills are handed to the run from here; a turn stopped before
        // this point used none.
        for (const { item } of promptSources.value.requestedSkills.uses) {
          if (item.kind === "skill") {
            usedSkillIds.add(item.id);
          }
        }
        await recordLibraryUsesAfterCommit({
          safeDb,
          organizationId: session.activeOrganizationId,
          userId: user.id,
          uses: promptSources.value.requestedSkills.uses,
        });

        const { sideModels } = place;
        // A completed, non-anonymized turn marks compaction due, unless it ran
        // on a computer, and titles a new thread; neither affects whether the
        // turn itself settled.
        const runCompletedTurnFollowUps = async (
          run: ChatTurnRun,
          {
            messagesAfterAssistantPersist,
            resolvedResponseMessage,
          }: CompletedTurnFollowUps,
        ) => {
          if (
            messagesAfterAssistantPersist !== null &&
            sideModels.type === "available" &&
            body.sendMode !== CHAT_SEND_MODE.anonymized
          ) {
            await markChatCompactionDue({
              messages: messagesAfterAssistantPersist,
              modelTier: modelAdmission.modelTier,
              organizationId: session.activeOrganizationId,
              safeDb,
              sideModels,
              threadId: body.threadId,
            });
          }

          if (
            // A thread stored before its first message (a setting chosen
            // first) is titled like one this send created, unless its title
            // was already set some other way.
            thread.data.firstSend &&
            thread.data.title === initialThreadTitle &&
            body.sendMode !== CHAT_SEND_MODE.anonymized
          ) {
            const title = async () =>
              await generateThreadTitle({
                completionDeps: dependencies.titleCompletionDeps,
                flushSearchRepairs: dependencies.flushSearchRepairs,
                initialTitle: initialThreadTitle,
                messages: [parsedMessage.message, resolvedResponseMessage],
                organizationId: session.activeOrganizationId,
                recordAuditEvent,
                safeDb,
                sideModels,
                organizationStateDb: scopedDb,
                threadId: body.threadId,
                threadWorkspaceId: workspaceId,
                userId: user.id,
              });
            // loss-ok: the chat keeps its opening words as its title, and the
            // member can rename it
            detached(
              async () => run.followUpAfterSettlement(title),
              "send-message.generate-thread-title",
            );
          }
        };

        const answerChecks = {
          versionMetadata: versionUse.versionMetadata,
          // Tool loads can add to this set until the source drains.
          usedSkillIds,
          readSkillLawNotices: async () => {
            if (usedSkillIds.size === 0) {
              return [];
            }
            const read =
              dependencies.loadSkillLawNotices ?? loadSkillLawNotices;
            return await read({
              scopedDb,
              organizationId: session.activeOrganizationId,
              memberRole,
              skillIds: [...usedSkillIds],
            });
          },
          answerQuoteChecker: createTurnAnswerQuoteChecker({
            caseLawDb: dependencies.caseLawDb,
          }),
        };

        const response = yield* Result.await(
          Result.tryPromise({
            try: async () => {
              // Refs bound so far name what the prompt and the history name.
              // A matter read from here on widens
              // `data_workspace_ids` as each tool returns and again at finish.
              toolReadScope.startTurn();

              // The run owns the turn and the loaded connectors from here.
              // Agent runs load none for streaming, so the send's cleanup
              // closes any validation-only load.
              const run = lifecycle.startRun(
                externalMcpTools,
                body.runTarget.kind,
              );
              try {
                const settlementContext = {
                  turn: {
                    execution: turnExecution,
                    threadId: body.threadId,
                    userId: user.id,
                    workspaceId,
                    owningAssistantMessage,
                    sendMode: body.sendMode,
                  },
                  history: {
                    messages: latestMessagePlan.messages,
                    existingIds: latestMessagePlan.existingIds,
                  },
                  threadNames,
                  refs: {
                    registry: refRegistry,
                    readWorkspaceIds: refRegistry.getReadWorkspaceIds,
                    accessibleWorkspaceIds: accessibleSet,
                    opaqueReadWorkspaceIds:
                      turnRunModeOf(body) === CHAT_RUN_MODE.agent
                        ? toolWorkspaceIds
                        : [],
                  },
                  // A turn on a computer carries only what its harness ran.
                  toolCalls:
                    localRun === undefined
                      ? { ownership: "cloud", offer }
                      : { ownership: "harness" },
                  member: { recordAuditEvent, safeDb },
                  flushSearchRepairs: dependencies.flushSearchRepairs,
                } satisfies StreamedTurnSettlementContext;

                const outcome = await dependencies.streamResponse({
                  modelAdmission,
                  visualOrigin,
                  runId: body.runId,
                  ...(parentRunId === undefined ? {} : { parentRunId }),
                  ...(resume === undefined ? {} : { resume }),
                  messages: chatContext.hydratedMessages,
                  contextNotice: messagesForContext.notice,
                  latestMessageId: parsedMessage.message.id,
                  storedHistory: storedHistory.value,
                  threadToolCallIds: threadNames.toolCallIds,
                  shownCallInputs: body.shownCallInputs,
                  ...(owningAssistantMessage === undefined
                    ? {}
                    : { owningAssistantMessageId: owningAssistantMessage.id }),
                  onFinish: async (event) =>
                    await settleStreamedAssistantTurn({
                      persist: async () =>
                        await persistStreamedTurn({
                          context: settlementContext,
                          event,
                        }),
                      run,
                      runFollowUps: async (followUps) =>
                        await runCompletedTurnFollowUps(run, followUps),
                      threadId: body.threadId,
                    }),
                  onRelease: async (event) =>
                    await persistReleasedTurn({
                      context: settlementContext,
                      event,
                    }),
                  organizationId: session.activeOrganizationId,
                  promptCacheKey: chatContext.promptCacheKey,
                  place: chatStreamPlaceOf({
                    body,
                    localRun: localRunForTurn({
                      attachments: chatContext.localRunAttachments,
                      localRun,
                      openDocument,
                      origin: visualOrigin,
                    }),
                    participants: () =>
                      chatConsultParticipants({
                        accessibleWorkspaceIds,
                        attachments: chatContext.messageAttachments,
                        featureAccessSnapshot,
                        organizationId: session.activeOrganizationId,
                        recordAuditEvent,
                        runTargets:
                          validationThreadState.writeAccess.runTargets,
                        safeDb,
                        threadId: body.threadId,
                        userId: user.id,
                        workspaceId,
                      }),
                    place,
                    sandboxRun,
                  }),
                  passageStamper: combinePassageStampers([
                    createTurnDecisionPassageStamper({
                      caseLawDb: dependencies.caseLawDb,
                      known: chatContext.decisionPassageNumbers,
                    }),
                    createDocumentPassageStamper({
                      refRegistry,
                      load: loadDocumentPassageSources({
                        accessibleWorkspaceIds: accessibleSet,
                        organizationId: session.activeOrganizationId,
                        scopedDb,
                        shownVersion: shownVersionOf(boundActiveFile),
                      }),
                      shownVersion: shownVersionOf(boundActiveFile),
                    }),
                  ]),
                  ...answerChecks,
                  resolveAssistantTextRefs:
                    refRegistry.resolveAssistantTextRefs,
                  resolveAssistantToolInputRefs: ({ input, toolName }) =>
                    resolveRegistryToolInputRefs({
                      input,
                      refRegistry,
                      toolName,
                    }),
                  resolveAssistantToolOutputRefs: ({ output, toolName }) =>
                    resolveRegistryToolOutputRefs({
                      output,
                      refRegistry,
                      toolName,
                    }),
                  resolveAssistantValueRefs:
                    refRegistry.resolveAssistantValueRefs,
                  run,
                  safeDb,
                  tenantWorkspaceIds: accessibleWorkspaceIds,
                  scopedMatterIds: chatContext.scopedMatterIds,
                  thirdPartyBoundary,
                  threadId: body.threadId,
                  offer,
                  systemSafe,
                  systemUntrusted,
                  userId: user.id,
                  viewer: memberSessionStreamBinding({ session, user }),
                  workspaceId,
                });

                // streamChat can reject before it creates an SSE stream (for
                // example an anonymization-boundary or attachment-modality
                // refusal). No terminal middleware hook runs in that branch,
                // so settle the claimed turn here instead of leaving it
                // indefinitely running.
                switch (outcome.type) {
                  case "refused":
                    await run.fail(
                      outcome.response.failureCode,
                      outcome.response.retryable,
                    );
                    return outcome.response;
                  case "streaming":
                    return outcome.response;
                  default: {
                    outcome satisfies never;
                    return panic(
                      `Unhandled chat stream outcome: ${String(outcome)}`,
                    );
                  }
                }
              } catch (error) {
                await run.fail("internal", true);
                throw error;
              }
            },
            catch: (cause) =>
              cause instanceof HandlerError
                ? cause
                : new HandlerError({
                    status: 500,
                    message: "Failed to start chat response",
                    cause,
                  }),
          }),
        );

        return Result.ok(response);
      } finally {
        await lifecycle.cleanup();
      }
    },
    {
      // A refusal can come from any check, before or after the receipt is
      // read, and says nothing itself of the attempts before this one.
      answerRefusal: async ({
        body: { forwardedProps },
        headers,
        safeDb,
        set,
      }) => {
        const command = memberCommandOf({
          headers,
          message: forwardedProps.message,
          rewritesHistory: forwardedProps.turnIntent !== undefined,
        });
        return Result.isError(command) || command.value === undefined
          ? undefined
          : await answerRefusedChatCommand({
              command: command.value,
              headers: set.headers,
              safeDb,
              threadId: forwardedProps.threadId,
            });
      },
    },
  );

const sendMessage = createSendMessage();

export default sendMessage;

const messageNeedsExternalMcpValidation = (
  message: ChatSendRequest["message"],
): boolean => {
  if (message.role !== "assistant") {
    return false;
  }

  const parts: unknown[] = Array.isArray(message.parts) ? message.parts : [];
  return parts.some(isExternalMcpToolPart);
};

/**
 * Loads external MCP tools (via the memoized `loader`) only when the
 * incoming message needs them for validation; returns `undefined` without
 * ever calling the loader otherwise. Kept as a standalone helper so its
 * branch doesn't add to the handler generator's own cognitive complexity.
 */
const resolveExternalToolsForValidation = async (
  message: ChatSendRequest["message"],
  loader: LazyExternalMcpToolsLoader,
): Promise<LoadedExternalMcpTools["tools"] | undefined> => {
  if (!messageNeedsExternalMcpValidation(message)) {
    return undefined;
  }
  const loaded = await loader.getExternalMcpTools();
  return loaded.tools;
};

type StreamingToolSources = {
  chatToolGrants: readonly StoredChatToolGrant[];
  externalConnectors: readonly LoadedExternalMcpConnector[];
  externalMcpTools: LoadedExternalMcpTools | undefined;
};

const NO_STREAMING_TOOL_SOURCES: StreamingToolSources = {
  chatToolGrants: [],
  externalConnectors: [],
  externalMcpTools: undefined,
};

/** The user's connector tools and the stored grants that apply to them. */
const loadStreamingToolSources = async ({
  chatThreadId,
  contextMode,
  externalMcpToolsLoader,
  organizationId,
  safeDb,
  userId,
}: {
  chatThreadId: SafeId<"chatThread">;
  /** A shared thread loads no connector: they act with the sender's own connections. */
  contextMode: ChatThreadContextMode;
  externalMcpToolsLoader: LazyExternalMcpToolsLoader;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  userId: SafeId<"user">;
}): Promise<Result<StreamingToolSources, HandlerError | SafeDbError>> => {
  const externalMcpTools = await Result.tryPromise({
    try: async () =>
      personalContextAllowed(contextMode, "externalConnectors")
        ? await externalMcpToolsLoader.getExternalMcpTools()
        : undefined,
    catch: (cause) =>
      new HandlerError({
        status: 500,
        message: "Failed to discover chat connectors",
        cause,
      }),
  });
  if (Result.isError(externalMcpTools)) {
    return Result.err(externalMcpTools.error);
  }
  const chatToolGrants = await loadChatToolGrants({
    chatThreadId,
    organizationId,
    safeDb,
    userId,
  });
  if (Result.isError(chatToolGrants)) {
    // The database error carries its own failure grade.
    return Result.err(chatToolGrants.error);
  }
  return Result.ok({
    chatToolGrants: chatToolGrants.value,
    externalConnectors:
      externalMcpTools.value === undefined
        ? []
        : externalMcpTools.value.connectors,
    externalMcpTools: externalMcpTools.value,
  });
};

export const shouldLoadExternalMcpToolsForStreaming = (
  runMode: ChatSendRequest["runMode"],
): boolean => runMode !== CHAT_RUN_MODE.agent;

/**
 * How the turn executes. A turn bound for the member's computer is harness
 * work like an agent-sandbox turn: it reaches the workspace only through its
 * MCP token, never falls back to a cloud model and is refused in anonymized
 * mode, so it takes the agent mode for every decision but where it runs.
 */
const turnRunModeOf = (
  body: Pick<ChatSendRequest, "runMode" | "runTarget">,
): ChatSendRequest["runMode"] =>
  body.runTarget?.kind === "local" ? CHAT_RUN_MODE.agent : body.runMode;

type PrepareChatContextProps = {
  /** What the turn may draw on that is one person's own. */
  contextMode: ChatThreadContextMode;
  caseLawDb?: SendMessageDependencies["caseLawDb"];
  legislationDb?: SendMessageDependencies["legislationDb"];
  copiesFilesToComputer: boolean;
  readsLocalConsultAttachments?: boolean;
  promptTarget: ChatPromptTarget;
  recordAuditEvent: AuditRecorder;
  featureAccessSnapshot: FeatureAccessSnapshot;
  activeDecision: IncomingActiveDecision | undefined;
  activeDraft: IncomingActiveDraft | undefined;
  activeExternal: IncomingActiveExternal | undefined;
  activeFile: BoundActiveFile | undefined;
  /** Told once the version of `activeFile` on screen is given to the model. */
  onShownVersionRead: () => void;
  activeLibraryEdition?: IncomingActiveLibraryEdition | undefined;
  activeSkillContext: ActiveChatSkillContext | null;
  activeStatute: IncomingActiveStatute | undefined;
  activeTemplate: IncomingActiveTemplate | undefined;
  contextMatterIds: SafeId<"workspace">[];
  skillBindingScope: SkillBindingScope;
  hasReachableMatter: boolean;
  messageWindow: ChatMessage[];
  /** The turn's tool names, for deciding which skills it can offer. */
  offeredToolNamesForSkills: () => ReadonlySet<string>;
  organizationId: SafeId<"organization">;
  refRegistry: ReturnType<typeof createChatRefRegistry>;
  safeDb: SafeDb;
  sendMode: ChatSendMode;
  sentMessageId: string | undefined;
  threadId: SafeId<"chatThread">;
  browserExtension: TurnBrowserExtension;
  userContext: IncomingUserContext | undefined;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

type PrepareChatContextResult = Result<
  {
    organizationAIInstructions: string;
    hydratedMessages: ChatMessage[];
    /** The files a turn on the member's computer copies into its folder. */
    localRunAttachments: readonly LocalRunAttachment[];
    /** The files the member attached, which a consult's models read too. */
    messageAttachments: readonly MessageFileAttachment[];
    promptCacheKey: string;
    /**
     * Server-built scaffold. Safe to send to the LLM verbatim.
     */
    systemSafe: ChatSafePromptLayers;
    /**
     * Dynamic user-supplied context (active file body, decision
     * text, external source, matter labels). Pass through the
     * boundary in anonymized mode before concatenating with
     * `systemSafe`.
     */
    systemUntrusted: ChatUntrustedPromptParts;
    skillMetadata: ModelOfferedSkills<SkillMetadata>;
    /**
     * Where this turn may use a bound skill: the thread's matter, and only
     * while every pinned and embedded matter is that matter (or shares its
     * client). The prompt, the skill tools and requested skills all use it.
     */
    skillBindingScope: SkillBindingScope;
    activeSkillContext: ActiveChatSkillContext | null;
    /** Court numbers the turn stamps onto the answer's passage citations. */
    decisionPassageNumbers: DecisionPassageNumbers;
    /** The matters the prompt is about (`ChatSystemPromptParts`). */
    scopedMatterIds: readonly SafeId<"workspace">[];
    /** The matters whose memories the prompt holds (`ChatSystemPromptParts`). */
    memoryMatterIds: readonly SafeId<"workspace">[];
    /** What the latest user message links, as the caller can read it. */
    mentionedEntities: readonly MentionedEntity[];
  },
  HandlerError<403 | 404 | 422 | 500 | 503> | SafeDbError
>;

/**
 * Records the files this turn copies to the member's computer, each as their
 * download. The run's links are signed later, when its command is sent.
 */
const recordLocalRunAttachments = async ({
  attachments,
  recordAuditEvent,
  safeDb,
  workspaceId,
}: {
  attachments: readonly LocalRunAttachment[];
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace"> | null;
}): Promise<Result<void, SafeDbError>> =>
  attachments.length === 0
    ? Result.ok(undefined)
    : await safeDb(
        async (tx) =>
          await recordAuditEvent(
            tx,
            attachments.map(({ fileId, fileName }) => ({
              action: CONTENT_DELIVERY_AUDIT_ACTION.attachment,
              resourceType: AUDIT_RESOURCE_TYPE.USER_FILE,
              resourceId: fileId,
              workspaceId,
              metadata: { fileName, destination: "local_run" },
            })),
          ),
      );

const prepareChatContext = async ({
  onShownVersionRead,
  caseLawDb,
  legislationDb,
  copiesFilesToComputer,
  readsLocalConsultAttachments = false,
  promptTarget,
  recordAuditEvent,
  featureAccessSnapshot,
  activeDecision,
  activeDraft,
  activeExternal,
  activeFile,
  activeLibraryEdition,
  activeSkillContext,
  activeStatute,
  activeTemplate,
  contextMatterIds,
  contextMode,
  skillBindingScope,
  hasReachableMatter,
  messageWindow,
  offeredToolNamesForSkills,
  organizationId,
  refRegistry,
  safeDb,
  sendMode,
  sentMessageId,
  threadId,
  browserExtension,
  userContext,
  userId,
  workspaceId,
}: PrepareChatContextProps): Promise<PrepareChatContextResult> =>
  await Result.gen(async function* () {
    const orgSettingsRow = yield* Result.await(
      safeDb((tx) =>
        tx.query.organizationSettings.findFirst({
          where: { organizationId: { eq: organizationId } },
          columns: { aiInstructions: true, practiceJurisdictions: true },
        }),
      ),
    );
    const organizationAIInstructions = orgSettingsRow?.aiInstructions ?? "";
    const practiceJurisdictions = normalizeOptionalArray(
      orgSettingsRow?.practiceJurisdictions,
    );
    // Read from the row above: an archive among the files costs no read.
    const zipNameCodePage = zipNameCodePageFor(
      practiceJurisdictions.map((jurisdiction) => jurisdiction.countryCode),
    );

    const openFile =
      copiesFilesToComputer && activeFile !== undefined && workspaceId !== null
        ? yield* Result.await(
            openFileForLocalRun({
              activeFile,
              organizationId,
              recordAuditEvent,
              safeDb,
              workspaceId,
            }),
          )
        : null;
    const openFileAttachments =
      openFile?.copy.type === "in_folder" ? [openFile.copy.attachment] : [];
    // One list: what the run is handed is what its messages are told of.
    const messageAttachments =
      copiesFilesToComputer || readsLocalConsultAttachments
        ? yield* Result.await(
            localRunAttachmentsOf({
              binaryOnly:
                !copiesFilesToComputer && readsLocalConsultAttachments,
              maxFiles: MAX_RUN_ATTACHMENTS - openFileAttachments.length,
              messages: messageWindow,
              safeDb,
            }),
          )
        : [];

    const promptAndMessagesResult = await Result.allAsync([
      buildChatSystemPromptParts({
        ...(caseLawDb === undefined ? {} : { caseLawDb }),
        ...(legislationDb === undefined ? {} : { legislationDb }),
        featureAccessContext: { featureAccessSnapshot, organizationId, userId },
        activeDecision,
        activeDraft,
        activeExternal,
        activeFile,
        activeLibraryEdition,
        activeSkillContext,
        activeStatute,
        activeTemplate,
        contextMatterIds,
        contextMode,
        hasReachableMatter,
        offeredToolNamesForSkills,
        organizationId,
        practiceJurisdictions,
        organizationAIInstructions,
        refRegistry,
        safeDb,
        messages: messageWindow,
        requestedSkillNames: requestedSkillNames(messageWindow),
        skillBindingScope,
        threadId,
        promptTarget:
          promptTarget.type === "local_run"
            ? { ...promptTarget, openFile }
            : promptTarget,
        browserExtension,
        userContext,
        userId,
        workspaceId,
      }),
      hydrateMessages({
        filesPlace: copiesFilesToComputer
          ? { type: "in_run_folder", copied: messageAttachments }
          : { type: "in_messages" },
        messages: messageWindow,
        safeDb,
        sendMode,
        sentMessageId,
        userId,
        zipNameCodePage,
      }),
    ]);
    const [systemPrompt, hydratedMessages] =
      yield* promptAndMessagesResult.mapError((error) =>
        ChatError.is(error)
          ? new HandlerError({
              status: 500,
              message: error.message,
              cause: error,
            })
          : error,
      );
    yield* Result.await(
      recordLocalRunAttachments({
        attachments: messageAttachments,
        recordAuditEvent,
        safeDb,
        workspaceId,
      }),
    );

    const messagesWithActiveFileFallback = yield* Result.await(
      attachActiveFileFallbackWhenExtractionIsEmpty({
        activeFile,
        openFile,
        hydratedMessages,
        organizationId,
        recordAuditEvent,
        safeDb,
        sendMode,
        workspaceId,
        zipNameCodePage,
      }),
    );
    if (
      openFile?.copy.type === "in_folder" ||
      activeFile?.docxEditSnapshot !== undefined ||
      messagesWithActiveFileFallback !== hydratedMessages
    ) {
      onShownVersionRead();
    }
    const messagesWithHydratedRefs = hydrateAssistantMessageRefs({
      messages: messagesWithActiveFileFallback,
      refRegistry,
      workspaceId,
    });
    const mentionedEntities = yield* Result.await(
      resolveMentionedEntities({
        messages: messageWindow,
        safeDb,
        workspaceId,
      }),
    );
    const messagesWithMentionContext = attachMentionedEntityContext({
      mentionedEntities,
      messages: messagesWithHydratedRefs,
      refRegistry,
    });

    return Result.ok({
      organizationAIInstructions,
      promptCacheKey: buildChatPromptCacheKey(systemPrompt.cacheStablePrefix),
      systemSafe: systemPrompt.safeLayers,
      systemUntrusted: systemPrompt.untrustedParts,
      skillMetadata: systemPrompt.skillMetadata,
      skillBindingScope,
      activeSkillContext: systemPrompt.activeSkillContext,
      decisionPassageNumbers: systemPrompt.decisionPassageNumbers,
      scopedMatterIds: systemPrompt.scopedMatterIds,
      memoryMatterIds: systemPrompt.memoryMatterIds,
      hydratedMessages: messagesWithMentionContext,
      localRunAttachments: [...openFileAttachments, ...messageAttachments],
      messageAttachments,
      mentionedEntities,
    });
  });

type AttachActiveFileFallbackWhenExtractionIsEmptyProps = {
  activeFile: IncomingActiveFile | undefined;
  /** What a run on the member's computer was handed of the file. */
  openFile: LocalRunOpenFile | null;
  hydratedMessages: ChatMessage[];
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  sendMode: ChatSendMode;
  workspaceId: SafeId<"workspace"> | null;
  zipNameCodePage: ZipNameCodePage;
};

const attachActiveFileFallbackWhenExtractionIsEmpty = async ({
  activeFile,
  openFile,
  hydratedMessages,
  organizationId,
  recordAuditEvent,
  safeDb,
  sendMode,
  workspaceId,
  zipNameCodePage,
}: AttachActiveFileFallbackWhenExtractionIsEmptyProps): Promise<
  Result<ChatMessage[], HandlerError<404 | 422 | 500> | SafeDbError>
> =>
  await Result.gen(async function* () {
    // The run is told its file was too large to copy; the send goes on.
    if (activeFile === undefined || openFile?.copy.type === "too_large") {
      return Result.ok(hydratedMessages);
    }
    if (
      sendMode !== CHAT_SEND_MODE.rawOverride ||
      workspaceId === null ||
      activeFile.fileFieldId === undefined ||
      activeFile.supportsDocxEdits === true
    ) {
      return Result.ok(hydratedMessages);
    }

    const latestUserIndex = hydratedMessages.findLastIndex(
      (message) => message.role === "user",
    );
    if (latestUserIndex === -1) {
      return Result.ok(hydratedMessages);
    }

    const fieldId = activeFile.fileFieldId;
    const activeFileBinding = yield* Result.await(
      resolveActiveFileModelBinding({
        activeFile,
        fileFieldId: fieldId,
        safeDb,
        workspaceId,
      }),
    );
    if (
      activeFileBinding === null ||
      activeFileBinding.type === "durable-current"
    ) {
      return Result.ok(hydratedMessages);
    }

    // As for an attached file: the run reads a PDF from its copy, and text it
    // could not extract without tools stays in the message.
    if (
      openFile?.copy.type === "in_folder" &&
      activeFileBinding.source.type === "pdf"
    ) {
      return Result.ok(hydratedMessages);
    }

    const activeFileFallback = yield* Result.await(
      readActiveFileFallbackForModel({
        organizationId,
        source: activeFileBinding.source,
        sourceVersion: activeFileBinding.version,
        workspaceId,
        zipNameCodePage,
      }),
    );
    // A withdrawal during storage access or parsing must fence the model delivery too.
    const delivered = yield* Result.await(
      safeDb(async (tx) => {
        const live = await lockLiveVersionField(tx, fieldId, workspaceId);
        if (
          live?.content.type !== "file" ||
          live.entityId !== activeFile.entityId ||
          getActiveFileSourceForModel(live.content)?.fileId !==
            activeFileBinding.source.fileId ||
          (activeFileBinding.version === "current" &&
            live.currentVersionId !== live.versionId)
        ) {
          return false;
        }
        await recordAuditEvent(tx, {
          action: CONTENT_DELIVERY_AUDIT_ACTION.inline,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: live.entityId,
          workspaceId,
          metadata: { fieldId, destination: "chat", disposition: "inline" },
        });
        return true;
      }),
    );
    if (!delivered) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: HTTP_FAILURE.notFound,
          message: "The selected file version is no longer available",
        }),
      );
    }
    const nextMessages = [...hydratedMessages];
    const latestUserMessage = hydratedMessages.at(latestUserIndex);
    if (!latestUserMessage) {
      return Result.err(
        new HandlerError({
          status: 500,
          message: "Failed to find user message for context attachment",
        }),
      );
    }
    const fallbackParts: ChatMessage["parts"] = [];
    switch (activeFileFallback.type) {
      case "pdf":
        fallbackParts.push(
          {
            type: "text",
            content: `The exact ${activeFileFallback.sourceVersion} version of the active file ${quotedPromptName({ maxLength: MAX_FILENAME_LENGTH, text: activeFileFallback.fileName })} is attached directly as a PDF. Use this attachment for the current question instead of entity-level retrieval.`,
          },
          createRawChatFilePart(
            { type: "pdf", pdf: activeFileFallback.pdf },
            activeFileFallback.fileName,
          ),
        );
        break;
      case "extracted-text":
        fallbackParts.push(
          {
            type: "text",
            content: `The exact ${activeFileFallback.sourceVersion} version of the active file ${quotedPromptName({ maxLength: MAX_FILENAME_LENGTH, text: activeFileFallback.fileName })} is attached as extracted text. Use this text for the current question instead of entity-level retrieval.${activeFileFallback.truncated ? " The attachment is truncated to the first available window." : ""}`,
          },
          {
            type: "text",
            content: sanitizeForPrompt(
              untrustedText(activeFileFallback.content),
            ),
          },
        );
        break;
      default:
        activeFileFallback satisfies never;
        panic(`Unhandled active file fallback: ${String(activeFileFallback)}`);
    }

    nextMessages[latestUserIndex] = {
      ...latestUserMessage,
      parts: [...latestUserMessage.parts, ...fallbackParts],
    };

    return Result.ok(nextMessages);
  });

type ResolveActiveFileModelBindingProps = {
  activeFile: IncomingActiveFile;
  fileFieldId: SafeId<"field">;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
};

const resolveActiveFileModelBinding = async ({
  activeFile,
  fileFieldId,
  safeDb,
  workspaceId,
}: ResolveActiveFileModelBindingProps): Promise<
  Result<ActiveFileModelBinding | null, SafeDbError>
> =>
  await Result.gen(async function* () {
    const field = yield* Result.await(
      safeDb((tx) =>
        tx.query.fields.findFirst({
          where: {
            id: { eq: fileFieldId },
            workspaceId: { eq: workspaceId },
          },
          columns: { content: true },
          with: {
            entityVersion: {
              columns: { deletedAt: true, id: true },
              with: {
                entity: {
                  columns: { currentVersionId: true, id: true },
                  with: {
                    extractedContent: {
                      columns: {
                        extractedAt: true,
                        unreadPages: true,
                        unreadPagesExtractedAt: true,
                        unreadPagesReaderVersion: true,
                        charCount: true,
                        sourceEntityVersionId: true,
                        sourceFieldId: true,
                        sourceFileId: true,
                        sourceSha256Hex: true,
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      ),
    );
    if (!field) {
      return Result.ok(null);
    }
    if (!field.entityVersion) {
      panic("Active file field is missing its entity version relation");
    }
    if (!field.entityVersion.entity) {
      panic("Active file version is missing its entity relation");
    }
    if (
      field.entityVersion.deletedAt !== null ||
      field.entityVersion.entity.id !== activeFile.entityId ||
      field.content.type !== "file"
    ) {
      return Result.ok(null);
    }

    return Result.ok(
      getActiveFileModelBinding({
        content: field.content,
        currentVersionId: field.entityVersion.entity.currentVersionId,
        extractedContent: field.entityVersion.entity.extractedContent ?? null,
        fieldId: fileFieldId,
        fieldVersionId: field.entityVersion.id,
      }),
    );
  });

type ReadActiveFileFallbackForModelProps = {
  organizationId: SafeId<"organization">;
  source: ActiveFileSourceForModel;
  sourceVersion: "current" | "historical";
  workspaceId: SafeId<"workspace">;
  zipNameCodePage: ZipNameCodePage;
};

type ActiveFileFallbackForModel =
  | {
      type: "pdf";
      pdf: ModelPdf;
      fileName: string;
      sourceVersion: "current" | "historical";
    }
  | {
      type: "extracted-text";
      content: string;
      fileName: string;
      sourceVersion: "current" | "historical";
      truncated: boolean;
    };

const activeFileSizeLimitError = () =>
  new HandlerError({
    code: CHAT_INPUT_REFUSAL_CODE.activeFileTooLarge,
    status: 422,
    message: `Active file exceeds the ${String(CHAT_CONTEXT_FILE_MAX_MEGABYTES)} MB chat context limit`,
  });

const readActiveFileFallbackForModel = async ({
  organizationId,
  source,
  sourceVersion,
  workspaceId,
  zipNameCodePage,
}: ReadActiveFileFallbackForModelProps): Promise<
  Result<ActiveFileFallbackForModel, HandlerError<422 | 500>>
> =>
  await Result.gen(async function* () {
    if (
      source.knownSizeBytes !== null &&
      source.knownSizeBytes > FILE_SIZE_LIMIT_BYTES.chatContextFile
    ) {
      return Result.err(activeFileSizeLimitError());
    }

    const s3Key = createFileKey({
      organizationId,
      workspaceId,
      fileId: source.fileId,
      mimeType: source.mimeType,
    });
    const storedSource = yield* Result.await(
      Result.tryPromise({
        try: async () =>
          await readStoredFile({ key: s3Key, mimeType: source.mimeType }),
        catch: (cause) =>
          new HandlerError({
            status: 500,
            message: "Failed to read active file for AI context",
            cause,
          }),
      }),
    );
    const buffer = storedSource.bytes;
    if (buffer.byteLength > FILE_SIZE_LIMIT_BYTES.chatContextFile) {
      return Result.err(activeFileSizeLimitError());
    }

    if (source.type === "extracted-text") {
      const mimeType = resolveExtractionMimeType(source);
      const extracted = await extractFileTextResult(
        storedSource.withMimeType(mimeType),
        {
          includeContainerAttachments: true,
          zipNameCodePage,
        },
      );
      if (Result.isError(extracted)) {
        return Result.err(
          new HandlerError(
            extracted.error.workerErrorClass === FileScanRejectedError.name
              ? {
                  status: 422,
                  code: API_FILE_SECURITY_REJECTED_ERROR_CODE,
                  message: "An embedded file was rejected by the security scan",
                }
              : {
                  status: 500,
                  message: "Failed to extract active file for AI context",
                  cause: extracted.error,
                },
          ),
        );
      }
      if (extracted.value === null) {
        return Result.err(
          new HandlerError({
            code: CHAT_INPUT_REFUSAL_CODE.activeFileNoText,
            status: 422,
            message: "Active file does not contain extractable text",
          }),
        );
      }
      const fallback: ActiveFileFallbackForModel = {
        type: "extracted-text",
        content: headOf(extracted.value, LIMITS.chatContextFileMaxChars),
        fileName: source.fileName,
        sourceVersion,
        truncated: extracted.value.length > LIMITS.chatContextFileMaxChars,
      };
      return Result.ok(fallback);
    }

    const fallback: ActiveFileFallbackForModel = {
      type: "pdf",
      pdf: yield* Result.await(readChatModelPdf(new Uint8Array(buffer))),
      fileName: source.fileName,
      sourceVersion,
    };
    return Result.ok(fallback);
  });

type HydrateAssistantMessageRefsProps = {
  messages: ChatMessage[];
  refRegistry: ReturnType<typeof createChatRefRegistry>;
  workspaceId: SafeId<"workspace"> | null;
};

/** `messages` as a run of `refRegistry` reads them: ids stand as its refs. */
export const hydrateAssistantMessageRefs = ({
  messages,
  refRegistry,
  workspaceId,
}: HydrateAssistantMessageRefsProps): ChatMessage[] => {
  // A persisted tool call carries its declared refs resolved to real ids.
  // Re-mint its input and output paths before the generic field-policy walk,
  // using the server-owned entity context when no matter input is present.
  const hydrateToolCallPart = (
    part: ChatMessage["parts"][number],
    entityContexts: readonly ChatEntityRefContext[],
    inputState: ChatRefInputState,
    unresolvedInputRefs: readonly ChatUnresolvedInputRefContext[],
  ): unknown => {
    // Stored as its harness reported it; see `resolveAssistantPartRefs`.
    if (part.type !== "tool-call" || isHarnessChatToolCall(part)) {
      return part;
    }
    const rawInput: unknown = "input" in part ? part.input : undefined;
    const input =
      rawInput === undefined
        ? undefined
        : hydrateRegistryToolInputRefs({
            entityContexts,
            input: rawInput,
            inputState,
            refRegistry,
            toolName: part.name,
            unresolvedInputRefs,
          });
    const output =
      "output" in part
        ? hydrateRegistryToolOutputRefs({
            entityContexts,
            input: rawInput,
            inputState,
            output: part.output,
            refRegistry,
            toolName: part.name,
          })
        : undefined;
    return {
      ...part,
      ...(input === undefined
        ? {}
        : { input, arguments: JSON.stringify(input) }),
      ...(output === undefined ? {} : { output }),
    };
  };

  const hydratePart = (
    part: ChatMessage["parts"][number],
    entityContexts: readonly ChatEntityRefContext[],
    inputState: ChatRefInputState,
    unresolvedInputRefs: readonly ChatUnresolvedInputRefContext[],
  ): ChatMessage["parts"][number] => {
    const withDeclaredToolRefs = hydrateToolCallPart(
      part,
      entityContexts,
      inputState,
      unresolvedInputRefs,
    );
    const hydrated =
      refRegistry.hydrateAssistantValueRefs(withDeclaredToolRefs);
    if (!isChatPart(hydrated)) {
      panic("Hydrating assistant refs changed the message part shape");
    }
    return hydrated;
  };

  // User text carries persisted mention hrefs too: composer mention chips
  // serialize as `#stella-entity=<ws>:<ent>` / `#stella-workspace=<ws>`
  // links (chat-message.ts `toMentionHref`), and compaction checkpoints are
  // persisted as user-role messages. Hydrating them keeps raw tenant UUIDs
  // out of the model context while preserving what the user pointed at.
  const hydrateUserPart = (
    part: ChatMessage["parts"][number],
  ): ChatMessage["parts"][number] =>
    part.type === "text"
      ? {
          ...part,
          content: refRegistry.hydrateUserTextRefs(
            // Pasted workspace URLs first: "Copy link" and the URL bar give
            // the user a raw workspace UUID the ingress guard would redact;
            // rewriting to a mention keeps the pointing intent as a ref.
            rewriteWorkspaceUrlsToMentions({
              appBaseUrl: getAppBaseUrl(),
              refRegistry,
              text: part.content,
            }),
            workspaceId,
          ),
        }
      : part;

  const hydrateCompactionPart = (
    part: ChatMessage["parts"][number],
  ): ChatMessage["parts"][number] =>
    part.type === "text"
      ? { ...part, content: refRegistry.hydrateAssistantTextRefs(part.content) }
      : part;

  const hydratedMessages: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      const inputState = resolveChatRefInputState(
        message.metadata?.refEncoding,
      );
      const refContext = message.metadata?.refContext;
      const validatedRefContext = isChatRefContext(refContext)
        ? refContext
        : undefined;
      if (
        inputState === CHAT_REF_INPUT_STATE.PERSISTED_RESOURCE_REFS_V2 &&
        validatedRefContext === undefined
      ) {
        panic("Stored chat reference context is invalid");
      }
      const entityContexts =
        validatedRefContext === undefined ? [] : validatedRefContext.entities;
      const unresolvedInputRefs =
        validatedRefContext === undefined
          ? []
          : validatedRefContext.unresolvedInputs;
      const hydratedParts = message.parts.map((part) => {
        let toolCallId: string | undefined;
        if (part.type === "tool-call") {
          toolCallId = part.id;
        } else if (part.type === "tool-result") {
          toolCallId = part.toolCallId;
        }
        const partEntityContexts =
          toolCallId === undefined
            ? []
            : entityContexts.filter(
                (context) => context.toolCallId === toolCallId,
              );
        const partUnresolvedInputRefs =
          toolCallId === undefined
            ? []
            : unresolvedInputRefs.filter(
                (context) => context.toolCallId === toolCallId,
              );
        return hydratePart(
          part,
          partEntityContexts,
          inputState,
          partUnresolvedInputRefs,
        );
      });
      hydratedMessages.push({
        ...message,
        // Ref context is persistence-only. Hydration has consumed it, and
        // leaving raw workspace ids in message metadata would make the
        // provider-bound ingress guard report a false residual-id leak.
        ...(message.metadata === undefined
          ? {}
          : { metadata: { ...message.metadata, refContext: undefined } }),
        parts: synchronizeToolResultContent(hydratedParts),
      });
      continue;
    }
    if (message.role === "user") {
      hydratedMessages.push({
        ...message,
        parts: message.parts.map(
          message.id === COMPACTION_SUMMARY_MESSAGE_ID
            ? hydrateCompactionPart
            : hydrateUserPart,
        ),
      });
      continue;
    }
    hydratedMessages.push(message);
  }
  return hydratedMessages;
};

/**
 * The stored messages that can be read. One that cannot names no matter, so a
 * rewrite that removes it leaves the thread's matters as they are.
 */
const readableMessagesOf = (
  rows: TruncationTarget["storedMessages"],
): ChatMessage[] =>
  rows.flatMap((row) => {
    const message = Result.try(() => chatMessageFromPersisted(row));
    return Result.isError(message) ? [] : [message.value];
  });
