import { panic, Result, UnhandledException } from "better-result";
import type { InferOk } from "better-result";
import { and, eq } from "drizzle-orm";
import * as v from "valibot";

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
import type { ConnectableMcpConnectorCatalog } from "@stll/api-contract/chat-connector";
import {
  type ChatConsultRequest,
  chatConsultRequestSchema,
  hasLocalConsultTargets,
  isAllLocalConsultRequest,
} from "@stll/api-contract/chat-consult";
import { memberWaitsOf } from "@stll/api-contract/chat-member-wait";
import { CHAT_QUEUE_ERROR_CODE } from "@stll/api-contract/chat-queue";
import { CHAT_RESPONSE_HEADER } from "@stll/api-contract/chat-response-headers";
import {
  CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS,
  CHAT_LOCAL_RUN_WEB_SEARCH_BY_HARNESS,
  CHAT_RUN_TARGET_KIND,
  type ChatRunTarget,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_MESSAGE_REWRITE_KIND,
  type ChatThreadContextMode,
} from "@stll/api-contract/chat-thread-shares";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import type { ChatTurnIntent } from "@stll/api-contract/chat-turn-request";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";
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
import {
  authorizeRequestedAnswerAgain,
  refuseAnswerAgainTurn,
  validateAnswerAgain,
} from "@/api/handlers/chat/answer-again";
import type { AnswerAgain } from "@/api/handlers/chat/answer-again";
import { createTurnAnswerQuoteChecker } from "@/api/handlers/chat/answer-quote-checks";
import {
  bindActiveFile,
  docxEditPromptMode,
} from "@/api/handlers/chat/bind-active-file";
import type { TurnBrowserExtension } from "@/api/handlers/chat/browser-extension-capability";
import { loadBrowserSiteGrants } from "@/api/handlers/chat/browser-site-grants/load";
import {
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
  persistAcceptedMessageWithClaim,
  persistClaimedReplayMessage,
  persistFailedChatTurn,
  persistInterruptedChatTurn,
  persistMessage,
  persistStoppedChatTurn,
  persistTerminalAssistantTurn,
  withoutSettlementRefusal,
} from "@/api/handlers/chat/chat-message-persistence";
import type { StoredContinuationAnswers } from "@/api/handlers/chat/chat-message-persistence";
import {
  appendAnonymizedModeHintToChatSafePrompt,
  buildChatPromptCacheKey,
  buildChatSystemPromptParts,
  chatVolatilePromptSection,
  CLOUD_PROMPT_TARGET,
  extendChatUntrustedPromptSuffix,
  extractTitle,
  RUN_DOCUMENT_REVIEW_TOOL,
} from "@/api/handlers/chat/chat-prompt";
import type {
  ChatPromptTarget,
  ChatSafePromptLayers,
  ChatToolAvailability,
  ChatUntrustedPromptSuffix,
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
  claimChatTurnForExecution,
  createChatTurnAcceptance,
  isChatTurnRunIdTaken,
  startChatTurnRun,
} from "@/api/handlers/chat/chat-turn-persistence";
import type {
  ChatTurnExecution,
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
  extractIncomingMessageWorkspaceIds,
  extractThreadDataWorkspaceIds,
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
  resolveTruncationTarget,
} from "@/api/handlers/chat/history-window";
import { sourceScopesOfLatestUserMessage } from "@/api/handlers/chat/latest-source-scopes";
import {
  chatMessageTextWriterReader,
  urlsOfSendersLatestMessage,
} from "@/api/handlers/chat/latest-user-urls";
import type {
  LocalChatRun,
  LocalRunAppIssuer,
} from "@/api/handlers/chat/local-run-chunks";
import {
  LOCAL_RUN_MCP_MODE,
  resolveChatLocalRun,
  type ResolveChatLocalRunOptions,
} from "@/api/handlers/chat/local-run-plan";
import {
  loadLocalRunSkillTools,
  type LocalRunSkillTool,
} from "@/api/handlers/chat/local-run-skills";
import { isExternalMcpToolPart } from "@/api/handlers/chat/mcp-tool-parts";
import {
  attachMentionedEntityContext,
  type MentionedEntity,
  resolveMentionedEntities,
} from "@/api/handlers/chat/mentioned-entities";
import { loadClientMessages } from "@/api/handlers/chat/message-page";
import { combinePassageStampers } from "@/api/handlers/chat/passage-stamper";
import { planMessagePersistence } from "@/api/handlers/chat/persist-message";
import { createSteeredQueue } from "@/api/handlers/chat/queue/steered-message";
import {
  chatSkillUseOperationKey,
  loadRequestedSkillsPrompt,
  requestedSkillNames,
} from "@/api/handlers/chat/requested-skills-prompt";
import { ResumedAnswers } from "@/api/handlers/chat/resumed-answers";
import {
  compactMessagesForContext,
  historyForStepCompaction,
  markChatCompactionDue,
  selectMessagesForContextInput,
} from "@/api/handlers/chat/send-message-compaction";
import {
  rollbackUnpersistedChatSideEffects,
  uploadMessageFilesWithRollback,
} from "@/api/handlers/chat/send-message-side-effects";
import {
  adoptEmptyThread,
  loadThread,
  readThreadValidationState,
} from "@/api/handlers/chat/send-message-thread";
import type { ChatThreadState } from "@/api/handlers/chat/send-message-thread";
import {
  CHAT_SEND_CONTEXT_IGNORED_EVENT,
  ignoredSendThreadFields,
} from "@/api/handlers/chat/send-thread-fields";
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
import {
  createChatThirdPartyBoundary,
  storedRestorationsOf,
} from "@/api/handlers/chat/third-party-boundary";
import {
  createToolReadScopeRecorder,
  recordToolReadScope,
} from "@/api/handlers/chat/tool-read-scope";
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
  areSubagentToolsRegistered,
  areTemplateAuthoringToolsRegistered,
  areWebResearchToolsRegistered,
  getChatTools,
  getChatValidationTools,
  resolveRegisteredDocxEditMode,
} from "@/api/handlers/chat/tools/chat-tools";
import {
  buildConnectableMcpConnectorsSystemHint,
  buildExternalMcpSystemHint,
  createLazyExternalMcpToolsLoader,
  loadExternalMcpToolsForUser,
} from "@/api/handlers/chat/tools/external-mcp-tools";
import type {
  LazyExternalMcpToolsLoader,
  LoadedExternalMcpConnector,
  LoadedExternalMcpTools,
} from "@/api/handlers/chat/tools/external-mcp-tools";
import {
  libraryToolsOffered,
  readableOpenLibraryEdition,
} from "@/api/handlers/chat/tools/library-tool-availability";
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
import { SPAWN_SUBAGENTS_TOOL_NAME } from "@/api/handlers/chat/tools/spawn-subagents-tool";
import {
  type ChatToolScope,
  restrictChatToolsToScope,
  scopeAllowsTool,
} from "@/api/handlers/chat/tools/tool-scope";
import { resolveChatTurnModel } from "@/api/handlers/chat/turn-model";
import { loadTurnOrganization } from "@/api/handlers/chat/turn-organization";
import { loadTurnPromptSources } from "@/api/handlers/chat/turn-prompt-sources";
import {
  type AssistantTurnFailure,
  type CompletedTurnFollowUps,
  persistStreamedTurn,
  type StreamedTurnPersistence,
  type StreamedTurnSettlementContext,
} from "@/api/handlers/chat/turns/settle";
import type {
  ChatMessage,
  PersistableChatMessage,
  PersistableTerminalAssistantMessage,
} from "@/api/handlers/chat/types";
import { createRawChatFilePart } from "@/api/handlers/chat/upload-files";
import type { UploadedChatFile } from "@/api/handlers/chat/upload-files";
import { refreshLinkedDocumentBeforeAgentEdit } from "@/api/handlers/sharepoint/sync/agent-write";
import { createVisualResourceOrigin } from "@/api/handlers/visual-sandbox/resource-origin";
import { createVisualStore } from "@/api/handlers/visual-sandbox/store";
import { SSE_MEDIA_TYPE } from "@/api/http/cache";
import type { ResponseHeaders } from "@/api/http/context";
import { HTTP_FAILURE } from "@/api/http/errors";
import { resolveSkillBindingScope } from "@/api/lib/agent-skills/binding";
import type { SkillBindingScope } from "@/api/lib/agent-skills/binding";
import type { ModelOfferedSkills } from "@/api/lib/agent-skills/invocation";
import { SKILL_CONTENT_TOOL_NAME } from "@/api/lib/agent-skills/skill-content-tools";
import type { OrgAIConfig } from "@/api/lib/ai-config";
import { ORG_AI_CONFIG_STATUS } from "@/api/lib/ai-config-loader-core";
import { storedAIConfigUnreadableError } from "@/api/lib/ai-config-response";
import { readDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import { captureError, detached } from "@/api/lib/analytics/capture";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  ACCOUNT_ACCESS,
  authorizeHandlerUsage,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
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
import { resolveEffectiveChatModelSelection } from "@/api/lib/chat-model-selection";
import {
  canUseChatThreadForGeneratedDocumentDraft,
  createGeneratedDocumentActiveDraftContext,
  hasPersistedGeneratedDocumentActiveDraftContext,
} from "@/api/lib/chat/active-draft-context";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import { isReadyGeneratedDocumentDraft } from "@/api/lib/chat/created-draft";
import { resolveCredentialMemberExecutionContext } from "@/api/lib/chat/credential-member-execution-context";
import { expandThreadDataScope } from "@/api/lib/chat/data-scope";
import { readLocalRunApprovalCeiling } from "@/api/lib/chat/local-run-approval-ceiling";
import { readLocalRunNetworkPolicy } from "@/api/lib/chat/local-run-network-policy";
import { readLocalRunSettings } from "@/api/lib/chat/local-run-settings";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  CHAT_REF_INPUT_STATE,
  type ChatEntityRefContext,
  type ChatRefInputState,
  type ChatUnresolvedInputRefContext,
  isChatRefContext,
  resolveChatRefInputState,
} from "@/api/lib/chat/ref-token";
import {
  chatRunTargetOf,
  sameChatRunTarget,
  storedChatRunTarget,
  turnRunTarget,
} from "@/api/lib/chat/run-target";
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
import type { LocalRunAttachment } from "@/api/lib/desktop-runner/control";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { AI_MEMORY_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { FileScanRejectedError } from "@/api/lib/file-scan/scan-upload";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { lockLiveVersionField } from "@/api/lib/files/live-version-field";
import { createFileKey } from "@/api/lib/files/utils";
import {
  type ZipNameCodePage,
  zipNameCodePageFor,
} from "@/api/lib/files/zip-name-code-page";
import { FILE_SIZE_LIMIT_BYTES, LIMITS } from "@/api/lib/limits";
import { getAppBaseUrl } from "@/api/lib/mcp-connectors/app-urls";
import { getDisabledNativeToolSlugs } from "@/api/lib/mcp-connectors/catalog-metadata";
import { loadConnectableMcpConnectorsForUser } from "@/api/lib/mcp-upstream/connections";
import { resolveMemorySourceWorkspaceIds } from "@/api/lib/memory/memory-provenance";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { sanitizeForPrompt, untrustedText } from "@/api/lib/prompt-safety";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/rate-limit/action-admission";
import { startExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import type { ExecutionAdmission } from "@/api/lib/rate-limit/execution-admission";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { callerDownloadSource } from "@/api/lib/s3-presign";
import { brandPersistedChatMessageId } from "@/api/lib/safe-id-boundaries";
import {
  extractFileTextResult,
  resolveExtractionMimeType,
} from "@/api/lib/search/extract-content";
import { upsertChatThreadSearchDocument } from "@/api/lib/search/index-chat";
import { memberSessionStreamBinding } from "@/api/lib/sse";
import {
  requireTanStackAIAvailableForTask,
  validateTanStackDevModelOverride,
} from "@/api/lib/tanstack-ai-models";
import { recordLibraryUsesAfterCommit } from "@/api/lib/templates/library-usage/record";
import type { UsageLaneDecision } from "@/api/lib/usage/lane-routing";
import { previewVisual } from "@/api/lib/visual-preview";
import { loadWebSearchProvidersForOrg } from "@/api/lib/web-search/load-org-keys";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { legalHoldRefusal } from "@/api/lib/workspaces/legal-holds/refusal";
import { getMcpResourceUrl } from "@/api/mcp/constants";
import { isLocalDevOpen } from "@/api/runtime-mode";

const COMPLETED_TURN_FOLLOW_UPS_FAILED = failureSink({
  event: "chat.turn.completed_follow_ups_failed",
  expected: [],
});

const LOCAL_CONSULT_AUDIT_FAILED = failureSink({
  event: "chat.local_consult.audit_failed",
  expected: [],
});

/** The audit of a turn refused under the network policy was not written. */
const NETWORK_REFUSAL_AUDIT_FAILED = failureSink({
  event: "chat.local_run.network_refusal_audit_failed",
  expected: [],
});

/**
 * Dev model overrides (`body.devModelId`) are local-only: reject them outside
 * dev, otherwise validate the override against the org's provider config.
 */
const assertDevModelOverride = (
  devModelId: string | undefined,
  orgAIConfig: OrgAIConfig | null,
): Result<void, HandlerError<400>> => {
  if (!devModelId) {
    return Result.ok(undefined);
  }
  if (!isLocalDevOpen()) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Dev model overrides are only available locally.",
      }),
    );
  }
  return validateTanStackDevModelOverride(devModelId, orgAIConfig);
};

type SubagentToolsAvailableForTurnOptions = {
  /** The turn's active skill, resolved from the same request the streaming
   *  tool set is built from, so the prompt flag and the tool agree. */
  activeSkillContext: ActiveChatSkillContext | null;
  toolScope: ChatToolScope | undefined;
};

/**
 * Whether the delegation tool is offered on this turn: only at the top level,
 * only when the turn's scope (if any) allows `spawn_subagents`, and only when
 * the active skill (if any) does not exclude it. Kept as a top-level helper so
 * the streaming handler stays within its cognitive-complexity budget.
 */
export const areSubagentToolsAvailableForTurn = ({
  activeSkillContext,
  toolScope,
}: SubagentToolsAvailableForTurnOptions): boolean =>
  areSubagentToolsRegistered({
    delegationDepth: 0,
    excludedChatTools: activeSkillContext?.excludedChatTools,
  }) &&
  (toolScope === undefined ||
    scopeAllowsTool(toolScope, SPAWN_SUBAGENTS_TOOL_NAME));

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
  mcp: { type: "internal", reason: "realtime_stream" },
  body: agUiSendMessageBodySchema,
  requiresUsage: { actionType: "chat", laneRouting: true },
  skipUsageForBody: (body) => {
    if (typeof body !== "object" || body === null) {
      return false;
    }
    const forwardedProps =
      "forwardedProps" in body ? body.forwardedProps : undefined;
    if (
      typeof forwardedProps !== "object" ||
      forwardedProps === null ||
      !("consult" in forwardedProps)
    ) {
      return false;
    }
    return isAllLocalConsultRequest(
      v.is(chatConsultRequestSchema, forwardedProps.consult)
        ? forwardedProps.consult
        : undefined,
    );
  },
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

const stampValidatedMessageWithActiveDraftContext = ({
  activeDraft,
  message,
}: {
  activeDraft: IncomingActiveDraft | undefined;
  message: PersistableChatMessage;
}): PersistableChatMessage => {
  if (activeDraft === undefined) {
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
      activeDraftContext: createGeneratedDocumentActiveDraftContext({
        originChatMessageId: activeDraft.originChatMessageId,
        originChatThreadId: activeDraft.originChatThreadId,
        toolCallId: activeDraft.toolCallId,
      }),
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
  indexThread: typeof upsertChatThreadSearchDocument;
  externalMcpToolsLoader: LazyExternalMcpToolsLoader;
  /** The boundary mode the turn's settlement is counted under. */
  mode: ChatTurnObservation["mode"];
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  /** What the response says of the answers a continuation resumed with. */
  resumedAnswers: ResumedAnswers;
  safeDb: SafeDb;
  scopedDb: ScopedDb;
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
    if (
      this.claimedTurn.status === "preflight" &&
      !(await this.restorePreExecutionCheckpoint())
    ) {
      const settled = await this.refuseCurrentTurn(refusal);
      if (Result.isError(settled)) {
        return settled;
      }
    }
    return Result.err(refusal);
  }

  private async restorePreExecutionCheckpoint(): Promise<boolean> {
    if (
      (this.claimedTurn.status !== "preflight" &&
        this.claimedTurn.status !== "failure-pending") ||
      !this.admission?.signal.aborted ||
      this.checkpoint === undefined
    ) {
      return false;
    }
    const interaction = memberWaitsOf(this.checkpoint).at(0);
    if (interaction === undefined) {
      return false;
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
          indexThread: this.options.indexThread,
          recordAuditEvent: this.options.recordAuditEvent,
          safeDb: this.options.safeDb,
          threadId: this.options.threadId,
          userId: this.options.userId,
          workspaceId: this.options.workspaceId,
        },
      },
    );
    if (Result.isError(restored)) {
      observeFailure(restored.error, {
        sink: CHECKPOINT_RESTORATION_FAILED,
        ctx: {
          source: "chat-admission-checkpoint-restoration",
          threadId: this.options.threadId,
        },
      });
    } else {
      this.claimedTurn = { status: "unclaimed" };
    }
    return true;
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
        indexThread: this.options.indexThread,
        execution: this.claimedTurn.execution,
        owningAssistantMessage: this.claimedTurn.owningAssistantMessage,
        recordAuditEvent: this.options.recordAuditEvent,
        safeDb: this.options.safeDb,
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

  async failCurrentTurn(
    code: ChatTurnFailureCode,
    retryable: boolean,
  ): Promise<void> {
    if (this.claimedTurn.status !== "preflight") {
      panic("Cannot fail a chat turn this send does not hold");
    }
    if (await this.restorePreExecutionCheckpoint()) {
      return;
    }
    const failureResult = await persistFailedChatTurn({
      code,
      execution: this.claimedTurn.execution,
      indexThread: this.options.indexThread,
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
      return;
    }
    this.claimedTurn = { status: "unclaimed" };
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
      indexThread: this.options.indexThread,
    });
    if (Result.isError(settled)) {
      return Result.err(
        new HandlerError({
          status: 500,
          message: "Failed to store the refused chat turn",
          cause: settled.error,
        }),
      );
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
      indexThread: this.options.indexThread,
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
    }
    return settlementResult;
  }

  async interruptCurrentTurn() {
    if (this.claimedTurn.status !== "preflight") {
      return panic("Cannot interrupt a chat turn this send does not hold");
    }
    if (await this.restorePreExecutionCheckpoint()) {
      return Result.ok(undefined);
    }
    const settlementResult = await persistInterruptedChatTurn({
      execution: this.claimedTurn.execution,
      indexThread: this.options.indexThread,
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
    }
    // The request answers a settlement refusal as the unhandled failure it
    // reached the handler as before the refusal was typed.
    return settlementResult.mapError((error) =>
      ChatTurnNotOwnedError.is(error) || ChatTurnStopRequestedError.is(error)
        ? new UnhandledException({ cause: error })
        : error,
    );
  }

  async cleanup(): Promise<void> {
    try {
      const failureToPersist = await (async () => {
        // Admission can be lost while a failed settlement write is in flight.
        // Its original pending interaction still owns the turn in that case.
        if (await this.restorePreExecutionCheckpoint()) {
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
          indexThread: this.options.indexThread,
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
        if (Result.isError(failureResult)) {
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
}): Promise<Result<void, HandlerError<400 | 409 | 500>>> => {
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
      await lifecycle.failCurrentTurn("internal", true);
      return Result.err(
        new HandlerError({
          status: 409,
          message: "Chat turn lost its durable execution owner",
        }),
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

type CreateTurnVisualOriginOptions = {
  incomingMessage: Pick<PersistableChatMessage, "id" | "role">;
  persistedMessage: ThreadValidationState["persistedMessage"];
};

const createTurnVisualOrigin = ({
  incomingMessage,
  persistedMessage,
}: CreateTurnVisualOriginOptions) =>
  createVisualResourceOrigin({
    persistedParts:
      incomingMessage.role === "assistant" &&
      persistedMessage?.role === "assistant"
        ? chatMessageFromPersisted({
            content: persistedMessage.content,
            id: incomingMessage.id,
            role: persistedMessage.role,
          }).parts
        : [],
  });

/**
 * Store the target a turn runs on as the thread's own, so what reads the
 * thread later (follow-up suggestions, a reload, a send that names no
 * target) treats its transcript as local, or runs at the permission level it
 * was sent with, even when the Run on menu's own save did not land: a local
 * turn's target, and the level of a cloud turn whose send named it on a
 * thread that runs on stella. A cloud turn on a thread that runs on the
 * member's computer leaves the thread's choice as it is.
 */
/**
 * Stores the pins a send names on its thread. In a shared thread a pin that
 * someone it is shared with cannot open is refused as the shared scope lock
 * (`sharedScopeRefusalOf`).
 */
const storeSendPins = async ({
  next,
  previous,
  recordAuditEvent,
  safeDb,
  threadId,
  workspaceId,
}: {
  next: readonly SafeId<"workspace">[];
  previous: readonly SafeId<"workspace">[];
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  workspaceId: SafeId<"workspace"> | null;
}) => {
  const pinned = await safeDb(async (tx) => {
    await tx
      .update(chatThreads)
      .set({ contextMatterIds: [...next] })
      .where(eq(chatThreads.id, threadId));
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: threadId,
      workspaceId,
      changes: { contextMatterIds: { old: [...previous], new: [...next] } },
    });
  });
  return Result.isError(pinned)
    ? Result.err(
        await sharedScopeRefusalOf(pinned.error, {
          addedMatterIds: next.filter((id) => !previous.includes(id)),
          safeDb,
        }),
      )
    : Result.ok(undefined);
};

const keepThreadRunTarget = async ({
  organizationId,
  recordAuditEvent,
  requested,
  resumed,
  routedLocally,
  runTarget,
  safeDb,
  thread,
  userId,
  workspaceId,
}: {
  organizationId: SafeId<"organization">;
  recordAuditEvent: AuditRecorder;
  /** The target the send named, if any. */
  requested: ChatRunTarget | undefined;
  /**
   * Whether the request resumes a paused run, which keeps the policy it
   * started with: its target was stored then, and storing this request's
   * would misstate it.
   */
  resumed: boolean;
  /** Whether the turn was routed to a computer. */
  routedLocally: boolean;
  runTarget: ChatRunTarget;
  safeDb: SafeDb;
  thread: ChatThreadState;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
}) => {
  const threadRunsOn = chatRunTargetOf(thread.data);
  // A send that names no target runs where the thread already runs; the
  // agent sandbox is never the thread's own target.
  const stores =
    !resumed &&
    (routedLocally ||
      (requested?.kind === CHAT_RUN_TARGET_KIND.cloud &&
        threadRunsOn.kind === CHAT_RUN_TARGET_KIND.cloud));
  if (!stores || sameChatRunTarget(threadRunsOn, runTarget)) {
    return Result.ok();
  }
  const runsOn = storedChatRunTarget(runTarget);
  const { chatCloudApprovals, chatLocalRunTarget } = thread.data;
  return await safeDb(async (tx) => {
    await tx
      .update(chatThreads)
      .set(runsOn)
      .where(
        and(
          eq(chatThreads.id, thread.data.id),
          eq(chatThreads.organizationId, organizationId),
          eq(chatThreads.userId, userId),
        ),
      );
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
      resourceId: thread.data.id,
      workspaceId,
      changes: {
        chatLocalRunTarget: {
          old: chatLocalRunTarget,
          new: runsOn.chatLocalRunTarget,
        },
        chatCloudApprovals: {
          old: chatCloudApprovals,
          new: runsOn.chatCloudApprovals,
        },
      },
    });
  });
};

/**
 * A member's send or answer under their client's id, after its receipt check:
 * a retry of one already accepted is refused with its turn, so it is not run
 * again. Every target takes this path, a cloud and a local turn alike. An
 * edit or a regeneration carries no command.
 */
const receiptedMemberCommand = async ({
  headers,
  message,
  rewritesHistory,
  safeDb,
  threadId,
}: {
  headers: Readonly<Record<string, string>>;
  message: { role: string };
  rewritesHistory: boolean;
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
}) =>
  await Result.gen(async function* () {
    if (rewritesHistory) {
      return Result.ok(undefined);
    }
    const command = yield* chatCommandOf(
      headers,
      message.role === "assistant" ? "answer" : "send",
    );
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
  body: ChatSendRequest;
  effectiveContextMatterIds: SafeId<"workspace">[];
  lifecycle: ChatSendLifecycle;
  organizationId: SafeId<"organization">;
  managedAIResidency: ManagedAIResidency;
  recordAuditEvent: AuditRecorder;
  /** The interrupts a continuation answers (`validateMessage`). */
  answeredInterrupts: AnsweredInterrupts;
  safeDb: SafeDb;
  thread: ChatThreadState;
  uploadedMessage: PersistableChatMessage;
  userId: SafeId<"user">;
  validationThreadState: ThreadValidationState;
  workspaceId: SafeId<"workspace"> | null;
  indexThread: typeof upsertChatThreadSearchDocument;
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
  managedAIResidency,
  recordAuditEvent,
  answeredInterrupts,
  safeDb,
  thread,
  uploadedMessage,
  userId,
  validationThreadState,
  workspaceId,
  indexThread,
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
    let incomingMessageExists = false;
    if (answerAgain !== null) {
      messagesForPersistence = answerAgain.retainedMessages;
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

    const recomputedDataWorkspaceIds = replacesHistory
      ? recomputeThreadDataScope({
          accessibleSet,
          baseWorkspaceId: workspaceId,
          messages: latestMessagePlan.messages,
        })
      : null;
    const incomingMessageWorkspaceIds = extractIncomingMessageWorkspaceIds({
      mentions: parsedMessage.mentions,
      message: parsedMessage.message,
    }).filter((id) => accessibleSet.has(id));
    const dataScopeAfterIncomingMessage =
      recomputedDataWorkspaceIds ??
      Array.from(
        new Set([
          ...thread.data.dataWorkspaceIds,
          ...incomingMessageWorkspaceIds,
        ]),
      );
    const toolWorkspaceIds = resolveToolWorkspaceIds({
      pinnedIds: effectiveContextMatterIds,
      accessibleWorkspaceIds,
    });
    const sandboxRunResult =
      body.runMode === CHAT_RUN_MODE.agent
        ? await Result.tryPromise({
            try: async () =>
              await resolveChatSandboxPlan({
                dataClass: "customer",
                managedAIResidency,
                organizationId,
                runId: Bun.randomUUIDv7(),
                userId,
                workspaceIds: toolWorkspaceIds,
              }),
            catch: (cause) =>
              cause instanceof HandlerError
                ? cause
                : new HandlerError({
                    cause,
                    message: "Failed to prepare agent sandbox run",
                    status: 500,
                  }),
          })
        : Result.ok(undefined);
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
      dataScopeExpansion:
        recomputedDataWorkspaceIds === null
          ? { newWorkspaceIds: incomingMessageWorkspaceIds }
          : undefined,
      indexThread,
    } as const;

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
      const replayResult = await persistClaimedReplayMessage({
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
          threadId: body.threadId,
          userId,
          workspaceId,
        },
        persistencePlan: latestMessagePlan.persistencePlan,
      });
      if (Result.isError(replayResult)) {
        return Result.err(replayResult.error);
      }
      ({ answers: storedAnswers, execution: turnExecution } =
        replayResult.value);
      if (turnExecution !== null) {
        lifecycle.releaseSideEffects();
      }
    } else if (turnAcceptance === undefined) {
      const persistenceResult = await persistMessage(persistenceProps);
      if (Result.isError(persistenceResult)) {
        return Result.err(withoutSettlementRefusal(persistenceResult.error));
      }
      turnExecution = yield* Result.await(
        claimChatTurnForExecution({
          acceptedTurnId: null,
          incomingMessageId: parsedMessage.message.id,
          incomingMessageRole: parsedMessage.message.role,
          organizationId,
          safeDb,
          threadId: body.threadId,
          userId,
          workspaceId,
        }),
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
      const persistenceResult = await persistAcceptedMessageWithClaim({
        ...persistenceProps,
        deleteMessageIds: deleteMessageIdsBeforeLatest,
        dataScopeReplacement:
          recomputedDataWorkspaceIds === null
            ? undefined
            : {
                observedDataWorkspaceIds: thread.data.dataWorkspaceIds,
                newDataWorkspaceIds: recomputedDataWorkspaceIds,
              },
        ...memberMessageAcceptanceOf({
          turnIntent: body.turnIntent,
          replacesHistory,
        }),
        plannedContextMode: thread.data.writeAccess.contextMode,
        plannedOnHistory,
        turnAcceptance,
        command,
      });
      if (Result.isError(persistenceResult)) {
        return Result.err(
          await sharedScopeRefusalOf(persistenceResult.error, {
            addedMatterIds: incomingMessageWorkspaceIds.filter(
              (id) => !thread.data.dataWorkspaceIds.includes(id),
            ),
            safeDb,
          }),
        );
      }
      ({ execution: turnExecution, superseded } = persistenceResult.value);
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
  const loadServed = async (messageIds: readonly SafeId<"chatMessage">[]) =>
    await loadClientMessages({ messageIds, safeDb, threadId });
  const rewritten = await loadServed(rewrittenOnAcceptance);
  if (Result.isError(rewritten)) {
    return Result.err(rewritten.error);
  }
  if (rewritten.value.length !== rewrittenOnAcceptance.length) {
    panic("A stored message the run was handed is gone");
  }
  return Result.ok({
    loadServed: async () => {
      const served = await loadServed(historyIds);
      if (Result.isError(served)) {
        return Result.err(served.error);
      }
      return Result.ok(
        new Map(served.value.map((message) => [message.id, message])),
      );
    },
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
    orgAIConfig: OrgAIConfig | null;
    managedAIResidency: ManagedAIResidency;
    refRegistry: ReturnType<typeof createChatRefRegistry>;
    toolDefectMemo: ReturnType<typeof createChatToolDefectMemo>;
    usageLane: UsageLaneDecision | undefined;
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
    orgAIConfig,
    managedAIResidency,
    refRegistry,
    toolDefectMemo,
    usageLane,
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
      orgAIConfig,
      managedAIResidency,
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
      message: stampValidatedMessageWithActiveDraftContext({
        activeDraft: body.activeDraft,
        message: validatedMessage.message,
      }),
    };

    // Existing-thread pin changes and the adoption of a thread stored before
    // its first message are durable side effects, so stop before applying
    // them when any earlier validation or thread read observed a client
    // disconnect. Created threads still need their rollback token cleaned up
    // on this exit path.
    if (isClientConnectionAborted()) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Client disconnected before AI work started",
        }),
      );
    }
    yield* Result.await(
      adoptEmptyThread({
        organizationId,
        recordAuditEvent,
        safeDb,
        thread,
        userId,
        workspaceId,
      }),
    );

    // The thread's persisted chat-model override wins over the org/instance
    // default, but the dev-only body override still wins over everything
    // (matches `assertDevModelOverride` above). Re-validated here (not just
    // at write time in update-thread-model.ts) so a provider key removal or
    // a catalog bump that drops the model falls back to the org default
    // silently instead of failing the send.
    const {
      modelId: selectedChatModel,
      reasoningEffort: selectedReasoningEffort,
    } = resolveEffectiveChatModelSelection({
      devModelId: body.devModelId,
      threadChatModel: thread.data.chatModel,
      threadReasoningEffort: thread.data.chatReasoningEffort,
      orgAIConfig,
    });

    // Budget routing. Inside the included budget any selection
    // stands. When the pre-flight resolved the reduced-cost lane, an
    // unselected turn is served on the lane's own model. Two cases
    // instead fall through to the pool, which must be able to cover
    // them — the same 402 a pool-only org would see: an explicit
    // model selection, and an agent-mode send (machine work never
    // settles an interactive budget).
    let chatModelOverride = selectedChatModel;
    let chatReasoningEffort = selectedReasoningEffort;
    let turnLane = usageLane ?? { lane: "pool" as const };
    const explicitSelectionNeedsPool =
      turnLane.lane === "fallback" &&
      selectedChatModel !== undefined &&
      selectedChatModel !== turnLane.forcedModelSelection;
    const agentModeNeedsPool =
      turnRunModeOf(body) === CHAT_RUN_MODE.agent && turnLane.lane !== "pool";
    if (explicitSelectionNeedsPool || agentModeNeedsPool) {
      const poolCheck = yield* Result.await(
        Result.tryPromise({
          try: async () =>
            await authorizeHandlerUsage({
              metering: { actionType: "chat" },
              organizationId,
              orgAIConfig,
              workspaceId: null,
              userId,
              safeDb,
            }),
          catch: (cause) =>
            new HandlerError({
              status: 500,
              message: "Usage check failed",
              cause,
            }),
        }),
      );
      if (Result.isError(poolCheck)) {
        return Result.err(poolCheck.error);
      }
      turnLane = await poolCheck.value.execute(
        async () => await Promise.resolve({ lane: "pool" as const }),
      );
    } else if (turnLane.lane === "fallback") {
      chatModelOverride = turnLane.forcedModelSelection;
      chatReasoningEffort = undefined;
    }

    // For an existing thread, accept a non-empty body update as
    // "user changed scope, persist it"; an omitted/empty body keeps
    // the stored value so re-sends from cached transports don't
    // silently widen access. Persisted pins are always intersected
    // with the currently accessible set so a revoked workspace
    // cannot be re-authorized through a stale stored pin.
    const storedPinsThisRequest =
      thread.type === "existing" && body.contextMatterIds !== undefined
        ? requestedContextMatterIds
        : thread.data.contextMatterIds;
    const effectiveContextMatterIds = intersectAccessibleWorkspaceIds({
      pinnedIds: storedPinsThisRequest,
      accessibleWorkspaceIds,
    });
    if (
      thread.type === "existing" &&
      !workspaceIdsEqual(
        thread.data.contextMatterIds,
        effectiveContextMatterIds,
      )
    ) {
      yield* Result.await(
        storeSendPins({
          next: effectiveContextMatterIds,
          previous: thread.data.contextMatterIds,
          recordAuditEvent,
          safeDb,
          threadId: body.threadId,
          workspaceId,
        }),
      );
    }

    const thirdPartyBoundary = createChatThirdPartyBoundary({
      anonymizationScopeId: workspaceId ?? body.threadId,
      organizationId,
      scopedDb,
      sendMode: body.sendMode,
      threadRestorations: storedRestorationsOf(thread.data.messages),
      workspaceId: workspaceId ?? undefined,
    });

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
      chatModelOverride,
      chatReasoningEffort,
      effectiveContextMatterIds,
      initialThreadTitle,
      answeredInterrupts: validatedMessage.answeredInterrupts,
      thirdPartyBoundary,
      thread,
      turnLane,
      uploadedMessage: uploadResult.value.message,
      webSearchProviders,
    });
  });

type AssembleTurnSystemPromptOptions = {
  chatContext: {
    systemSafe: ChatSafePromptLayers;
    systemUntrusted: ChatUntrustedPromptSuffix;
  };
  /** The connectors the turn may call, after its source chips. */
  externalMcpConnectors: readonly LoadedExternalMcpConnector[];
  /** Offered only when the turn registers `connect_connector`. */
  connectableConnectors: ConnectableMcpConnectorCatalog | undefined;
  requestedSkillsPrompt: string;
  sendMode: ChatSendMode;
};

// The "safe" half is whatever the prompt builder declared safe. The
// anonymized-mode hint is a fixed assembler-owned addition, so callers cannot
// brand arbitrary strings as safe. The external MCP catalog is
// organization/user-configured text and requested skill bodies are
// user-authored, so both ride with the dynamic suffix and cross the boundary
// in anonymized mode.
const assembleTurnSystemPrompt = ({
  chatContext,
  externalMcpConnectors,
  connectableConnectors,
  requestedSkillsPrompt,
  sendMode,
}: AssembleTurnSystemPromptOptions) => ({
  systemSafe:
    sendMode === CHAT_SEND_MODE.anonymized
      ? appendAnonymizedModeHintToChatSafePrompt(chatContext.systemSafe)
      : chatContext.systemSafe,
  systemUntrusted: extendChatUntrustedPromptSuffix(
    chatContext.systemUntrusted,
    [
      buildExternalMcpSystemHint(externalMcpConnectors),
      buildConnectableMcpConnectorsSystemHint(connectableConnectors),
      requestedSkillsPrompt,
    ].map(chatVolatilePromptSection),
  ),
});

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
  indexThread: typeof upsertChatThreadSearchDocument;
  loadExternalMcpTools: typeof loadExternalMcpToolsForUser;
  loadWebSearchProviders: typeof loadWebSearchProvidersForOrg;
  /**
   * The gateway a turn bound for the member's computer runs through. Defaults
   * to this process's own.
   */
  localRunRuntime?: ResolveChatLocalRunOptions["runtime"];
  /** The skill tools a run on the member's computer is served over MCP. */
  loadLocalRunSkillTools?: typeof loadLocalRunSkillTools;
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

const SEND_MESSAGE_DEPENDENCIES: SendMessageDependencies = {
  compactMessagesForContext,
  createRefRegistry: createChatRefRegistry,
  indexThread: upsertChatThreadSearchDocument,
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

const currentExecutionContextReader = (dependencies: SendMessageDependencies) =>
  dependencies.resolveCurrentExecutionContext ??
  resolveCredentialMemberExecutionContext;

/** A turn on the computer gets its files, unless a raw copy would defeat anonymization. */
/**
 * A coding agent on the member's computer answers with its own tools, so its
 * prompt names none of stella's cloud tools or settings, and says how its web
 * search and stella's write tools run at the turn's permission level. A turn
 * bound for a computer runs there or is refused, so the run target alone decides.
 */
const turnPromptTarget = (
  runTarget: ChatRunTarget | undefined,
  skillTools: readonly LocalRunSkillTool[],
): ChatPromptTarget =>
  runTarget === undefined || runTarget.kind === CHAT_RUN_TARGET_KIND.cloud
    ? CLOUD_PROMPT_TARGET
    : {
        type: "local_run",
        webSearch:
          CHAT_LOCAL_RUN_WEB_SEARCH_BY_HARNESS[runTarget.harness][
            runTarget.approvals
          ],
        stellaWrites:
          CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS[runTarget.harness][
            runTarget.approvals
          ],
        skillTools,
      };

/**
 * The turn's prompt target. A run on the member's computer lists the skill
 * tools its own MCP session will be served, read the way that session reads
 * them.
 */
const loadTurnPromptTarget = async ({
  loadSkillTools,
  localRun,
  runTarget,
  ...run
}: Parameters<typeof loadLocalRunSkillTools>[0] & {
  loadSkillTools: typeof loadLocalRunSkillTools;
  localRun: LocalChatRun | undefined;
  runTarget: ChatRunTarget | undefined;
}): Promise<Result<ChatPromptTarget, HandlerError<500>>> => {
  if (localRun === undefined) {
    return Result.ok(turnPromptTarget(runTarget, []));
  }
  const skillTools = await loadSkillTools(run);
  return skillTools.map((tools) => turnPromptTarget(runTarget, tools));
};

const turnCopiesFiles = (
  localRun: LocalChatRun | undefined,
  sendMode: ChatSendMode,
) => localRun !== undefined && sendMode !== CHAT_SEND_MODE.anonymized;

const interfaceLanguageOf = (userContext: IncomingUserContext | undefined) =>
  userContext === undefined
    ? undefined
    : (resolveUiLocale(userContext.locale) ?? undefined);

const localRunForTurn = (
  localRun: LocalChatRun | undefined,
  attachments: readonly LocalRunAttachment[],
  origin: LocalRunAppIssuer,
): LocalChatRun | undefined =>
  localRun?.withAttachments(attachments).withResourceOrigin(origin);

const requireCloudChatAvailableUnlessAllLocalConsult = ({
  consult,
  configStatus,
  orgConfig,
}: {
  consult: ChatConsultRequest | undefined;
  configStatus: Parameters<
    typeof requireTanStackAIAvailableForTask
  >[0]["configStatus"];
  orgConfig: OrgAIConfig | null;
}) =>
  isAllLocalConsultRequest(consult)
    ? Result.ok(undefined)
    : requireTanStackAIAvailableForTask({
        dataClass: "customer",
        configStatus,
        orgConfig,
        task: "chat",
      });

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
        authorize: async (tx) => {
          await requireCurrentActiveWorkspaceMemberPermission({
            db: tx,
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
      usageLane,
      user,
      getOrgAISettings,
    }) {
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

      const {
        managedAIResidency,
        orgAIConfig,
        orgAIConfigStatus,
        promptCachingEnabled,
      } = await getOrgAISettings();
      if (orgAIConfigStatus === ORG_AI_CONFIG_STATUS.unreadable) {
        return Result.err(storedAIConfigUnreadableError());
      }

      yield* requireCloudChatAvailableUnlessAllLocalConsult({
        consult: requestedBody.consult,
        configStatus: orgAIConfigStatus,
        orgConfig: orgAIConfig,
      });

      if (hasAgUiEnvelopeCorrelationMismatch(transportBody)) {
        return Result.err(
          new HandlerError({
            status: 400,
            message:
              "AG-UI envelope correlation does not match forwarded input",
          }),
        );
      }

      yield* assertDevModelOverride(requestedBody.devModelId, orgAIConfig);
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
      // Resolved once and reused for both the validation and streaming tool
      // sets below, matching every other per-turn setting on this path. An
      // approval response on `suggest_changes` pins the turn to auto: only
      // the apply variant requests approval, and the composer selection may
      // have changed since the call was issued.
      const editApplyMode = hasSuggestChangesApprovalResponse(
        requestedBody.message.parts,
      )
        ? CHAT_EDIT_APPLY_MODE.auto
        : (requestedBody.editApplyMode ?? DEFAULT_CHAT_EDIT_APPLY_MODE);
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
      // Every decision below reads where the turn runs from here, so a send
      // that names no target (the phone's, a queued one) runs where its
      // thread runs, exactly as one that restates it.
      const body = {
        ...requestedBody,
        runTarget: yield* Result.await(
          turnRunTarget({
            requested: requestedBody.runTarget,
            agentSandboxRequested:
              requestedBody.runMode === CHAT_RUN_MODE.agent,
            readApprovalCeiling: async () =>
              await readLocalRunApprovalCeiling(
                safeDb,
                session.activeOrganizationId,
              ),
            thread: validationThreadState.runTarget,
          }),
        ),
      };
      yield* refuseComputerWhileCoworking(
        body.runTarget,
        validationThreadState.writeAccess,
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
        indexThread: dependencies.indexThread,
        externalMcpToolsLoader,
        mode: CHAT_TURN_BOUNDARY_MODE[body.sendMode],
        organizationId: session.activeOrganizationId,
        recordAuditEvent,
        resumedAnswers: new ResumedAnswers({ headers: set.headers }),
        safeDb,
        scopedDb,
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
              orgAIConfig,
              managedAIResidency,
              refRegistry: validationRefRegistry,
              toolDefectMemo,
              usageLane,
              validationActiveSkillContext,
            },
          }),
        );
        const {
          chatModelOverride,
          chatReasoningEffort,
          effectiveContextMatterIds,
          initialThreadTitle,
          answeredInterrupts,
          thirdPartyBoundary,
          thread,
          turnLane,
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
        yield* Result.await(
          keepThreadRunTarget({
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            requested: requestedBody.runTarget,
            resumed: resume !== undefined,
            routedLocally: localRun !== undefined,
            runTarget: body.runTarget,
            safeDb,
            thread,
            userId: user.id,
            workspaceId,
          }),
        );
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
          managedAIResidency,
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
          uploadedMessage,
          userId: user.id,
          validationThreadState,
          workspaceId,
          indexThread: dependencies.indexThread,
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
        const messagesForContext = await compactBeforeResponse({
          body,
          compact: dependencies.compactMessagesForContext,
          input: {
            abortSignal: createMeteredAIAbortSignal(),
            admission: modelAdmission,
            boundary: thirdPartyBoundary,
            chatModelOverride,
            messages: messagesForContextInput,
            organizationId: session.activeOrganizationId,
            orgAIConfig,
            managedAIResidency,
            safeDb,
            tenantWorkspaceIds: accessibleWorkspaceIds,
            threadId: body.threadId,
            usageLane: turnLane.lane,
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

        const registeredDocxEditMode = resolveRegisteredDocxEditMode({
          activeFile: boundActiveFile,
          editApplyMode,
          hasActiveDocxEditClient,
          memberRole,
          recordAuditEventAvailable: true,
          requestWorkspaceId: workspaceId,
          toolWorkspaceIds,
          workspaceStatusById,
        });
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
        const visualOrigin =
          answerAgain === null
            ? createTurnVisualOrigin({
                incomingMessage: body.message,
                persistedMessage: validationThreadState.persistedMessage,
              })
            : createVisualResourceOrigin({
                persistedParts: answerAgain.message.parts,
              });
        const visualTools = {
          origin: visualOrigin,
          preview: async (document: string) =>
            previewVisual({
              document,
              functionArn: env.VISUAL_PREVIEW_FUNCTION_NAME,
            }),
          store: createVisualStore({
            organizationId: session.activeOrganizationId,
            recordAuditEvent,
            safeDb,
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
          orgAIConfig,
          managedAIResidency,
          promptCachingEnabled,
          usageLane: turnLane.lane,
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
        const promptTarget = await loadTurnPromptTarget({
          loadSkillTools:
            dependencies.loadLocalRunSkillTools ?? loadLocalRunSkillTools,
          localRun,
          organizationId: session.activeOrganizationId,
          runId: body.runId,
          runTarget: body.runTarget,
          userId: user.id,
          workspaceIds: toolWorkspaceIds,
        });
        if (Result.isError(promptTarget)) {
          await lifecycle.failCurrentTurn("internal", true);
          return Result.err(promptTarget.error);
        }
        const chatContextResult = await prepareChatContext({
          caseLawDb: dependencies.caseLawDb,
          legislationDb: dependencies.legislationDb,
          copiesFilesToComputer: turnCopiesFiles(localRun, body.sendMode),
          readsLocalConsultAttachments:
            hasLocalConsultTargets(body.consult) &&
            body.sendMode !== CHAT_SEND_MODE.anonymized,
          promptTarget: promptTarget.value,
          recordAuditEvent,
          featureAccessSnapshot,
          activeDecision: body.activeDecision,
          activeDraft: body.activeDraft,
          activeExternal: body.activeExternal,
          activeFile: boundActiveFile,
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
          offeredToolNamesForSkills,
          safeDb,
          sendMode: body.sendMode,
          sentMessageId:
            parsedMessage.message.role === "user" &&
            body.turnIntent !== CHAT_TURN_INTENT.regenerate
              ? parsedMessage.message.id
              : undefined,
          threadId: thread.data.id,
          toolAvailability: {
            docxEditMode: docxEditPromptMode(
              boundActiveFile,
              registeredDocxEditMode,
            ),
            templateAuthoring: areTemplateAuthoringToolsRegistered(memberRole),
            // Only an open editable DOCX has prompt text that names the tool,
            // and the MCP surface a local run gets does not serve it.
            documentReview:
              promptTarget.value.type === "cloud" &&
              boundActiveFile?.supportsDocxEdits === true &&
              offeredToolNamesForSkills().has(RUN_DOCUMENT_REVIEW_TOOL),
            webResearch: areWebResearchToolsRegistered({
              webSearchEnabled: thread.data.webSearchEnabled,
              webSearchProviders,
              disabledNativeToolSlugs,
            }),
            folioAgentDocTools: hasActiveDocxFileClient,
            subagents: areSubagentToolsAvailableForTurn({
              activeSkillContext: validationActiveSkillContext,
              toolScope: body.toolScope,
            }),
            library: libraryToolsOffered({
              libraryReadable,
              memberRole,
              toolScope: body.toolScope,
            }),
          },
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
        const chatTools = applyChatToolGrants({
          answeredApprovalToolNames: answeredApprovalToolNamesOf({
            incomingMessage: body.message,
            persistedMessage: validationThreadState.persistedMessage,
          }),
          externalConnectors,
          grants: chatToolGrants,
          tools: getChatTools({
            ...chatToolContext,
            downloadSource: callerDownloadSource(session),
            interfaceLanguage: interfaceLanguageOf(body.userContext),
            // The same selection `streamChat` runs the turn on: a `deep`
            // subagent runs on the parent's own model.
            subagentTurnModel: resolveChatTurnModel({
              messages: chatContext.hydratedMessages,
              owningAssistantMessageId,
              requestedModelId: chatModelOverride,
              requestedReasoningEffort: chatReasoningEffort,
              canServe: (modelId) =>
                Result.isOk(
                  validateTanStackDevModelOverride(modelId, orgAIConfig),
                ),
            }),
            sourceScopes,
            mentionedEntities: chatContext.mentionedEntities,
            latestUserMessageUrls,
            externalConnectors,
            modelAdmission,
            externalTools: externalMcpTools?.tools,
            organizationAIInstructions: chatContext.organizationAIInstructions,
            skillMetadata: chatContext.skillMetadata,
            skillBindingScope: chatContext.skillBindingScope,
            activeSkillContext: chatContext.activeSkillContext,
            onSkillLoaded: (skillId) => {
              usedSkillIds.add(skillId);
            },
            skillUseOperationKey: chatSkillUseOperationKey(
              chatContext.hydratedMessages,
            ),
          }),
        });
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

        const promptSources = await loadTurnPromptSources({
          requestedSkills: {
            type: "required",
            load: async () =>
              loadRequestedSkillsPrompt({
                activeSkillContext: chatContext.activeSkillContext,
                promptTarget: promptTarget.value,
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
              streamingTools[CONNECT_CONNECTOR_TOOL_NAME] === undefined
                ? Promise.resolve(Result.ok(undefined))
                : loadConnectableMcpConnectorsForUser({
                    organizationId: session.activeOrganizationId,
                    safeDb,
                    userId: user.id,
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
          connectableConnectors: promptSources.value.connectableConnectors,
          externalMcpConnectors: scopedExternalConnectors(
            sourceScopes,
            externalConnectors,
          ),
          requestedSkillsPrompt: promptSources.value.requestedSkills.section,
          sendMode: body.sendMode,
        });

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

        // A completed, non-anonymized turn marks compaction due and titles a
        // new thread; neither affects whether the turn itself settled.
        const runCompletedTurnFollowUps = async (
          run: ChatTurnRun,
          {
            messagesAfterAssistantPersist,
            resolvedResponseMessage,
          }: CompletedTurnFollowUps,
        ) => {
          if (
            messagesAfterAssistantPersist !== null &&
            body.sendMode !== CHAT_SEND_MODE.anonymized
          ) {
            await markChatCompactionDue({
              chatModelOverride,
              messages: messagesAfterAssistantPersist,
              modelTier: modelAdmission.modelTier,
              organizationId: session.activeOrganizationId,
              orgAIConfig,
              safeDb,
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
                indexThread: dependencies.indexThread,
                initialTitle: initialThreadTitle,
                messages: [parsedMessage.message, resolvedResponseMessage],
                organizationId: session.activeOrganizationId,
                orgAIConfig,
                managedAIResidency,
                promptCachingEnabled,
                recordAuditEvent,
                safeDb,
                organizationStateDb: scopedDb,
                threadId: body.threadId,
                threadWorkspaceId: workspaceId,
                userId: user.id,
              });
            detached(
              async () => run.followUpAfterSettlement(title),
              "send-message.generate-thread-title",
            );
          }
        };

        const answerChecks = {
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
              // Snapshot what the registry has observed before streaming.
              // Prompt-time pins (`contextMatterIds` → `toMatterRef`) are
              // resolved during prompt construction and are not reads of the
              // turn; tool schemas only offer matter refs, which the registry
              // does not count as observed. Reads observed from here on widen
              // `data_workspace_ids` as each tool returns and again at finish.
              const workspaceIdsBeforeStream = toolReadScope.startTurn();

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
                    observedBeforeRun: workspaceIdsBeforeStream,
                    accessibleWorkspaceIds: accessibleSet,
                    opaqueReadWorkspaceIds:
                      turnRunModeOf(body) === CHAT_RUN_MODE.agent
                        ? toolWorkspaceIds
                        : [],
                  },
                  // A turn on a computer carries only what its harness ran.
                  toolCalls:
                    localRun === undefined
                      ? { ownership: "cloud", tools: streamingTools }
                      : { ownership: "harness" },
                  member: { recordAuditEvent, safeDb },
                  indexThread: dependencies.indexThread,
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
                  orgAIConfig,
                  managedAIResidency,
                  organizationId: session.activeOrganizationId,
                  devModelId: chatModelOverride,
                  reasoningEffort: chatReasoningEffort,
                  promptCacheKey: chatContext.promptCacheKey,
                  promptCachingEnabled,
                  runMode: turnRunModeOf(body),
                  sandboxRun,
                  localRun: localRunForTurn(
                    localRun,
                    chatContext.localRunAttachments,
                    visualOrigin,
                  ),
                  ...(body.consult === undefined
                    ? {}
                    : {
                        consult: body.consult,
                        consultLocal: {
                          attachments: chatContext.localRunAttachments,
                          localAgentsEnabled:
                            validationThreadState.writeAccess.runTargets !==
                              "cloud_only" &&
                            isFeatureEnabled(
                              featureAccessSnapshot,
                              DESKTOP_RUNNER_FEATURE_ID,
                              {
                                organizationId: session.activeOrganizationId,
                                userId: user.id,
                              },
                            ),
                          readDesktopAIActionPolicy: async () =>
                            await readDesktopAIActionPolicy(
                              safeDb,
                              session.activeOrganizationId,
                            ),
                          toolRun: {
                            mcp: {
                              serverName: "stella",
                              url: getMcpResourceUrl(LOCAL_RUN_MCP_MODE),
                            },
                            workspaceIds: accessibleWorkspaceIds,
                            readNetworkPolicy: async () =>
                              await readLocalRunNetworkPolicy(
                                safeDb,
                                session.activeOrganizationId,
                              ),
                          },
                          recordAudit: async (record) => {
                            const auditResult = await safeDb(async (tx) => {
                              await recordAuditEvent(tx, {
                                action: AUDIT_ACTION.UPDATE,
                                resourceType: AUDIT_RESOURCE_TYPE.CHAT_THREAD,
                                resourceId: body.threadId,
                                workspaceId,
                                metadata: {
                                  localConsult: record,
                                },
                              });
                            });
                            if (auditResult.isErr()) {
                              observeFailure(auditResult.error, {
                                sink: LOCAL_CONSULT_AUDIT_FAILED,
                                ctx: { threadId: body.threadId },
                              });
                            }
                          },
                        },
                      }),
                  usageLane: turnLane.lane,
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
                      }),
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
                  thirdPartyBoundary,
                  threadId: body.threadId,
                  tools: streamingTools,
                  externalMcpToolSource: externalMcpTools?.source,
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

type CompactBeforeResponseOptions = {
  body: Pick<ChatSendRequest, "consult" | "runMode" | "runTarget">;
  compact: SendMessageDependencies["compactMessagesForContext"];
  input: Parameters<SendMessageDependencies["compactMessagesForContext"]>[0];
};

/**
 * A harness and a consult's participants read the history as the send hands it
 * over, and an anonymized turn masks all of it, so these turns compact it
 * before the response starts. Every other turn brings it within budget at its
 * own model steps, the first included, inside the open response, where a
 * summary has the time it needs.
 */
const compactBeforeResponse = async ({
  body,
  compact,
  input,
}: CompactBeforeResponseOptions): ReturnType<
  SendMessageDependencies["compactMessagesForContext"]
> =>
  turnRunModeOf(body) === CHAT_RUN_MODE.agent ||
  body.consult !== undefined ||
  input.boundary.type !== "raw"
    ? await compact(input)
    : historyForStepCompaction(input);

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
  activeFile: IncomingActiveFile | undefined;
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
  toolAvailability: ChatToolAvailability;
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
    systemUntrusted: ChatUntrustedPromptSuffix;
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
    /** What the latest user message links, as the caller can read it. */
    mentionedEntities: readonly MentionedEntity[];
  },
  HandlerError<403 | 404 | 422 | 500> | SafeDbError
>;

/**
 * The files this turn copies to the member's computer, each recorded as their
 * download. The run's links are signed later, when its command is sent.
 */
const auditedLocalRunAttachments = async ({
  binaryOnly = false,
  messages,
  recordAuditEvent,
  safeDb,
  workspaceId,
}: {
  binaryOnly?: boolean | undefined;
  messages: ChatMessage[];
  recordAuditEvent: AuditRecorder;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace"> | null;
}) =>
  await Result.gen(async function* () {
    const attachments = yield* Result.await(
      localRunAttachmentsOf({ binaryOnly, messages, safeDb }),
    );
    if (attachments.length > 0) {
      yield* Result.await(
        safeDb(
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
        ),
      );
    }
    return Result.ok(attachments);
  });

const prepareChatContext = async ({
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
  toolAvailability,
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
        toolAvailability,
        promptTarget,
        browserExtension,
        userContext,
        userId,
        workspaceId,
      }),
      hydrateMessages({
        copiesFilesToComputer,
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
    const localRunAttachments =
      copiesFilesToComputer || readsLocalConsultAttachments
        ? yield* Result.await(
            auditedLocalRunAttachments({
              binaryOnly:
                !copiesFilesToComputer && readsLocalConsultAttachments,
              messages: messageWindow,
              recordAuditEvent,
              safeDb,
              workspaceId,
            }),
          )
        : [];

    const messagesWithActiveFileFallback = yield* Result.await(
      attachActiveFileFallbackWhenExtractionIsEmpty({
        activeFile,
        hydratedMessages,
        organizationId,
        recordAuditEvent,
        safeDb,
        sendMode,
        workspaceId,
        zipNameCodePage,
      }),
    );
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
      systemUntrusted: systemPrompt.untrustedSuffix,
      skillMetadata: systemPrompt.skillMetadata,
      skillBindingScope,
      activeSkillContext: systemPrompt.activeSkillContext,
      decisionPassageNumbers: systemPrompt.decisionPassageNumbers,
      hydratedMessages: messagesWithMentionContext,
      localRunAttachments,
      mentionedEntities,
    });
  });

type AttachActiveFileFallbackWhenExtractionIsEmptyProps = {
  activeFile: IncomingActiveFile | undefined;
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
    if (activeFile === undefined) {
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
            content: `The exact ${activeFileFallback.sourceVersion} version of the active file "${activeFileFallback.fileName}" is attached directly as a PDF. Use this attachment for the current question instead of entity-level retrieval.`,
          },
          createRawChatFilePart({
            bytes: activeFileFallback.bytes,
            fileName: activeFileFallback.fileName,
            mimeType: PDF_MIME_TYPE,
          }),
        );
        break;
      case "extracted-text":
        fallbackParts.push(
          {
            type: "text",
            content: `The exact ${activeFileFallback.sourceVersion} version of the active file "${activeFileFallback.fileName}" is attached as extracted text. Use this text for the current question instead of entity-level retrieval.${activeFileFallback.truncated ? " The attachment is truncated to the first available window." : ""}`,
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
      bytes: Uint8Array;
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
        content: extracted.value.slice(0, LIMITS.chatContextFileMaxChars),
        fileName: source.fileName,
        sourceVersion,
        truncated: extracted.value.length > LIMITS.chatContextFileMaxChars,
      };
      return Result.ok(fallback);
    }

    const bytes = new Uint8Array(buffer);
    const fallback: ActiveFileFallbackForModel = {
      type: "pdf",
      bytes,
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

const hydrateAssistantMessageRefs = ({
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

type RecomputeThreadDataScopeProps = {
  accessibleSet: ReadonlySet<string>;
  baseWorkspaceId: SafeId<"workspace"> | null;
  messages: readonly ChatMessage[];
};

const recomputeThreadDataScope = ({
  accessibleSet,
  baseWorkspaceId,
  messages,
}: RecomputeThreadDataScopeProps): SafeId<"workspace">[] => {
  const ids = new Set<SafeId<"workspace">>();
  if (baseWorkspaceId !== null && accessibleSet.has(baseWorkspaceId)) {
    ids.add(baseWorkspaceId);
  }
  for (const id of extractThreadDataWorkspaceIds(messages)) {
    if (accessibleSet.has(id)) {
      ids.add(id);
    }
  }
  return Array.from(ids);
};

const workspaceIdsEqual = (
  a: readonly SafeId<"workspace">[],
  b: readonly SafeId<"workspace">[],
): boolean => {
  if (a.length !== b.length) {
    return false;
  }
  const set = new Set<string>(a);
  return b.every((id) => set.has(id));
};
