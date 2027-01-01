import {
  convertMessagesToModelMessages,
  convertSchemaToJsonSchema,
  EventType,
  uiMessagesToWire,
} from "@tanstack/ai";
import type {
  AnyServerTool,
  ChatMiddleware,
  ChatMiddlewareConfig,
  ModelMessage,
  RunAgentResumeItem,
  StreamChunk,
  StreamDurability,
  TokenUsage,
  UIMessage,
} from "@tanstack/ai";
import { tanstackMetadata } from "@tanstack/ai/adapter-internals";
import { panic, Result } from "better-result";
import { and, eq, isNull, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  resolveStellaSandboxRun,
  type StellaSandboxRunInput,
} from "@stll/agent-engine";
import type { ModelTask, ReasoningEffort } from "@stll/ai-catalog";
import type { ModelRuntimeTarget } from "@stll/ai-catalog/deployment-capabilities";
import {
  CHAT_SEND_MODE,
  CHAT_TRANSPORT_ERROR_CODE,
} from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import { CHAT_INPUT_REFUSAL_CODE } from "@stll/api-contract";
import { aiRunFailure } from "@stll/api-contract/ai-errors";
import {
  BROWSE_WEB_TOOL_NAME,
  BROWSER_CONTROL_TOOL_NAME,
} from "@stll/api-contract/browser-control";
import {
  CHAT_CONSULT_ERROR_CODE,
  type ChatConsultRequest,
} from "@stll/api-contract/chat-consult";
import type { ChatContextNotice } from "@stll/api-contract/chat-context-notice";
import {
  CHAT_LOCAL_RUN_NOTICES_METADATA_KEY,
  endedChatLocalRunNotices,
  readChatLocalRunNotices,
} from "@stll/api-contract/chat-local-run-notice";
import {
  CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY,
  chatLocalRunRequestsOf,
} from "@stll/api-contract/chat-local-run-request";
import {
  isApprovedClientCallAwaitingResult,
  memberWaitsOf,
} from "@stll/api-contract/chat-member-wait";
import {
  CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY,
  CHAT_LOCAL_RUN_FAILED_HARNESS_METADATA_KEY,
  CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY,
  CHAT_LOCAL_RUN_LIMIT_METADATA_KEY,
  CHAT_LOCAL_RUN_MODEL_METADATA_KEY,
  type ChatLocalRunContext,
  chatLocalRunContextSchema,
  chatLocalRunFailedHarnessOf,
  chatLocalRunFilePartsOf,
  chatLocalRunFilesNotSharedSchema,
  chatLocalRunLimitSchema,
  type ChatLocalRunModel,
  chatLocalRunModelSchema,
} from "@stll/api-contract/chat-run-target";
import { toolCallStepOf } from "@stll/api-contract/chat-tool-call-step";
import { isUnaskedReadTool } from "@stll/api-contract/chat-unasked-read";
import { MAX_RUN_ATTACHMENTS } from "@stll/api-contract/desktop-runner";
import { providerDiagnosticSchema } from "@stll/api-contract/provider-setup";
import {
  readPresent,
  readUnavailable,
} from "@stll/case-law-ingestion-core/read-outcome";
import type { ReadOutcome } from "@stll/case-law-ingestion-core/read-outcome";
import type { ChatTurnBudget } from "@stll/chat-limits";
import { sanitizeErrorAttributesForOutput } from "@stll/errors";
import { Temporal } from "@stll/time";

import { anyOf } from "@/api/db/predicates";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { userFiles } from "@/api/db/schema";
import type { UsageEventLane } from "@/api/db/schema";
import type { AnonymizationRefusalError } from "@/api/handlers/chat/anonymization-refusal";
import {
  anonymizationRefusalPayload,
  attachmentRefusalCode,
  refuseAnonymizedCrossing,
} from "@/api/handlers/chat/anonymization-refusal";
import { NO_ANSWER_QUOTE_CHECKER } from "@/api/handlers/chat/answer-quote-checks";
import type { AnswerQuoteChecker } from "@/api/handlers/chat/answer-quote-checks";
import { modelAcceptsDocumentAttachment } from "@/api/handlers/chat/attachment-modality";
import { localRunInlinesAttachmentText } from "@/api/handlers/chat/attachment-validation";
import {
  chunkCarriesAnswer,
  snapshotMessageAddsAnswer,
} from "@/api/handlers/chat/attempt-answer";
import {
  browseWebResultsForModel,
  createBrowseWebAgent,
  NO_SUSPENDED_BROWSE_RUNS,
  prepareSuspendedBrowseRuns,
  type SuspendedBrowseHistory,
  type SuspendedBrowseRuns,
  withSuspendedBrowseRuns,
} from "@/api/handlers/chat/browse-web-agent";
import {
  answerableToolCalls,
  applyChatPartPersistenceBudget,
  attachTerminalTurnOutcome,
  classifyChatPartForPersistence,
  createChatTextPart,
  getAwaitingUserInteraction,
  getChatAttachmentMimeType,
  getUserFileIdFromAttachmentPart,
  isAnswerFilePart,
  isChatAttachmentPart,
  isChatDocumentPart,
  isChatPart,
  toPersistableChatMessage,
} from "@/api/handlers/chat/chat-message-parts";
import { chatSafePromptText } from "@/api/handlers/chat/chat-prompt";
import type {
  ChatSafePromptLayers,
  ChatUntrustedPromptSuffix,
} from "@/api/handlers/chat/chat-prompt";
import {
  CHAT_RUN_MODE,
  type ChatRunMode,
  interruptAnswerSchemaOf,
} from "@/api/handlers/chat/chat-schema";
import { createChatToolCallMetrics } from "@/api/handlers/chat/chat-tool-call-metrics";
import {
  CHAT_TURN_LOOP_STRATEGY,
  createChatTurnBudget,
} from "@/api/handlers/chat/chat-turn-budget";
import type {
  ChatTurnBudgetRun,
  ChatTurnPause,
} from "@/api/handlers/chat/chat-turn-budget";
import {
  OWNER_LOST_OUTCOME,
  readChatTurnTiming,
  USER_STOP_OUTCOME,
} from "@/api/handlers/chat/chat-turn-persistence";
import type {
  ChatTurnRun,
  ChatTurnStoredSettlement,
  ReleasedTurnPersistence,
} from "@/api/handlers/chat/chat-turn-run";
import {
  chatTurnRunCutOf,
  isCutByStopOrOwnerLoss,
} from "@/api/handlers/chat/chat-turn-run-cut";
import {
  ChatTurnUnsettledToolCallError,
  closeCallsLeftOpen,
  CUT_SHORT_OUTCOME,
  findCallsLeftOpen,
  findHandedOutInteraction,
  isFailedCall,
  isStoppedOutcome,
  UNRESOLVED_CALL_ERROR,
} from "@/api/handlers/chat/chat-turn-settlement";
import type { CutShortOutcome } from "@/api/handlers/chat/chat-turn-settlement";
import type { ChatTurnFailureCode } from "@/api/handlers/chat/chat-turn-state";
import {
  createChatTurnTimingDurability,
  withChatTurnTiming,
} from "@/api/handlers/chat/chat-turn-timing-stream";
import { clientVisibleStreamChunk } from "@/api/handlers/chat/client-visible-chat-part";
import { compactModelMessagesForModel } from "@/api/handlers/chat/compaction";
import {
  knownDecisionPassageStamper,
  NO_DECISION_PASSAGE_NUMBERS,
} from "@/api/handlers/chat/decision-passage-numbers";
import { settleDraftVerification } from "@/api/handlers/chat/draft-verification";
import {
  createDraftVerifierGenerate,
  DRAFT_VERIFICATION_FEATURE,
} from "@/api/handlers/chat/draft-verification-model";
import {
  isChatTurnReleasedChunk,
  type LocalChatRun,
  reportsSessionNotResumed,
} from "@/api/handlers/chat/local-run-chunks";
import {
  attachedFileLine,
  localRunFilePath,
} from "@/api/handlers/chat/local-run-prompt";
import {
  createLoopRecoverySystemPrompt,
  detectModelLoop,
  getLoopRecoveryKey,
  shouldInjectLoopRecovery,
  shouldStopLoopRecovery,
  shouldSurfaceFinalContentLoop,
} from "@/api/handlers/chat/loop-detector";
import {
  buildConsultEvidenceSnapshot,
  type ChatConsultPlan,
  createDefaultCloudConsultWorkerExecutor,
  resolveChatConsultPlan,
  runConsultWorkers,
  withConsultTerminalSnapshot,
} from "@/api/handlers/chat/multi-model-consult";
import {
  createDefaultLocalConsultDeps,
  streamLocalConsultSynthesis,
} from "@/api/handlers/chat/multi-model-consult-local";
import type { ChatPassageStamper } from "@/api/handlers/chat/passage-stamper";
import { guardProviderHistory } from "@/api/handlers/chat/provider-history";
import type { GuardedProviderHistory } from "@/api/handlers/chat/provider-history";
import { createAnswerReasoningStamp } from "@/api/handlers/chat/reasoning-provenance-stamp";
import type { AnswerReasoningStamp } from "@/api/handlers/chat/reasoning-provenance-stamp";
import {
  consultSynthesisInstructions,
  localRunInstructions,
} from "@/api/handlers/chat/run-instructions";
import {
  SnapshotPartReconciler,
  type SnapshotReconciliationError,
} from "@/api/handlers/chat/snapshot-reconciliation";
import {
  assistantMessageStartChunk,
  attachSnapshotMessageOwners,
  createChunkMessageIdRemapper,
  createTurnMessageIdMapper,
  ensureAssistantMessageStart,
  findDeniedApprovals,
  keepDeniedApprovalsOnScreen,
  normalizeFinalAssistantMessageId,
  presentStoredHistory,
} from "@/api/handlers/chat/stream-message-identity";
import type {
  DeniedApproval,
  MessageIdMapper,
  StoredHistory,
} from "@/api/handlers/chat/stream-message-identity";
import {
  createTanStackTerminalHooks,
  tanStackStreamEventLifecycle,
} from "@/api/handlers/chat/tanstack-chat-lifecycle";
import type {
  ChatThirdPartyBoundary,
  ConnectorCall,
} from "@/api/handlers/chat/third-party-boundary";
import {
  boundaryRestorationReader,
  deanonymizeJsonFromBoundary,
  deanonymizeUnknownStringsFromBoundary,
  declaredPlacesOf,
  declaredSchemasOf,
  prepareMcpToolSourceForThirdParty,
  prepareTextForThirdParty,
  prepareToolsForThirdParty,
  prepareValuesForThirdParty,
  reserveThirdPartyBoundarySourcePlaceholders,
} from "@/api/handlers/chat/third-party-boundary";
import { sortToolJsonKeys } from "@/api/handlers/chat/tool-json-key-order";
import { retainToolResultsForModel } from "@/api/handlers/chat/tool-result-retention";
import type { ChatTurnOffer } from "@/api/handlers/chat/tools/chat-turn-offer";
import type { StellaMcpToolSource } from "@/api/handlers/chat/tools/external-mcp-tools";
import { resolveChatTurnModel } from "@/api/handlers/chat/turn-model";
import type { ChatTurnModel } from "@/api/handlers/chat/turn-model";
import type { ChatCloudModels } from "@/api/handlers/chat/turn-place";
import type {
  ChatConsultParticipants,
  ChatStreamPlace,
} from "@/api/handlers/chat/turn-stream-place";
import {
  resolveAnswerPart,
  storedShareOf,
} from "@/api/handlers/chat/turns/continued-answer";
import { prepareTurnHistory } from "@/api/handlers/chat/turns/turn-history";
import type {
  ChatAnonRestoration,
  ChatMessage,
  ChatMessageMetadata,
  ChatMessageUsage,
  ChatPart,
  ChatTurnOutcome,
  ChatTurnSpend,
  ChatTurnTiming,
  PersistableChatMessage,
  PersistableTerminalAssistantMessage,
} from "@/api/handlers/chat/types";
import {
  hydrateFilePart,
  isRefusedChatPdf,
  leftOutFileText,
} from "@/api/handlers/chat/upload-files";
import type { VisualResourceOrigin } from "@/api/handlers/visual-sandbox/resource-origin";
import type { CachingDecision, OrgAIConfig } from "@/api/lib/ai-config";
import { resolveCaching } from "@/api/lib/ai-config";
import {
  classifyAIError,
  classifyRejectedProviderRequest,
  isAnticipatedAIFailure,
  providerErrorBody,
  providerStatusFields,
} from "@/api/lib/ai-error";
import type { AIErrorKind } from "@/api/lib/ai-error";
import { estimateTextTokens } from "@/api/lib/ai-generation/token-estimate";
import { captureError, detached } from "@/api/lib/analytics/capture";
import { createTanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import type { TanStackAIAnalyticsCallbacks } from "@/api/lib/analytics/tanstack-ai";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import type { ManagedAIResidency } from "@/api/lib/chat/ai-data-policy";
import {
  chatAttemptRequestOptions,
  chatSystemPrompts,
} from "@/api/lib/chat/chat-request";
import {
  type ChatTool,
  type ChatToolMap,
  chatToolMapToArray,
} from "@/api/lib/chat/chat-tool-types";
import { compactionBudgetForRun } from "@/api/lib/chat/compaction-budget";
import {
  type ContextNoticeStamp,
  createContextNoticeStamp,
  HISTORY_TRIMMED_NOTICE,
  SESSION_NOT_RESUMED_NOTICE,
} from "@/api/lib/chat/context-notice";
import {
  guardMcpToolSource,
  guardModelMessages,
  guardModelSystemPrompt,
  guardModelToolSchemas,
  matterIdsWithheldFrom,
  redactModelSystemPrompt,
} from "@/api/lib/chat/model-ingress-guard";
import type {
  GuardedMcpToolSource,
  GuardedModelMessages,
  GuardedSystemPrompt,
  GuardedToolSchemas,
} from "@/api/lib/chat/model-ingress-guard";
import {
  IMAGE_INPUT_UNSUPPORTED_CODE,
  imageInputUnsupportedError,
} from "@/api/lib/chat/provider-image-input";
import {
  withProviderStreamContract,
  withRunToolCallIds,
} from "@/api/lib/chat/provider-stream-contract";
import {
  type ChatRefRegistry,
  getCompleteRefTextPrefixLength,
} from "@/api/lib/chat/ref-registry";
import { createChatRunLog } from "@/api/lib/chat/run-log";
import {
  type ChatStreamProcessor,
  createStreamMessageCapture,
} from "@/api/lib/chat/stream-message-capture";
import {
  finishReasonOf,
  streamChatChunks,
  toolCallEndInputOf,
  toolCallEndOutputOf,
  toolCallNameOf,
} from "@/api/lib/chat/tanstack-chat-runtime";
import type { PublicStreamChunk } from "@/api/lib/chat/tanstack-chat-runtime";
import { storedOriginalOf } from "@/api/lib/chat/thread-placeholders";
import { ToolCallIdLedger } from "@/api/lib/chat/unique-tool-call-ids";
import { createWaitingCallInputs } from "@/api/lib/chat/waiting-call-inputs";
import type {
  WaitingCallInput,
  WaitingCallInputs,
} from "@/api/lib/chat/waiting-call-inputs";
import type {
  LocalRunAttachment,
  MessageFileAttachment,
} from "@/api/lib/desktop-runner/control";
import { readCompletionRunMatterIds } from "@/api/lib/desktop-runner/run-matters";
import { ModelOutputModeratedError } from "@/api/lib/errors/provider-call-error";
import { kindWithProviderSetup } from "@/api/lib/errors/provider-call-failure";
import { streamProviderRequest } from "@/api/lib/errors/provider-request";
import {
  createProviderDiagnostic,
  redactedProviderDiagnostic,
} from "@/api/lib/errors/redacted-provider-diagnostic";
import {
  AIGenerationCancelledError,
  ChatEmptyCompletionError,
  ChatLoopDetectedError,
} from "@/api/lib/errors/tagged-errors";
import type {
  ChatTerminalError,
  ChatToolError,
} from "@/api/lib/errors/tagged-errors";
import { errorFingerprint } from "@/api/lib/errors/utils";
import type { ZipNameCodePage } from "@/api/lib/files/zip-name-code-page";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { failureLabel, failureSink } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import {
  providerErrorFields,
  providerErrorReason,
} from "@/api/lib/observability/provider-error-reason";
import type { PromptCacheMetricSurface } from "@/api/lib/observability/request-metrics";
import { emitRequestStage } from "@/api/lib/observability/request-metrics";
import { observeServerError } from "@/api/lib/observability/server-error-answer";
import { providerSafeJsonSchemaOptionsForTanStackProvider } from "@/api/lib/provider-safe-json-schema";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/rate-limit/action-admission";
import type { ModelDispatchAdmission } from "@/api/lib/rate-limit/model-dispatch-admission";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";
import type { SseStreamBinding } from "@/api/lib/sse";
import {
  providerRequestScope,
  resolveRunModel,
  resolveTanStackTextModel,
  sendThrough,
  withProviderChatRunRetry,
} from "@/api/lib/tanstack-ai-generate";
import {
  modelAcceptsStreamingToolUse,
  modelImageInputCapability,
  validateTanStackDevModelOverride,
} from "@/api/lib/tanstack-ai-models";
import type { ResolvedTanStackTextModel } from "@/api/lib/tanstack-ai-models";
import { projectSchemaInputJsonSchema } from "@/api/lib/tanstack-ai-schema";
import {
  safeTokenUsageFromTerminalChunk,
  tokenUsageFromTerminalChunk,
} from "@/api/lib/tanstack-ai-usage";
import { recordDesktopUsage } from "@/api/lib/usage/desktop-usage";
import type { ManagedModelTier } from "@/api/lib/usage/managed-model-tier";
import { noMatter } from "@/api/lib/usage/usage-attribution";
import { projectVisualPreviewStream } from "@/api/lib/visual-preview-stream";
import { withTimeout } from "@/api/lib/with-timeout";

const TIMING_READ_FAILURE = failureSink({
  event: "chat.turn.timing_read_failed",
  expected: [],
});

const THIRD_PARTY_BOUNDARY_REFUSAL_MESSAGE =
  "Cannot send this attachment to the AI in anonymized mode because stella cannot extract and anonymize it safely.";
const STELLA_ANON_RESTORATIONS_EVENT = "stella.anon-restorations";
const ASSISTANT_RESPONSE_MESSAGE_ID_SENTINEL = "stella-assistant-response";

/** See `ProcessServerChatStreamProps.answerSoFar`. */
type ChatTurnAnswerSoFar = "none" | "released";
const CHAT_LOOP_DETECTED_MESSAGE =
  "The AI model repeated the same work and could not recover. Please try again with a narrower request.";
const CHAT_EMPTY_COMPLETION_MESSAGE =
  "Model returned finish_reason=stop with zero output";

type StoredUserFile = Pick<
  typeof userFiles.$inferSelect,
  | "extractedText"
  | "fileName"
  | "id"
  | "mimeType"
  | "s3Key"
  | "threadId"
  | "userId"
>;

type AssistantValueRefResolver = ChatRefRegistry["resolveAssistantValueRefs"];
type AssistantToolInputRefResolver = (props: {
  input: unknown;
  toolName: string;
}) => unknown;
type AssistantToolOutputRefResolver = (props: {
  output: unknown;
  toolName: string;
}) => unknown;

/** What a drained stream ends its turn with. */
export type StreamedTurnEnd = {
  outcome: ChatTurnOutcome;
  responseMessage: PersistableTerminalAssistantMessage;
};

export type StreamChatFinishEvent = StreamedTurnEnd & {
  /**
   * The stored answer the run went on with, as the run was handed it; absent
   * when the run started one.
   */
  handedAnswer: ChatMessage | undefined;
};

/** The answer so far of a run released to another task. */
export type StreamChatReleaseEvent = {
  /**
   * The stored answer the run went on with, as the run was handed it; absent
   * when the run started one.
   */
  handedAnswer: ChatMessage | undefined;
  responseMessage: PersistableChatMessage;
};

type StreamChatProps = {
  visualOrigin?: Pick<VisualResourceOrigin, "accepts"> | undefined;
  /** What answers the turn; only a cloud turn has models to answer it with. */
  place: ChatStreamPlace;
  latestMessageId: string;
  runId: string;
  parentRunId?: string | undefined;
  resume?: RunAgentResumeItem[] | undefined;
  messages: ChatMessage[];
  /**
   * What the history `messages` came from left out: set when the thread's
   * earlier history could not be summarized before the turn. The answer
   * carries it live and in its stored metadata, on a computer only when the
   * harness starts a new session: one it resumes keeps its own history.
   */
  contextNotice?: ChatContextNotice | null | undefined;
  owningAssistantMessageId?: SafeId<"chatMessage"> | undefined;
  /**
   * Store the finished turn, and say what its row now holds: the run counts
   * that, not the outcome it proposed.
   */
  onFinish: (event: StreamChatFinishEvent) => Promise<ChatTurnStoredSettlement>;
  /** Store the answer so far of a turn released to another task. */
  onRelease: (
    event: StreamChatReleaseEvent,
  ) => Promise<Result<ReleasedTurnPersistence, unknown>>;
  /** What the client is shown of the history `messages` came from. */
  storedHistory: StoredHistory;
  organizationId: SafeId<"organization">;
  /** The turn's admission: every model request of the turn carries it. */
  modelAdmission: ModelDispatchAdmission;
  promptCacheKey: string;
  /**
   * Stamps server-held facts onto the answer's passage citations before the
   * turn is stored or shown (`ChatPassageStamper`): the court's paragraph
   * number, a verified matter-document passage. Without one, a number the
   * model wrote is still dropped.
   */
  passageStamper?: ChatPassageStamper | undefined;
  /**
   * Checks the finished answer's quotations against the decisions it cites,
   * before the turn is stored or its end is shown, so the live answer and
   * every reload carry the same result. Without one, the renderer checks.
   */
  answerQuoteChecker?: AnswerQuoteChecker | undefined;
  usedSkillIds?: ReadonlySet<SafeId<"agentSkill">> | undefined;
  /** The earlier version the answer went by, asked once all reads have run. */
  versionMetadata?:
    (() => Pick<ChatMessageMetadata, "answeredFromVersion">) | undefined;
  /** Resolve changes once all of the answer's skill loads have run. */
  readSkillLawNotices?:
    | (() => Promise<NonNullable<ChatMessageMetadata["skillLawNotices"]>>)
    | undefined;
  resolveAssistantTextRefs?: ((text: string) => string) | undefined;
  resolveAssistantToolInputRefs?: AssistantToolInputRefResolver | undefined;
  resolveAssistantToolOutputRefs?: AssistantToolOutputRefResolver | undefined;
  resolveAssistantValueRefs?: AssistantValueRefResolver | undefined;
  /** The turn's run: it owns the abort, the stop and the settlement. */
  run: ChatTurnRun;
  safeDb: SafeDb;
  /** The prompt's cacheable layers, sent verbatim. */
  systemSafe: ChatSafePromptLayers;
  systemUntrusted: ChatUntrustedPromptSuffix;
  /**
   * The org's accessible workspace ids, for the model-ingress guard: the
   * exact tenant set whose raw ids must never reach the provider (only chat
   * refs may). Already loaded on every send, so membership checks are free.
   */
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  /**
   * The matters the prompt is about (`ChatSystemPromptParts`), whose ids a run
   * on the member's computer is told. A cloud turn is told none.
   */
  scopedMatterIds: readonly SafeId<"workspace">[];
  thirdPartyBoundary: ChatThirdPartyBoundary;
  threadId: SafeId<"chatThread">;
  /**
   * Every tool call id the thread already holds, the turns outside `messages`
   * included, so no call of this run reuses one.
   */
  threadToolCallIds: readonly string[];
  /** The calls the request allows whose window showed what was kept for them
   *  (`shownCallInputs`), by their id; absent when none did. */
  shownCallInputs: readonly string[] | undefined;
  /** What the turn's model may call. */
  offer: ChatTurnOffer;
  /**
   * The caps the turn runs under. `CHAT_TURN_BUDGET` for every chat turn;
   * a test harness narrows it to reach a cap in a few steps.
   */
  turnBudget?: ChatTurnBudget | undefined;
  userId: SafeId<"user">;
  /** What authorized the request this turn answers; its response ends with
   *  it, while the turn runs on for the thread's other viewers. */
  viewer: SseStreamBinding;
  workspaceId: SafeId<"workspace"> | null;
};

const CHAT_TURN_REFUSED = failureSink({
  event: "chat.turn_refused",
  expected: [],
});

/**
 * A pre-stream rejection retains its settlement code alongside its HTTP body.
 * A 500 is built from its cause, which the request records.
 */
export class ChatTurnFailureResponse extends Response {
  readonly failureCode: ChatTurnFailureCode;
  readonly retryable: boolean;

  constructor({
    cause,
    failureCode,
    payload,
    status,
  }: {
    cause?: unknown;
    failureCode: ChatTurnFailureCode;
    payload: { code?: string; message: string };
    status: 422 | 500;
  }) {
    super(JSON.stringify(payload), {
      headers: { "Content-Type": "application/json" },
      status,
    });
    observeServerError(status, { sink: CHAT_TURN_REFUSED, cause });
    this.failureCode = failureCode;
    this.retryable = status >= 500;
  }
}

export const prepareResumeForThirdParty = async ({
  boundary,
  messages,
  resume,
  tools,
}: {
  boundary: ChatThirdPartyBoundary;
  /** The history that holds the calls `resume` answers. */
  messages: readonly ChatMessage[];
  resume: RunAgentResumeItem[] | undefined;
  tools: ChatToolMap;
}): Promise<
  Result<RunAgentResumeItem[] | undefined, AnonymizationRefusalError>
> => {
  if (resume === undefined || boundary.type === "raw") {
    return Result.ok(resume);
  }

  const calls = messages.flatMap(({ parts }) => answerableToolCalls(parts));
  const payloads = await prepareValuesForThirdParty({
    boundary,
    values: resume.map((item) => {
      const value: unknown = item.payload;
      return {
        places: declaredPlacesOf(
          interruptAnswerSchemaOf({
            calls,
            item,
            outputSchemaOf: (name) =>
              declaredSchemasOf(tools[name]).outputSchema,
          }),
        ),
        value,
      };
    }),
  });
  return payloads.map((prepared) =>
    resume.map((item, index) =>
      item.payload === undefined
        ? item
        : { ...item, payload: prepared.at(index) },
    ),
  );
};

export type StreamChatOutcome =
  | { type: "streaming"; response: Response }
  | { type: "refused"; response: ChatTurnFailureResponse };

type ObserveChatOutputStagesOptions = {
  source: AsyncIterable<StreamChunk>;
  startedAt: number;
  getSettlementOutcome: () =>
    StreamChatFinishEvent["outcome"]["type"] | undefined;
  now?: () => number;
  emitStage?: typeof emitRequestStage;
};

type SettlementOutcomeKind = StreamChatFinishEvent["outcome"]["type"];
type RequestStageOutcome = Parameters<typeof emitRequestStage>[0]["outcome"];

const SETTLEMENT_STAGE_OUTCOME = {
  "awaiting-user": "completed",
  completed: "completed",
  cancelled: "cancelled",
  failed: "failed",
  interrupted: "cancelled",
  // The run ended as designed, on its budget.
  paused: "completed",
} as const satisfies Record<SettlementOutcomeKind, RequestStageOutcome>;

type OutputGeneratorPosition =
  { type: "running" } | { type: "suspended" } | { type: "completed" };

const UNFINISHED_GENERATOR_STAGE_OUTCOME = {
  running: "failed",
  suspended: "cancelled",
} as const satisfies Record<
  Exclude<OutputGeneratorPosition["type"], "completed">,
  RequestStageOutcome
>;

export const observeChatOutputStages = async function* ({
  source,
  startedAt,
  getSettlementOutcome,
  now = () => performance.now(),
  emitStage = emitRequestStage,
}: ObserveChatOutputStagesOptions) {
  let firstTokenAt: number | undefined;
  let position: OutputGeneratorPosition = { type: "running" };
  try {
    for await (const chunk of source) {
      if (firstTokenAt === undefined && chunkCarriesAnswer(chunk)) {
        firstTokenAt = now();
        emitStage({
          route: "/v1/chat/:threadId/messages",
          stage: "provider_first_token",
          durationMs: firstTokenAt - startedAt,
          outcome: "completed",
        });
      }
      position = { type: "suspended" };
      yield chunk;
      position = { type: "running" };
    }
    position = { type: "completed" };
  } finally {
    const settlementOutcome = getSettlementOutcome();
    let outcome: RequestStageOutcome;
    if (position.type === "completed") {
      outcome =
        settlementOutcome === undefined
          ? "failed"
          : SETTLEMENT_STAGE_OUTCOME[settlementOutcome];
    } else {
      outcome = UNFINISHED_GENERATOR_STAGE_OUTCOME[position.type];
    }
    emitStage({
      route: "/v1/chat/:threadId/messages",
      stage: "stream_finish",
      durationMs: now() - startedAt,
      outcome,
    });
  }
};

/** What a turn on stella's models dispatches to, and settles against. */
type CloudAnswer = {
  models: ChatCloudModels;
  /** The selection the primary model was resolved from; undefined is the
   *  chat default. */
  modelId: string | undefined;
  primaryModel: ResolvedTanStackTextModel;
  reasoningEffort: ReasoningEffort | undefined;
  /** Budget lane the preflight resolved for this turn. */
  usageLane: UsageEventLane;
};

/** What produces the turn's answer, resolved before its stream opens. */
type ChatAnswerSource =
  | { type: "computer"; run: LocalChatRun }
  | {
      type: "consult";
      /** Absent when every participant answers on a computer. */
      cloud: CloudAnswer | undefined;
      participants: ChatConsultParticipants;
      plan: ChatConsultPlan;
    }
  | {
      type: "model";
      cloud: CloudAnswer;
      fallbackModel: ResolvedTanStackTextModel | null;
      runMode: ChatRunMode | undefined;
      sandboxRun: StellaSandboxRunInput | undefined;
    };

type StreamChatRefusal = Extract<StreamChatOutcome, { type: "refused" }>;

type ResolveAnswerSourceOptions = Pick<
  StreamChatProps,
  | "modelAdmission"
  | "organizationId"
  | "place"
  | "run"
  | "safeDb"
  | "thirdPartyBoundary"
  | "threadId"
  | "userId"
  | "workspaceId"
> & {
  /** Why a model cannot read what the turn sends it, if it cannot. */
  modelRefusal: (model: ResolvedTanStackTextModel) => StreamChatRefusal | null;
  /** The model a continuation's answer started on, or the turn's own. */
  selectTurnModel: (
    place: Extract<ChatStreamPlace, { type: "cloud" }>,
  ) => ReturnType<typeof resolveChatTurnModel>;
};

type ResolvedAnswerSource =
  { type: "ok"; source: ChatAnswerSource } | StreamChatRefusal;

const resolveAnswerSource = async ({
  modelRefusal,
  selectTurnModel,
  ...turn
}: ResolveAnswerSourceOptions): Promise<ResolvedAnswerSource> => {
  const { modelAdmission, organizationId, place, run, threadId } = turn;
  switch (place.type) {
    // The cloud model's input limits do not bind a harness on a computer.
    case "computer":
      return { type: "ok", source: { type: "computer", run: place.run } };
    case "local_consult": {
      const consult = await resolveConsultPlan({
        ...turn,
        cloud: undefined,
        consult: { asked: place.consult, participants: place.participants },
        sandboxRequested: false,
      });
      return consult.type === "refused"
        ? consult
        : {
            type: "ok",
            source: {
              type: "consult",
              cloud: undefined,
              participants: place.participants,
              plan: consult.plan,
            },
          };
    }
    case "cloud":
      break;
    default:
      place satisfies never;
      return panic("Unhandled chat stream place");
  }

  const { models, usageLane } = place;
  const { managedAIResidency, orgAIConfig } = models;
  const { fallbackPolicy, modelId, reasoningEffort } = selectTurnModel(place);
  const primaryModel = await resolveRunModel({
    abortSignal: undefined,
    generation: undefined,
    analytics: createChatAttemptAnalytics({
      feature: "chat.stream",
      modelTask: "chat",
      modelTier: modelAdmission.modelTier,
      organizationId,
      orgAIConfig,
      safeDb: turn.safeDb,
      // The model this request resolves; it reports no usage.
      selectedModelId: modelId,
      usageLane,
      threadId,
      userId: turn.userId,
      workspaceId: turn.workspaceId,
    }),
    resolve: async () =>
      await resolveTanStackTextModel({
        userId: modelAdmission.userId,
        dataClass: "customer",
        modelId,
        organizationId,
        admission: modelAdmission,
        orgAIConfig,
        managedAIResidency,
        reasoningEffort,
        task: "chat",
      }),
  });
  run.attributeProvider(primaryModel.provider);
  const refusal = modelRefusal(primaryModel);
  if (refusal !== null) {
    return refusal;
  }
  const cloud = {
    models,
    modelId,
    primaryModel,
    reasoningEffort,
    usageLane,
  };
  if (place.consult !== undefined) {
    const consult = await resolveConsultPlan({
      ...turn,
      cloud: { managedAIResidency, orgAIConfig, primaryModel },
      consult: place.consult,
      sandboxRequested: place.sandboxRun !== undefined,
    });
    return consult.type === "refused"
      ? consult
      : {
          type: "ok",
          source: {
            type: "consult",
            cloud,
            participants: place.consult.participants,
            plan: consult.plan,
          },
        };
  }

  const fallback =
    fallbackPolicy === "automatic"
      ? await resolveFallbackTextModel({
          organizationId,
          modelAdmission,
          orgAIConfig,
          managedAIResidency,
          primaryModel,
          threadId,
        })
      : ({ status: "none" } as const);
  return {
    type: "ok",
    source: {
      type: "model",
      cloud,
      // Drop a fallback that would crash on a document the primary accepted,
      // or that cannot carry this turn's tools; a failover must not resurrect
      // a capability mismatch the primary already cleared.
      fallbackModel:
        fallback.status === "resolved" && modelRefusal(fallback.model) === null
          ? fallback.model
          : null,
      runMode: place.runMode,
      sandboxRun: place.sandboxRun,
    },
  };
};

const resolveConsultPlan = async ({
  cloud,
  consult: { asked, participants },
  modelAdmission,
  organizationId,
  safeDb,
  sandboxRequested,
  thirdPartyBoundary,
}: Pick<
  ResolveAnswerSourceOptions,
  "modelAdmission" | "organizationId" | "safeDb" | "thirdPartyBoundary"
> & {
  cloud: Parameters<typeof resolveChatConsultPlan>[0]["cloud"];
  consult: {
    participants: ChatConsultParticipants;
    asked: ChatConsultRequest;
  };
  sandboxRequested: boolean;
}): Promise<{ type: "ok"; plan: ChatConsultPlan } | StreamChatRefusal> => {
  const planResult = await resolveChatConsultPlan({
    consult: asked,
    isLocalRunRequested: sandboxRequested,
    thirdPartyBoundary,
    admission: modelAdmission,
    cloud,
    modelTier: modelAdmission.modelTier,
    organizationId,
    safeDb,
    localAgentsEnabled: participants.localAgentsEnabled,
    readDesktopAIActionPolicy: participants.readDesktopAIActionPolicy,
  });
  if (Result.isError(planResult)) {
    return {
      type: "refused",
      response: new ChatTurnFailureResponse({
        failureCode: "unsupported-input",
        payload: {
          code: planResult.error.code,
          message: planResult.error.message,
        },
        status: 422,
      }),
    };
  }
  return { type: "ok", plan: planResult.value };
};

const cloudModelInputRefusal = ({
  model,
  modelRejectsImages,
  modelRejectsAnyDocument,
  modelRejectsStreamingTools,
}: {
  model: ResolvedTanStackTextModel;
  modelRejectsImages: (model: ResolvedTanStackTextModel) => boolean;
  modelRejectsAnyDocument: (model: ResolvedTanStackTextModel) => boolean;
  modelRejectsStreamingTools: (model: ResolvedTanStackTextModel) => boolean;
}): StreamChatRefusal | null => {
  if (modelRejectsImages(model)) {
    return {
      type: "refused",
      response: new ChatTurnFailureResponse({
        failureCode: "unsupported-input",
        payload: {
          code: IMAGE_INPUT_UNSUPPORTED_CODE,
          message: imageInputUnsupportedError().message,
        },
        status: 422,
      }),
    };
  }
  if (modelRejectsAnyDocument(model)) {
    // A plain 422, NOT a third-party-boundary refusal: that code is the sole
    // trigger for the "send without anonymization" retry, which cannot fix a
    // model that simply cannot read the attachment's format.
    return {
      type: "refused",
      response: new ChatTurnFailureResponse({
        failureCode: "unsupported-input",
        payload: {
          code: CHAT_INPUT_REFUSAL_CODE.documentUnsupported,
          message:
            "This model cannot read one of the attached documents. Remove the attachment or switch to a model that supports it.",
        },
        status: 422,
      }),
    };
  }
  if (modelRejectsStreamingTools(model)) {
    return {
      type: "refused",
      response: new ChatTurnFailureResponse({
        failureCode: "unsupported-input",
        payload: {
          code: CHAT_INPUT_REFUSAL_CODE.toolsUnsupported,
          message:
            "This model cannot use tools while streaming, so it cannot answer chat questions about your matter. Switch to a model that supports tool use.",
        },
        status: 422,
      }),
    };
  }
  return null;
};

export const streamChat = async ({
  visualOrigin,
  place,
  latestMessageId,
  runId,
  parentRunId,
  resume,
  messages,
  contextNotice: preflightContextNotice,
  owningAssistantMessageId,
  onFinish,
  offer,
  onRelease,
  organizationId,
  modelAdmission,
  promptCacheKey,
  passageStamper = knownDecisionPassageStamper(NO_DECISION_PASSAGE_NUMBERS),
  answerQuoteChecker = NO_ANSWER_QUOTE_CHECKER,
  usedSkillIds,
  versionMetadata,
  readSkillLawNotices,
  resolveAssistantTextRefs,
  resolveAssistantToolInputRefs,
  resolveAssistantToolOutputRefs,
  resolveAssistantValueRefs,
  run,
  safeDb,
  scopedMatterIds,
  shownCallInputs,
  storedHistory,
  systemSafe,
  systemUntrusted,
  tenantWorkspaceIds,
  thirdPartyBoundary,
  threadId,
  threadToolCallIds,
  turnBudget: turnBudgetCaps,
  userId,
  viewer,
  workspaceId,
}: StreamChatProps): Promise<StreamChatOutcome> => {
  const admittedAt = performance.now();
  const browserTool =
    offer.subagents.get(BROWSE_WEB_TOOL_NAME)?.[BROWSER_CONTROL_TOOL_NAME];
  const agentBoundaryError = resolveAgentRunBoundaryError({
    boundary: thirdPartyBoundary,
    ...agentRunOf(place),
  });
  if (agentBoundaryError !== null) {
    return {
      type: "refused",
      response: thirdPartyBoundaryRefusalResponse(agentBoundaryError),
    };
  }
  const systemSafeText = chatSafePromptText(systemSafe);
  reserveThirdPartyBoundarySourcePlaceholders({
    boundary: thirdPartyBoundary,
    messages,
    resume,
    texts: [systemSafeText, systemUntrusted],
    tools: [
      offer.tools,
      offer.connectors?.tools,
      { [BROWSER_CONTROL_TOOL_NAME]: browserTool },
    ],
  });
  const preparedUntrusted = await prepareTextForThirdParty({
    boundary: thirdPartyBoundary,
    text: systemUntrusted,
  });
  if (Result.isError(preparedUntrusted)) {
    return {
      type: "refused",
      response: thirdPartyBoundaryRefusalResponse(preparedUntrusted.error),
    };
  }
  const system =
    preparedUntrusted.value.length > 0
      ? `${systemSafeText}${preparedUntrusted.value.startsWith("\n") ? "" : "\n\n"}${preparedUntrusted.value}`
      : systemSafeText;
  const withheldMatterIds = matterIdsWithheldFrom(
    place.type === "computer"
      ? { type: "local_run", scopedMatterIds }
      : { type: "cloud" },
    tenantWorkspaceIds,
  );
  // The system prompt is entirely server-built; a withheld matter id in it
  // is a Stella bug (matter scope, active-file, and connected-matter
  // sections speak in chat refs, or to a run on the computer in the ids of
  // those same matters), so this fails closed.
  const guardedSystem = guardModelSystemPrompt({
    system,
    workspaceIds: withheldMatterIds,
  });

  const turnHistory = await prepareTurnHistory({
    boundary: thirdPartyBoundary,
    continuedMessageId: owningAssistantMessageId,
    messages,
    tools: { ...offer.tools, [BROWSER_CONTROL_TOOL_NAME]: browserTool },
    withheldMatterIds,
  });
  if (Result.isError(turnHistory)) {
    return {
      type: "refused",
      response: thirdPartyBoundaryRefusalResponse(turnHistory.error),
    };
  }
  const preparedMessageList = turnHistory.value.forProvider;
  const preparedResumeResult = await prepareResumeForThirdParty({
    boundary: thirdPartyBoundary,
    messages,
    resume,
    tools: { ...offer.tools, [BROWSER_CONTROL_TOOL_NAME]: browserTool },
  });
  if (Result.isError(preparedResumeResult)) {
    return {
      type: "refused",
      response: thirdPartyBoundaryRefusalResponse(preparedResumeResult.error),
    };
  }
  const preparedResume = preparedResumeResult.value;
  const browseTurn = await prepareBrowseTurn({
    boundary: thirdPartyBoundary,
    browserTool,
    messages,
    workspaceIds: tenantWorkspaceIds,
  });
  if (Result.isError(browseTurn)) {
    return {
      type: "refused",
      response: thirdPartyBoundaryRefusalResponse(browseTurn.error),
    };
  }
  const providerMessageList = withSuspendedBrowseRuns(
    preparedMessageList,
    browseTurn.value.history,
  );

  const turnToolCount = Object.keys(offer.callable()).length;
  // Provider adapters accept different document formats: the Mistral adapter
  // takes a PDF `document` part (via `document_url`) but throws on a textual
  // one, and no adapter accepts a raw docx. A document attachment reaches the
  // model as a `document` part, and `resolveEffectiveChatModelId` selects the
  // chat model without gating by modality, so reject here — before dispatch —
  // any document whose format the model cannot ingest, rather than let the
  // adapter crash the stream.
  const documentAttachmentMimeTypes = preparedMessageList.flatMap((message) =>
    message.parts.filter(isChatDocumentPart).map(getChatAttachmentMimeType),
  );
  const modelRejectsAnyDocument = (model: ResolvedTanStackTextModel): boolean =>
    documentAttachmentMimeTypes.some(
      (mimeType) => !modelAcceptsDocumentAttachment({ model, mimeType }),
    );
  const hasImageAttachments = preparedMessageList.some((message) =>
    message.parts.some((part) => part.type === "image"),
  );
  const modelRejectsImages = (model: ResolvedTanStackTextModel): boolean =>
    hasImageAttachments && modelImageInputCapability(model) === "unsupported";
  const modelRejectsStreamingTools = (
    model: ResolvedTanStackTextModel,
  ): boolean =>
    chatTurnRejectsStreamingTools({ model, toolCount: turnToolCount });

  const resolvedSource = await resolveAnswerSource({
    modelAdmission,
    modelRefusal: (model) =>
      cloudModelInputRefusal({
        model,
        modelRejectsImages,
        modelRejectsAnyDocument,
        modelRejectsStreamingTools,
      }),
    organizationId,
    place,
    run,
    safeDb,
    selectTurnModel: ({ modelId, models, reasoningEffort }) =>
      resolveChatTurnModel({
        messages,
        owningAssistantMessageId,
        requestedModelId: modelId,
        requestedReasoningEffort: reasoningEffort,
        canServe: (candidate) =>
          Result.isOk(
            validateTanStackDevModelOverride(candidate, models.orgAIConfig),
          ),
      }),
    thirdPartyBoundary,
    threadId,
    userId,
    workspaceId,
  });
  if (resolvedSource.type === "refused") {
    return resolvedSource;
  }
  const { source: answerSource } = resolvedSource;

  // Tool schemas are mostly server-built but may include org-configured
  // external MCP tool descriptions, so a hit here is telemetry, not a
  // turn-killing panic (the guard only panics for the system prompt).
  const modelTools = guardModelToolSchemas({
    tools: chatToolMapToArray(
      prepareToolsForThirdParty({
        boundary: thirdPartyBoundary,
        tools: offer.tools,
      }),
    ),
    workspaceIds: tenantWorkspaceIds,
  });

  const waitingInputs = createWaitingCallInputs({
    execution: run.execution,
    organizationId,
    safeDb,
    shown: new Set<string>(shownCallInputs),
    threadId,
  });
  const preparedConnectors = await prepareConnectorToolSource({
    boundary: thirdPartyBoundary,
    source: offer.connectors?.source,
    waitingInputs,
  });
  if (Result.isError(preparedConnectors)) {
    return {
      type: "refused",
      response: thirdPartyBoundaryRefusalResponse(preparedConnectors.error),
    };
  }
  const { calls: connectorCalls, source: connectorToolSource } =
    preparedConnectors.value;

  const { deadlineSignal } = run.control;
  const restorationPairs: ChatAnonRestoration[] = [];
  // Set before the turn by the send path's compaction, or during it by a
  // step's own; the answer carries whichever it has. A run on a computer
  // decides by its session whether the first one holds.
  const historyNotice = preflightContextNotice ?? null;
  const contextNotice = createContextNoticeStamp(
    answerSource.type === "computer" ? null : historyNotice,
  );

  // One budget for the turn: what its stored message already spent, and what
  // every attempt of this request adds.
  const turnBudget = createChatTurnBudget({
    budget: turnBudgetCaps,
    owningMessage:
      owningAssistantMessageId === undefined
        ? undefined
        : messages.find(({ id }) => id === owningAssistantMessageId),
  });

  const cloud =
    answerSource.type === "computer" ? undefined : answerSource.cloud;
  const turnModelOf = (model: ResolvedTanStackTextModel): ChatTurnModel => ({
    provider: model.provider,
    model: model.modelId,
    ...(cloud?.reasoningEffort !== undefined && {
      reasoningEffort: cloud.reasoningEffort,
    }),
  });
  let servedTurnModel =
    cloud === undefined ? undefined : turnModelOf(cloud.primaryModel);
  const reasoningStamp = createAnswerReasoningStamp(messages);
  const attemptsOver = (history: readonly ChatMessage[]) =>
    runChatAttempts({
      abortController: run.control.providerAbortController,
      handOverSignal: run.control.handOverSignal,
      abortSignal:
        run.control.admissionSignal === undefined
          ? deadlineSignal
          : AbortSignal.any([deadlineSignal, run.control.admissionSignal]),
      onAttemptStarted: contextNotice.beginAttempt,
      onContextNotice: contextNotice.record,
      historyNotice,
      onModelDispatched: (model) => {
        servedTurnModel = turnModelOf(model);
        reasoningStamp.answerWith(model);
      },
      source: answerSource,
      externalMcpToolSource: connectorToolSource,
      organizationId,
      modelAdmission,
      promptCacheKey,
      chatTurnId: run.execution.id,
      runId,
      parentRunId,
      resume: preparedResume,
      browse: browseTurn.value.turn,
      safeDb,
      scopedMatterIds,
      surfaces: {
        // The provider's copy only: persistence keeps the stored parts.
        messages: guardProviderHistory({
          messages: history,
          workspaceIds: withheldMatterIds,
        }),
        system: guardedSystem,
        systemLayers: systemSafe,
        tenantWorkspaceIds: withheldMatterIds,
        tools: modelTools,
      },
      thirdPartyBoundary,
      threadId,
      // One ledger for the run: every request of it, a fallback's included.
      toolCallIds: new ToolCallIdLedger(threadToolCallIds),
      turnBudget,
      userId,
      workspaceId,
    });
  // A draft `create-document` returned is checked on the turn's own model
  // before the model answers. Cloud turns only: a computer's harness, a
  // sandbox, and an all-local consult run on their own models.
  const checkDrafts =
    cloud !== undefined &&
    !(answerSource.type === "model" && answerSource.sandboxRun)
      ? createDraftVerifierGenerate({
          model: cloud.primaryModel,
          admission: modelAdmission,
          analytics: createChatAttemptAnalytics({
            feature: DRAFT_VERIFICATION_FEATURE,
            modelTask: "chat",
            modelTier: modelAdmission.modelTier,
            organizationId,
            orgAIConfig: cloud.models.orgAIConfig,
            safeDb,
            selectedModelId: cloud.modelId,
            usageLane: cloud.usageLane,
            threadId,
            userId,
            workspaceId,
          }),
          turnBudget: turnBudget.childMiddleware,
          caching: resolveCaching({
            promptCachingEnabled: cloud.models.promptCachingEnabled,
            task: "chat",
            scopeKey: null,
          }),
          tenantWorkspaceIds,
        })
      : null;
  const stream = (async function* (): AsyncIterable<PublicStreamChunk> {
    // Production starts before the check: once a metered call has run, the
    // continuation can no longer return to its untouched checkpoint.
    if (!run.startContinuationProduction()) {
      return;
    }
    const committed = run.committedAnswersChunk();
    if (committed !== null) {
      yield committed;
    }
    const checked =
      checkDrafts !== null
        ? await settleDraftVerification({
            messages: providerMessageList,
            owningAssistantMessageId,
            generate: checkDrafts,
            turnSignal: run.control.providerAbortController.signal,
          })
        : { messages: providerMessageList, resultChunk: null };
    if (checked.resultChunk !== null) {
      yield checked.resultChunk;
    }
    yield* attemptsOver(checked.messages);
  })();

  const production = produceChatTurn({
    answerQuoteChecker,
    usedSkillIds,
    versionMetadata,
    readSkillLawNotices,
    answerSoFar: "none",
    contextNotice,
    passageStamper,
    dismissesAwaited: resumeDismissesAwaited(preparedResume),
    initialMessages: turnHistory.value.forRun,
    latestMessageId,
    onFinish,
    onRelease,
    organizationId,
    owningAssistantMessageId,
    resolveAssistantTextRefs,
    resolveAssistantToolInputRefs,
    resolveAssistantToolOutputRefs,
    resolveAssistantValueRefs,
    restorationPairs,
    run,
    runId,
    safeDb,
    beforeChunk: reasoningStamp.beforeChunk,
    source: keepWaitingCallInputs({
      calls: connectorCalls,
      source: stream,
      waitingInputs,
    }),
    // A turn on the member's computer (or a local consult synthesizer) was
    // answered by its local harness, not by a cloud model: it names no cloud
    // turn model and its reasoning no cloud provenance.
    stampAnswer: (message) =>
      servedTurnModel !== undefined &&
      !(
        answerSource.type === "consult" &&
        answerSource.plan.synthesizer.kind === "local"
      )
        ? reasoningStamp.stamp(
            {
              ...message,
              metadata: { ...message.metadata, turnModel: servedTurnModel },
            },
            {
              provider: servedTurnModel.provider,
              modelId: servedTurnModel.model,
            },
          )
        : message,
    storedHistory,
    thirdPartyBoundary,
    threadId,
    turnBudget,
    visualOrigin,
  });
  emitRequestStage({
    route: "/v1/chat/:threadId/messages",
    stage: "request_setup",
    durationMs: performance.now() - admittedAt,
    outcome: "completed",
  });
  return {
    type: "streaming",
    response: run.produce(production.output, production.durability, viewer),
  };
};

/** What a turn's production learns of its settlement as its output runs. */
type TurnProductionSettlement = {
  event: StreamedTurnEnd | undefined;
  /** The answer so far of a turn released to another task, to store. */
  release: PersistableChatMessage | undefined;
  source: "not-started" | "started";
  resumeSnapshot: ChatMessageMetadata["resumeSnapshot"];
  terminalChunk: StreamChunk | undefined;
  finished: Promise<unknown> | undefined;
};

type FinishedAnswerMetadataOptions = {
  answerQuoteChecker: AnswerQuoteChecker;
  event: StreamedTurnEnd;
  readSkillLawNotices: StreamChatProps["readSkillLawNotices"];
};

/** What viewers learn of an answer only once it is finished. */
const finishedAnswerMetadata = async ({
  answerQuoteChecker,
  event: { outcome, responseMessage },
  readSkillLawNotices,
}: FinishedAnswerMetadataOptions) => {
  const quoteCheck = await answerQuoteChecker(responseMessage);
  const lawRead =
    outcome.type === "completed" && readSkillLawNotices
      ? await Result.tryPromise(readSkillLawNotices)
      : undefined;
  if (lawRead?.isErr()) {
    logger.warn("chat.skill_law_notices_unavailable", { count: 1 });
  }
  const notices = lawRead?.isOk() ? lawRead.value : [];
  const { answeredFromVersion } = responseMessage.metadata;
  return {
    ...(answeredFromVersion === undefined ? {} : { answeredFromVersion }),
    ...(quoteCheck.type === "checked"
      ? { answerQuotes: quoteCheck.checks }
      : {}),
    ...(notices.length > 0 ? { skillLawNotices: notices } : {}),
  };
};

/**
 * The chunks a turn's viewers and log receive: the visible output, with the
 * answer's quote check and a cut-short outcome placed before the run's
 * terminal chunk, which goes last so every earlier chunk stays appendable
 * under the execution fence.
 *
 * @yields The turn's chunks, ending with its terminal one.
 */
async function* deliverTurnOutput({
  answerQuoteChecker,
  readSkillLawNotices,
  contextNotice,
  runId,
  settlement,
  threadId,
  timingPhase,
  visibleOutput,
}: {
  answerQuoteChecker: AnswerQuoteChecker;
  readSkillLawNotices?: StreamChatProps["readSkillLawNotices"];
  contextNotice: ContextNoticeStamp;
  runId: string;
  settlement: TurnProductionSettlement;
  threadId: SafeId<"chatThread">;
  timingPhase: { status: "running" | "settled" };
  visibleOutput: AsyncIterable<StreamChunk>;
}): AsyncGenerator<StreamChunk> {
  settlement.source = "started";
  const finalChunks: StreamChunk[] = [];
  for await (const visibleChunk of visibleOutput) {
    for (const chunk of contextNotice.stamp(visibleChunk)) {
      if (
        settlement.event !== undefined &&
        (chunk.type === EventType.RUN_FINISHED ||
          chunk.type === EventType.RUN_ERROR)
      ) {
        if (
          chunk.type === EventType.RUN_FINISHED &&
          chunk.outcome?.type === "interrupt"
        ) {
          settlement.resumeSnapshot = {
            resumeState: { threadId, runId },
            pendingInterrupts: chunk.outcome.interrupts,
          };
        }
        finalChunks.push(chunk);
        continue;
      }
      yield chunk;
    }
  }
  if (settlement.event !== undefined) {
    const { outcome, responseMessage } = settlement.event;
    const metadata = await finishedAnswerMetadata({
      answerQuoteChecker,
      event: settlement.event,
      readSkillLawNotices,
    });
    if (Object.keys(metadata).length > 0) {
      settlement.event = {
        outcome,
        responseMessage: attachTerminalTurnOutcome({
          message: toPersistableChatMessage({
            ...responseMessage,
            metadata: { ...responseMessage.metadata, ...metadata },
          }),
          turnOutcome: outcome,
        }),
      };
      yield {
        type: EventType.TEXT_MESSAGE_END,
        messageId: responseMessage.id,
        metadata,
      } as const satisfies PublicStreamChunk;
    }
  }
  const terminalEvent = settlement.event;
  if (
    terminalEvent !== undefined &&
    CUT_SHORT_OUTCOME[terminalEvent.outcome.type]
  ) {
    // A terminal outcome that differs from the provider finish belongs on
    // the live message too; otherwise only a reload sees it.
    yield {
      type: EventType.TEXT_MESSAGE_END,
      messageId: terminalEvent.responseMessage.id,
      metadata: { turnOutcome: terminalEvent.outcome },
    } as const satisfies PublicStreamChunk;
  }
  if (
    terminalEvent !== undefined &&
    CUT_SHORT_OUTCOME[terminalEvent.outcome.type]
  ) {
    // Interruption is stored as turn data, not a provider error. Close the
    // durable protocol too: EOF alone makes attached readers reconnect.
    finalChunks.splice(0, finalChunks.length, {
      type: EventType.RUN_FINISHED,
      runId,
      threadId,
      outcome: { type: "cancelled" },
      timestamp: Temporal.Now.instant().epochMilliseconds,
    });
  }
  // The visual transform can flush buffered refs after the source terminal.
  // Deliver that content before terminalizing, and identify the last terminal
  // so every earlier iteration remains appendable under the execution fence.
  settlement.terminalChunk = finalChunks.at(-1);
  for (const chunk of finalChunks) {
    if (chunk === settlement.terminalChunk) {
      timingPhase.status = "settled";
    }
    yield chunk;
  }
  if (settlement.event !== undefined) {
    timingPhase.status = "settled";
  }
}

/** What a turn's run produces: its chunks, and the log they are kept in. */
type ChatTurnProduction = {
  output: AsyncIterable<StreamChunk>;
  durability: StreamDurability;
};

type ProduceChatTurnOptions = {
  /** The run's chunks, from the model or from the member's computer. */
  source: AsyncIterable<PublicStreamChunk>;
  run: ChatTurnRun;
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  runId: string;
  threadId: SafeId<"chatThread">;
  thirdPartyBoundary: ChatThirdPartyBoundary;
  latestMessageId: string;
  /** The history the run continues, as its source received it, with every
   *  part of the message it adds to. */
  initialMessages: ChatMessage[];
  restorationPairs: ChatAnonRestoration[];
  owningAssistantMessageId: SafeId<"chatMessage"> | undefined;
  turnBudget: ChatTurnBudgetRun;
  contextNotice: ContextNoticeStamp;
  /** See `ProcessTurnForPersistenceOptions.dismissesAwaited`. */
  dismissesAwaited: boolean;
  /** See `ProcessServerChatStreamProps.answerSoFar`. */
  answerSoFar: ChatTurnAnswerSoFar;
  /** Reads the answer so far before the next chunk joins it, where a turn's
   *  answer can pass from one model to another. */
  beforeChunk?: AnswerReasoningStamp["beforeChunk"] | undefined;
  /** Names who answered the finished turn on its message. */
  stampAnswer: (
    message: StreamChatFinishEvent["responseMessage"],
  ) => StreamChatFinishEvent["responseMessage"];
  storedHistory: StoredHistory;
  visualOrigin: Pick<VisualResourceOrigin, "accepts"> | undefined;
  passageStamper: ChatPassageStamper;
  answerQuoteChecker: AnswerQuoteChecker;
  usedSkillIds?: StreamChatProps["usedSkillIds"];
  versionMetadata?: StreamChatProps["versionMetadata"];
  readSkillLawNotices?: StreamChatProps["readSkillLawNotices"];
  resolveAssistantTextRefs: ((text: string) => string) | undefined;
  resolveAssistantToolInputRefs: AssistantToolInputRefResolver | undefined;
  resolveAssistantToolOutputRefs: AssistantToolOutputRefResolver | undefined;
  resolveAssistantValueRefs: AssistantValueRefResolver | undefined;
  onFinish: StreamChatProps["onFinish"];
  onRelease: StreamChatProps["onRelease"];
};

// A handoff keeps the skill IDs for the next task. The completed message
// carries only the notices that task resolves.
const turnSettlementHandlers = ({
  contextNotice,
  settlement,
  stampAnswer,
  usedSkillIds,
  versionMetadata = () => ({}),
}: Pick<
  ProduceChatTurnOptions,
  "contextNotice" | "stampAnswer" | "usedSkillIds" | "versionMetadata"
> & {
  settlement: TurnProductionSettlement;
}): Pick<ProcessServerChatStreamProps, "onFinish" | "onRelease"> => ({
  onFinish: (event) => {
    const { pendingLawSkillIds: _pendingLawSkillIds, ...metadata } = {
      ...event.responseMessage.metadata,
      ...contextNotice.metadata(),
      ...versionMetadata(),
    };
    const finished = stampAnswer({ ...event.responseMessage, metadata });
    settlement.event = {
      outcome: event.outcome,
      responseMessage: attachTerminalTurnOutcome({
        message: toPersistableChatMessage(finished),
        turnOutcome: event.outcome,
      }),
    };
  },
  onRelease: (answer) => {
    settlement.release = toPersistableChatMessage({
      ...answer,
      metadata: {
        ...answer.metadata,
        ...contextNotice.metadata(),
        ...versionMetadata(),
        ...(usedSkillIds && usedSkillIds.size > 0
          ? { pendingLawSkillIds: [...usedSkillIds] }
          : {}),
      },
    });
  },
});

const readTurnTiming = async ({
  execution,
  safeDb,
  threadId,
}: {
  execution: ProduceChatTurnOptions["run"]["execution"];
  safeDb: ProduceChatTurnOptions["safeDb"];
  threadId: ProduceChatTurnOptions["threadId"];
}): Promise<ReadOutcome<ChatTurnTiming | null>> => {
  const timing = await readChatTurnTiming({ execution, safeDb });
  if (Result.isError(timing)) {
    observeFailure(timing.error, {
      sink: TIMING_READ_FAILURE,
      ctx: { threadId },
    });
    return readUnavailable({ kind: "thrown", error: timing.error });
  }
  return readPresent(timing.value);
};

/**
 * Turn a run's source into what the run produces: the chunks its viewers
 * see, stored in the run's log under the run's execution, with the turn
 * settled through `onFinish`, or released through `onRelease`, once the
 * source ends. The same for a turn a
 * request starts and for one a task adopts, so both store and show a turn
 * alike; only who delivers the output differs (`ChatTurnRun.produce` or
 * `ChatTurnRun.pump`).
 */
export const produceChatTurn = ({
  beforeChunk,
  usedSkillIds,
  versionMetadata,
  answerQuoteChecker,
  readSkillLawNotices,
  answerSoFar,
  contextNotice,
  passageStamper,
  dismissesAwaited,
  initialMessages: preparedMessageList,
  latestMessageId,
  onFinish,
  onRelease,
  organizationId,
  owningAssistantMessageId,
  resolveAssistantTextRefs,
  resolveAssistantToolInputRefs,
  resolveAssistantToolOutputRefs,
  resolveAssistantValueRefs,
  restorationPairs,
  run,
  runId,
  safeDb,
  source,
  stampAnswer,
  storedHistory,
  thirdPartyBoundary,
  threadId,
  turnBudget,
  visualOrigin,
}: ProduceChatTurnOptions): ChatTurnProduction => {
  const { abortController, deadlineSignal } = run.control;
  const log = createChatRunLog({
    db: async (callback) => {
      const result = await safeDb(callback);
      if (Result.isError(result)) {
        throw result.error;
      }
      return result.value;
    },
    execution: run.execution,
    organizationId,
    runId,
  });
  const settlement: TurnProductionSettlement = {
    source: "not-started",
    resumeSnapshot: undefined,
    terminalChunk: undefined,
    finished: undefined,
    event: undefined,
    release: undefined,
  };
  const persistenceVisibleStream = transformPersistenceVisibleStream({
    boundary: thirdPartyBoundary,
    initialRestorationPlaceholders:
      thirdPartyBoundary.type === "anonymized"
        ? collectInitialRestorationPlaceholders({
            latestMessageId,
            messages: preparedMessageList,
            redactionMap: thirdPartyBoundary.redactionMap,
          })
        : new Set<string>(),
    restorationPairs,
    source: projectVisualPreviewStream(source),
    stamper: passageStamper,
  });
  const timingPhase: { status: "running" | "settled" } = { status: "running" };
  const processedStream = processTurnForPersistence({
    beforeChunk,
    visualOrigin,
    // Delivery detach does not reach the producer; Stop, ownership and budgets do.
    abortSignal:
      run.control.admissionSignal === undefined
        ? abortController.signal
        : AbortSignal.any([
            abortController.signal,
            run.control.admissionSignal,
          ]),
    ...(run.control.admissionSignal === undefined
      ? {}
      : {
          runSignal: abortController.signal,
          getRestorableCheckpoint: () => run.restorableCheckpoint,
        }),
    deadlineSignal,
    dismissesAwaited,
    answerSoFar,
    flushPendingSource: persistenceVisibleStream.flushPending,
    initialMessages: preparedMessageList,
    ...turnSettlementHandlers({
      contextNotice,
      settlement,
      stampAnswer,
      usedSkillIds,
      versionMetadata,
    }),
    owningAssistantMessageId,
    restorationPairs,
    source: persistenceVisibleStream,
    turnBudget,
  });
  const handedAnswer = preparedMessageList.find(
    ({ id }) => id === owningAssistantMessageId,
  );
  const visibleOutput = transformClientVisibleStream({
    deniedApprovals: findDeniedApprovals(preparedMessageList),
    continuedAnswer: answerSoFar === "released" ? handedAnswer : undefined,
    resolveAssistantTextRefs,
    resolveAssistantToolInputRefs,
    resolveAssistantToolOutputRefs,
    resolveAssistantValueRefs,
    source: processedStream,
    storedHistory,
  });

  const output = deliverTurnOutput({
    answerQuoteChecker,
    readSkillLawNotices,
    contextNotice,
    runId,
    settlement,
    threadId,
    timingPhase,
    visibleOutput,
  });
  const finishSettlement = async () => {
    const { event, release } = settlement;
    if (release !== undefined) {
      settlement.finished ??= run.settleHandOver(
        async () =>
          await onRelease({
            handedAnswer,
            responseMessage: release,
          }),
      );
      await settlement.finished;
      return;
    }
    if (event === undefined) {
      settlement.finished ??= run.failProduction(settlement.source);
      await settlement.finished;
      return;
    }
    const responseMessage =
      event.outcome.type === "awaiting-user" &&
      settlement.resumeSnapshot !== undefined
        ? attachTerminalTurnOutcome({
            message: toPersistableChatMessage({
              ...event.responseMessage,
              metadata: {
                ...event.responseMessage.metadata,
                resumeSnapshot: settlement.resumeSnapshot,
              },
            }),
            turnOutcome: event.outcome,
          })
        : event.responseMessage;
    settlement.finished ??= run.settle(
      async () =>
        await onFinish({
          handedAnswer,
          outcome: event.outcome,
          responseMessage,
        }),
    );
    await settlement.finished;
  };

  const readTiming = async () =>
    await readTurnTiming({ execution: run.execution, safeDb, threadId });

  const providerWaitStartedAt = performance.now();
  const observedOutput = observeChatOutputStages({
    source: output,
    startedAt: providerWaitStartedAt,
    getSettlementOutcome: () => settlement.event?.outcome.type,
  });
  return {
    output: withChatTurnTiming({
      source: observedOutput,
      getPhase: () => timingPhase.status,
      isReleased: () => settlement.release !== undefined,
      readTiming,
    }),
    durability: createChatTurnTimingDurability({
      log,
      getTerminal: () =>
        settlement.event === undefined || settlement.terminalChunk === undefined
          ? undefined
          : {
              chunk: settlement.terminalChunk,
              messageId: settlement.event.responseMessage.id,
            },
      getPhase: () => timingPhase.status,
      isReleased: () => settlement.release !== undefined,
      finishSettlement,
      readTiming,
    }),
  };
};

const thirdPartyBoundaryRefusalResponse = (
  error: AnonymizationRefusalError,
): ChatTurnFailureResponse =>
  new ChatTurnFailureResponse({
    cause: error,
    failureCode: error.failureCode,
    payload: anonymizationRefusalPayload(error),
    status: error.status,
  });

/** The agent run a place makes of a turn, as its boundary check reads it. */
const agentRunOf = (
  place: ChatStreamPlace,
): Pick<ResolveAgentRunBoundaryErrorInput, "runMode" | "runsOn"> => {
  switch (place.type) {
    case "computer":
      return { runMode: CHAT_RUN_MODE.agent, runsOn: "computer" };
    // Its plan refuses an anonymized consult.
    case "local_consult":
      return { runMode: undefined, runsOn: "computer" };
    case "cloud":
      return { runMode: place.runMode, runsOn: "agent_sandbox" };
    default:
      place satisfies never;
      return panic("Unhandled chat stream place");
  }
};

type ResolveAgentRunBoundaryErrorInput = {
  boundary: Pick<ChatThirdPartyBoundary, "type">;
  runMode: ChatRunMode | undefined;
  /** Where an agent turn runs: the agent sandbox, or the member's computer. */
  runsOn: "agent_sandbox" | "computer";
};

export const resolveAgentRunBoundaryError = ({
  boundary,
  runMode,
  runsOn,
}: ResolveAgentRunBoundaryErrorInput): AnonymizationRefusalError<422> | null => {
  if (
    runMode !== CHAT_RUN_MODE.agent ||
    boundary.type !== CHAT_SEND_MODE.anonymized
  ) {
    return null;
  }

  if (runsOn === "computer") {
    return refuseAnonymizedCrossing({
      message:
        "A turn on your computer cannot be sent anonymized: the agent there reads your matters as they are. Send it without anonymization, or run it on stella.",
      code: CHAT_TRANSPORT_ERROR_CODE.localRunAnonymizedRefusal,
      reason: "mode_policy",
      site: "local_run",
      status: 422,
    });
  }
  return refuseAnonymizedCrossing({
    message:
      "Agent sandbox access is not available in anonymized mode because its MCP tools can return raw workspace data.",
    code: CHAT_TRANSPORT_ERROR_CODE.agentRunAnonymizedRefusal,
    reason: "mode_policy",
    site: "agent_run",
    status: 422,
  });
};

type ChatTurnRejectsStreamingToolsOptions = {
  model: ModelRuntimeTarget;
  toolCount: number;
};

/**
 * Whether this turn would have to offer tools on a stream its model cannot
 * carry them on. An agent turn sends its tool schemas with the streaming
 * request itself, and such a model answers with a fatal stream error.
 * Structured output has a non-streaming path the engine falls back to; a
 * tool-carrying chat stream has none, so the turn is refused rather than
 * stripped of its tools, which would leave the model answering about a
 * matter it can no longer read.
 */
export const chatTurnRejectsStreamingTools = ({
  model,
  toolCount,
}: ChatTurnRejectsStreamingToolsOptions): boolean =>
  toolCount > 0 && !modelAcceptsStreamingToolUse(model);

type ChatAttemptState = {
  emptyCompletion: ChatEmptyCompletionError | null;
  finalLoopDetection: ChatLoopDetectedError | null;
  /** The provider filtered the attempt's answer before it streamed any. */
  moderatedCompletion: ModelOutputModeratedError | null;
  /** Whether the attempt has streamed an answer (`chunkCarriesAnswer`). */
  producedAnswer: boolean;
  /** The tools whose calls the attempt started, whatever became of them. */
  startedTools: Set<string>;
};

export const createChatAttemptState = (): ChatAttemptState => ({
  emptyCompletion: null,
  finalLoopDetection: null,
  moderatedCompletion: null,
  producedAnswer: false,
  startedTools: new Set(),
});

type ChatAttemptModelInfo = Pick<
  ResolvedTanStackTextModel,
  "keySource" | "modelId" | "provider"
>;

type RecordChatAttemptFinishProps = {
  captureError?: typeof captureError | undefined;
  finishReason: string | null;
  messages: readonly ModelMessage[];
  modelInfo: ChatAttemptModelInfo;
  state: ChatAttemptState;
  threadId: SafeId<"chatThread">;
};

export const recordChatAttemptFinish = ({
  captureError: captureAttemptError = captureError,
  finishReason,
  messages,
  modelInfo,
  state,
  threadId,
}: RecordChatAttemptFinishProps): void => {
  const loopDetection = detectModelLoop(messages);
  if (shouldSurfaceFinalContentLoop(loopDetection)) {
    state.finalLoopDetection = new ChatLoopDetectedError({
      message: CHAT_LOOP_DETECTED_MESSAGE,
    });
  }

  // Emptiness is read from what the attempt streamed, never from the
  // provider's token count: a model can spend completion tokens on an answer
  // that holds nothing. A filtered finish with nothing shown is the
  // provider's decision about the content, not an empty answer: neither the
  // same request again nor the fallback model changes it. Any other finish
  // reason is left to the terminal guard, which settles the turn without
  // trying the fallback model.
  if (finishReason === "content_filter" && !state.producedAnswer) {
    state.moderatedCompletion = new ModelOutputModeratedError({
      model: modelInfo,
      finish: { finish: "content_filter" },
    });
    return;
  }
  if (finishReason !== "stop" || state.producedAnswer) {
    return;
  }

  state.emptyCompletion = new ChatEmptyCompletionError({
    message: CHAT_EMPTY_COMPLETION_MESSAGE,
  });
  captureAttemptError(
    state.emptyCompletion,
    handlerErrorContext("recordChatAttemptFinish.state_emptyCompletion", {
      modelId: modelInfo.modelId,
      provider: modelInfo.provider,
      threadId,
    }),
  );
};

type ChatAttemptTerminalError = ChatTerminalError | ModelOutputModeratedError;

const chatAttemptTerminalError = (
  state: ChatAttemptState,
): ChatAttemptTerminalError | null =>
  state.finalLoopDetection ??
  state.moderatedCompletion ??
  state.emptyCompletion;

type ShouldAttemptChatFallbackInput = {
  hasFallbackModel: boolean;
  hasNativeContinuation: boolean;
  primaryError: ChatAttemptTerminalError;
  runMode: ChatRunMode | undefined;
  startedTools: ReadonlySet<string>;
};

/**
 * A second model answers from the start of the turn, so it follows only an
 * attempt that started no call, or none but reads that need no approval.
 */
export const shouldAttemptChatFallback = ({
  hasFallbackModel,
  hasNativeContinuation,
  primaryError,
  runMode,
  startedTools,
}: ShouldAttemptChatFallbackInput): boolean =>
  runMode !== CHAT_RUN_MODE.agent &&
  !hasNativeContinuation &&
  primaryError instanceof ChatEmptyCompletionError &&
  hasFallbackModel &&
  [...startedTools].every(isUnaskedReadTool);
const projectServerToolsForProvider = ({
  provider,
  serverTools,
}: {
  provider: string;
  serverTools: readonly AnyServerTool[];
}): AnyServerTool[] => {
  const projectionOptions = providerSafeJsonSchemaOptionsForTanStackProvider(
    provider,
    "tool",
  );
  const projectedTools: AnyServerTool[] = [];
  for (const tool of serverTools) {
    const projectedTool = { ...tool };
    if (tool.inputSchema !== undefined) {
      const inputSchema = projectSchemaInputJsonSchema(
        tool.inputSchema,
        projectionOptions,
      );
      if (inputSchema !== undefined) {
        projectedTool.inputSchema = inputSchema;
      }
    }
    if (tool.outputSchema !== undefined) {
      const outputSchema = projectSchemaInputJsonSchema(
        tool.outputSchema,
        projectionOptions,
      );
      if (outputSchema !== undefined) {
        projectedTool.outputSchema = outputSchema;
      }
    }
    projectedTools.push(projectedTool);
  }
  return projectedTools;
};

type PrepareConnectorToolSourceOptions = {
  boundary: ChatThirdPartyBoundary;
  source: StellaMcpToolSource | undefined;
  waitingInputs: WaitingCallInputs;
};

/** The connectors' tools of a turn, and how its boundary has them called. */
type PreparedConnectorToolSource = {
  calls: ReadonlyMap<string, ConnectorCall>;
  source: StellaMcpToolSource | undefined;
};

/** The connectors' tools a turn offers, prepared for its boundary. */
const prepareConnectorToolSource = async ({
  boundary,
  source,
  waitingInputs,
}: PrepareConnectorToolSourceOptions): Promise<
  Result<PreparedConnectorToolSource, AnonymizationRefusalError>
> =>
  source === undefined
    ? Result.ok({ calls: new Map(), source })
    : await prepareMcpToolSourceForThirdParty({
        boundary,
        source,
        waitingInputs,
      });

type RunFinishedChunk = Extract<StreamChunk, { type: "RUN_FINISHED" }>;

/** Keeps what the calls `chunk` leaves waiting will send, and nothing of the
 *  calls it asks no more. */
const keepInputsOf = async ({
  calls,
  chunk,
  waitingInputs,
}: {
  calls: ReadonlyMap<string, ConnectorCall>;
  chunk: RunFinishedChunk;
  waitingInputs: WaitingCallInputs;
}): Promise<
  Result<
    "ended" | "kept",
    AnonymizationRefusalError | ChatToolError | SafeDbError
  >
> => {
  const interrupts =
    chunk.outcome?.type === "interrupt" ? chunk.outcome.interrupts : [];
  const prepared = interrupts.flatMap(({ metadata, toolCallId }) => {
    const input: unknown = metadata?.["input"];
    const toolName: unknown = metadata?.["toolName"];
    const call =
      metadata?.["kind"] === "approval" && typeof toolName === "string"
        ? calls.get(toolName)
        : undefined;
    return call === undefined || toolCallId === undefined
      ? []
      : [{ call, input, toolCallId }];
  });
  const waiting: WaitingCallInput[] = [];
  const sent = await Promise.all(
    prepared.map(async ({ call, input, toolCallId }) =>
      (await call.sentInput(input)).map((sentInput) => ({
        input: sentInput,
        sourceKey: call.account.sourceKey,
        toolCallId,
      })),
    ),
  );
  for (const read of sent) {
    if (Result.isError(read)) {
      return Result.err(read.error);
    }
    waiting.push(read.value);
  }
  const keptAnew = new Set(waiting.map(({ toolCallId }) => toolCallId));
  const asBefore = interrupts.flatMap(({ toolCallId }) =>
    toolCallId === undefined || keptAnew.has(toolCallId)
      ? []
      : [{ toolCallId }],
  );
  return await waitingInputs.replace([...waiting, ...asBefore]);
};

/**
 * Keeps what each waiting call to a connected service will send before the
 * member is asked: the approval window reads it, and the allowed call sends
 * it. Whatever the turn asks next replaces what waited. Reads the run before
 * its restoration, where the arguments are the model's own. A turn that ended meanwhile keeps nothing, and its run then
 * settles as that end. An allowed call that was not made says so in its
 * result (`EndedApprovedCallOutput`).
 */
const keepWaitingCallInputs = async function* ({
  calls,
  source,
  waitingInputs,
}: {
  calls: ReadonlyMap<string, ConnectorCall>;
  source: AsyncIterable<StreamChunk>;
  waitingInputs: WaitingCallInputs;
}): AsyncIterable<StreamChunk> {
  for await (const chunk of source) {
    if (
      chunk.type === EventType.RUN_FINISHED &&
      chunk.outcome?.type === "interrupt"
    ) {
      const kept = await keepInputsOf({ calls, chunk, waitingInputs });
      if (Result.isError(kept)) {
        // A stream reports its failure by the error it throws.
        const { error } = kept;
        throw error;
      }
    }
    if (chunk.type !== EventType.TOOL_CALL_RESULT) {
      yield chunk;
      continue;
    }
    const ending = waitingInputs.endings.get(chunk.toolCallId);
    yield ending === undefined
      ? chunk
      : { ...chunk, content: JSON.stringify(ending) };
  }
};

/**
 * The org's MCP connectors serve their tool schemas lazily, so the guard has
 * to sit outside the provider projection, which rewrites what `tools()`
 * returns: the guard must see what the model finally gets. Returning the
 * branded type keeps an unwrapped source from reaching
 * `chat({ mcp: { clients } })`. The source is already prepared for the turn's
 * boundary (`prepareConnectorToolSource`).
 */
const guardedMcpClients = ({
  provider,
  source,
  tenantWorkspaceIds,
}: {
  provider: string;
  source: StellaMcpToolSource;
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
}): GuardedMcpToolSource[] => [
  guardMcpToolSource({
    source: projectMcpToolSourceSchemasForProvider({ provider, source }),
    workspaceIds: tenantWorkspaceIds,
  }),
];

const projectMcpToolSourceSchemasForProvider = ({
  provider,
  source,
}: {
  provider: string;
  source: StellaMcpToolSource;
}): StellaMcpToolSource => ({
  accounts: source.accounts,
  close: source.close,
  tools: async (options) =>
    projectServerToolsForProvider({
      provider,
      serverTools: await source.tools(options),
    }),
});

type ResolveFallbackTextModelProps = {
  organizationId: SafeId<"organization">;
  modelAdmission: ModelDispatchAdmission;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  primaryModel: ResolvedTanStackTextModel;
  threadId: SafeId<"chatThread">;
};

type FallbackTextModelOutcome =
  | { status: "resolved"; model: ResolvedTanStackTextModel }
  | { status: "same-as-primary" }
  | { status: "failed" };

const resolveFallbackTextModel = async ({
  organizationId,
  modelAdmission,
  orgAIConfig,
  managedAIResidency,
  primaryModel,
  threadId,
}: ResolveFallbackTextModelProps): Promise<FallbackTextModelOutcome> => {
  try {
    const fallbackModel = await resolveTanStackTextModel({
      userId: modelAdmission.userId,
      dataClass: "customer",
      organizationId,
      admission: modelAdmission,
      orgAIConfig,
      managedAIResidency,
      task: "reasoning",
    });
    if (
      fallbackModel.provider === primaryModel.provider &&
      fallbackModel.modelId === primaryModel.modelId
    ) {
      return { status: "same-as-primary" };
    }
    return { status: "resolved", model: fallbackModel };
  } catch (error) {
    captureError(
      error,
      handlerErrorContext("chat.resolveFallbackTextModel", {
        feature: "chat.stream_fallback_resolution",
        threadId,
      }),
    );
    return { status: "failed" };
  }
};

type CreateChatAttemptAnalyticsProps = {
  feature: string;
  modelTask: ModelTask;
  modelTier: ManagedModelTier;
  organizationId: SafeId<"organization">;
  orgAIConfig: OrgAIConfig | null;
  promptCacheSurface?: PromptCacheMetricSurface | undefined;
  safeDb: SafeDb;
  /** Explicit per-turn model selection; undefined = role default. */
  selectedModelId: string | undefined;
  /** Budget lane this turn's consumption settles against. */
  usageLane: UsageEventLane;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

const createChatAttemptAnalytics = ({
  feature,
  modelTask,
  modelTier,
  organizationId,
  orgAIConfig,
  promptCacheSurface,
  safeDb,
  selectedModelId,
  usageLane,
  threadId,
  userId,
  workspaceId,
}: CreateChatAttemptAnalyticsProps): TanStackAIAnalyticsCallbacks =>
  createTanStackAIAnalyticsCallbacks({
    dataClass: "customer",
    promptCacheSurface,
    usageMetering: {
      actionType: "chat",
      lane: usageLane,
      organizationId,
      safeDb,
      serviceTier: "standard",
      userId,
      workspaceId: workspaceId ?? noMatter("unscoped_chat"),
    },
    feature,
    modelTask,
    orgAIConfig,
    modelTier,
    properties: {
      organization_id: organizationId,
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
    },
    selectedModelId,
    sessionId: threadId,
    traceId: Bun.randomUUIDv7(),
  });

type ChatAttemptTask = Extract<ModelTask, "chat" | "reasoning">;

/**
 * Every surface this request hands to the provider, each one minted by the
 * model-ingress guard. The chat dispatch accepts only this bundle, so a
 * surface that skipped the guard — or one rebuilt after it ran — cannot reach
 * the model without failing typecheck.
 */
export type GuardedChatSurfaces = {
  /** Minted by `guardProviderHistory`: guarded, with every call answered
   *  right after its step. */
  messages: GuardedProviderHistory;
  system: GuardedSystemPrompt;
  /** The cacheable layers `system` begins with, where its cache markers go
   *  (`chat-request.ts`). */
  systemLayers: ChatSafePromptLayers;
  /**
   * The guard's own input, carried alongside its output because the surfaces
   * are not final: the runtime middleware rewrites messages and system prompt
   * mid-loop (compaction, loop recovery) and has to re-enter the guard with
   * the same tenant set, and the org's MCP source fetches schemas lazily.
   */
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  tools: GuardedToolSchemas<ChatTool[]>;
};

type RunChatAttemptsProps = {
  /** A model attempt is about to run; only the last one answers. */
  onAttemptStarted: () => void;
  /** What the answer's context left out, as the attempt learns it. */
  onContextNotice: (notice: ChatContextNotice) => void;
  /** What the turn's history left out before it began; only a local run reads it. */
  historyNotice: ChatContextNotice | null;
  onModelDispatched: (model: ResolvedTanStackTextModel) => void;
  abortController: AbortController;
  abortSignal: AbortSignal;
  /** The run's release to another task; only a local run reads it. */
  handOverSignal: AbortSignal;
  source: ChatAnswerSource;
  externalMcpToolSource: StellaMcpToolSource | undefined;
  organizationId: SafeId<"organization">;
  modelAdmission: ModelDispatchAdmission;
  promptCacheKey: string;
  /** The turn this attempt produces for. */
  chatTurnId: SafeId<"chatTurn">;
  runId: string;
  parentRunId: string | undefined;
  resume: RunAgentResumeItem[] | undefined;
  browse: BrowseWebTurn | undefined;
  safeDb: SafeDb;
  scopedMatterIds: readonly SafeId<"workspace">[];
  surfaces: GuardedChatSurfaces;
  thirdPartyBoundary: ChatThirdPartyBoundary;
  threadId: SafeId<"chatThread">;
  toolCallIds: ToolCallIdLedger;
  /** The turn's budget: every attempt of it, a fallback's included, spends it. */
  turnBudget: ChatTurnBudgetRun;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/** What a turn's `browse_web` sub-agent runs with: the browser tool the turn
 *  registered, and the runs a resume continues. */
type BrowseWebTurn = {
  browserTool: ChatTool;
  suspendedRuns: SuspendedBrowseRuns;
};

/**
 * What a browsing turn's `browse_web` child runs with, and the suspended runs
 * its history carries back (`prepareSuspendedBrowseRuns`); a turn that does
 * not browse has neither.
 */
const prepareBrowseTurn = async ({
  boundary,
  browserTool,
  messages,
  workspaceIds,
}: {
  boundary: ChatThirdPartyBoundary;
  browserTool: ChatTool | undefined;
  messages: readonly ChatMessage[];
  workspaceIds: readonly SafeId<"workspace">[];
}): Promise<
  Result<
    { history: SuspendedBrowseHistory; turn: BrowseWebTurn | undefined },
    AnonymizationRefusalError
  >
> => {
  if (browserTool === undefined) {
    return Result.ok({ history: NO_SUSPENDED_BROWSE_RUNS, turn: undefined });
  }
  const history = await prepareSuspendedBrowseRuns({
    boundary,
    browserTool,
    messages,
    workspaceIds,
  });
  return Result.isError(history)
    ? Result.err(history.error)
    : Result.ok({
        history: history.value,
        turn: { browserTool, suspendedRuns: history.value.runs },
      });
};

/** The `browse_web` sub-agent an attempt offers when its turn browses, on
 *  the attempt's admission, metering and boundary. */
const browseWebSubagents = ({
  browse,
  feature,
  managedAIResidency,
  modelAdmission,
  organizationId,
  orgAIConfig,
  safeDb,
  surfaces,
  thirdPartyBoundary,
  threadId,
  turnBudget,
  usageLane,
  userId,
  workspaceId,
}: RunChatAttemptProps) =>
  browse === undefined
    ? {}
    : {
        subagents: {
          agents: [
            createBrowseWebAgent({
              admission: modelAdmission,
              browserTool: browse.browserTool,
              feature,
              managedAIResidency,
              organizationId,
              orgAIConfig,
              safeDb,
              suspendedRuns: browse.suspendedRuns,
              tenantWorkspaceIds: surfaces.tenantWorkspaceIds,
              thirdPartyBoundary,
              threadId,
              turnBudget: turnBudget.childMiddleware,
              usageLane,
              userId,
              workspaceId,
            }),
          ],
        },
      };

/** The attempts of one kind of answer source. */
type RunSourceAttemptsProps<TType extends ChatAnswerSource["type"]> = Omit<
  RunChatAttemptsProps,
  "source"
> & { source: Extract<ChatAnswerSource, { type: TType }> };

export const runConsultChatAttempt = async function* ({
  abortController,
  abortSignal,
  modelAdmission,
  onAttemptStarted,
  onContextNotice,
  onModelDispatched,
  organizationId,
  parentRunId,
  promptCacheKey,
  runId,
  safeDb,
  scopedMatterIds,
  source: { cloud, participants, plan: consultPlan },
  surfaces,
  thirdPartyBoundary,
  threadId,
  toolCallIds,
  turnBudget,
  userId,
  workspaceId,
}: RunSourceAttemptsProps<"consult">): AsyncIterable<PublicStreamChunk> {
  const usesLocal =
    consultPlan.workers.some((worker) => worker.kind === "local") ||
    consultPlan.synthesizer.kind === "local";
  let localConsultWorkspaceIds: readonly SafeId<"workspace">[] = [];
  if (usesLocal) {
    const resolvedMatters = await readCompletionRunMatterIds({
      safeDb,
      threadId,
      workspaceId,
      scopedMatterIds,
      attachmentFileIds:
        participants.attachments === undefined
          ? []
          : participants.attachments.map((attachment) => attachment.fileId),
    });
    if (
      Result.isError(resolvedMatters) ||
      resolvedMatters.value.type === "unavailable"
    ) {
      yield {
        type: EventType.RUN_ERROR,
        code: Result.isError(resolvedMatters)
          ? CHAT_CONSULT_ERROR_CODE.providerError
          : CHAT_CONSULT_ERROR_CODE.entitlementDenied,
        message: Result.isError(resolvedMatters)
          ? "Unable to resolve matter scope for local consult."
          : "Access to the chat or its attachments ended before the run started.",
        timestamp: Temporal.Now.instant().epochMilliseconds,
      };
      return;
    }
    localConsultWorkspaceIds = resolvedMatters.value.workspaceIds;
  }
  const localDeps = usesLocal
    ? createDefaultLocalConsultDeps({
        metering: {
          organizationId,
          safeDb,
          userId,
          workspaceId: workspaceId ?? noMatter("unscoped_chat"),
          serviceTier: "standard",
          actionType: "chat",
        },
        owner: { organizationId, userId },
        ...(participants.attachments === undefined
          ? {}
          : { attachments: participants.attachments }),
        ...(localConsultWorkspaceIds.length === 0
          ? {}
          : { workspaceIds: localConsultWorkspaceIds }),
        ...(participants.toolRun === undefined
          ? {}
          : { toolRun: participants.toolRun }),
        ...(participants.recordAudit === undefined
          ? {}
          : { recordAudit: participants.recordAudit }),
      })
    : undefined;

  const workerStream = runConsultWorkers({
    plan: consultPlan,
    runId,
    history: surfaces.messages,
    abortSignal: abortController.signal,
    executeWorker:
      cloud === undefined
        ? undefined
        : createDefaultCloudConsultWorkerExecutor({
            admission: modelAdmission,
            organizationId,
            orgAIConfig: cloud.models.orgAIConfig,
            managedAIResidency: cloud.models.managedAIResidency,
            tenantWorkspaceIds: surfaces.tenantWorkspaceIds,
            thirdPartyBoundary,
            safeDb,
            userId,
            workspaceId,
            sessionId: threadId,
            traceId: Bun.randomUUIDv7(),
          }),
    localDeps,
    baseSystemChars: surfaces.system.length,
  });
  const consultOutcome = yield* workerStream;
  if (consultOutcome.outcome !== "ready_to_synthesize") {
    return;
  }

  const synthesisSystem = guardedConsultSynthesisPrompt({
    answers: consultOutcome.synthesisInstructions,
    baseSystem: surfaces.system,
    tenantWorkspaceIds: surfaces.tenantWorkspaceIds,
  });

  if (consultOutcome.synthesizer.kind === "local") {
    if (localDeps === undefined) {
      return;
    }
    onAttemptStarted();
    yield* withConsultTerminalSnapshot({
      stream: streamLocalConsultSynthesis({
        deps: localDeps,
        target: consultOutcome.synthesizer.target,
        instructions: synthesisSystem,
        evidence: buildConsultEvidenceSnapshot(surfaces.messages),
        runId,
        threadId,
        abortSignal: abortController.signal,
        timeoutMs: 90_000,
      }),
      messageId: consultOutcome.messageId,
      snapshot: consultOutcome.snapshot,
      actualModelId: consultOutcome.synthesizer.target.modelId,
      abortSignal: abortController.signal,
    });
    return;
  }

  if (cloud === undefined) {
    panic("A consult on computers alone has a cloud synthesizer");
  }
  const synthesisState = createChatAttemptState();
  onModelDispatched(consultOutcome.synthesizer.model);
  onAttemptStarted();
  yield* withConsultTerminalSnapshot({
    stream: runChatAttempt({
      abortController,
      abortSignal,
      compactionFeature: "chat.step_compaction",
      externalMcpToolSource: undefined,
      onHistoryTrimmed: onContextNotice,
      feature: "chat.stream",
      model: consultOutcome.synthesizer.model,
      modelId: consultOutcome.synthesizer.encodedModelId,
      organizationId,
      modelAdmission,
      ...cloud.models,
      promptCacheKey,
      runId,
      parentRunId,
      resume: undefined,
      browse: undefined,
      task: "chat",
      safeDb,
      sandboxRun: undefined,
      usageLane: cloud.usageLane,
      state: synthesisState,
      surfaces: {
        ...surfaces,
        system: synthesisSystem,
      },
      thirdPartyBoundary,
      threadId,
      toolCallIds,
      turnBudget,
      userId,
      workspaceId,
    }),
    messageId: consultOutcome.messageId,
    snapshot: consultOutcome.snapshot,
    actualProvider: consultOutcome.synthesizer.model.provider,
    actualModelId: consultOutcome.synthesizer.model.modelId,
    abortSignal: abortController.signal,
  });
};

const runChatAttempts = ({
  source,
  ...props
}: RunChatAttemptsProps): AsyncIterable<PublicStreamChunk> => {
  switch (source.type) {
    case "computer":
      return runComputerAttempt({ ...props, source });
    case "consult":
      return runConsultChatAttempt({ ...props, source });
    case "model":
      return runModelAttempts({ ...props, source });
    default:
      source satisfies never;
      return panic("Unhandled chat answer source");
  }
};

/**
 * The harness on the member's computer answers the turn with the prompt and
 * history the model would have received. No model is dispatched, so nothing
 * falls back to one, and its chunks enter the same pipeline.
 *
 * @yields The run's chunks, a refusal of the computer's included.
 */
const runComputerAttempt = async function* ({
  organizationId,
  safeDb,
  userId,
  workspaceId,
  abortController,
  chatTurnId,
  handOverSignal,
  historyNotice,
  onContextNotice,
  resume,
  runId,
  source,
  surfaces,
}: RunSourceAttemptsProps<"computer">): AsyncIterable<PublicStreamChunk> {
  for await (const chunk of source.run.stream({
    onAnswer: (runnerRunId, terminal) => {
      const reported = terminal && localRunModelFromChunk(terminal);
      const model = source.run.requestedModel ?? reported?.requested;
      recordDesktopUsage({
        metering: {
          organizationId,
          safeDb,
          userId,
          workspaceId: workspaceId ?? noMatter("unscoped_chat"),
          serviceTier: "standard",
          actionType: "chat",
        },
        modelTask: "chat",
        model: model ?? "",
        runId: runnerRunId,
        traceId: runnerRunId,
        usage: terminal && tokenUsageFromTerminalChunk(terminal),
        ...(reported ? { answeredModelId: reported.ran } : {}),
      });
    },
    chatRunId: runId,
    chatTurnId,
    messages: convertMessagesToModelMessages([...surfaces.messages]),
    instructions: localRunInstructions(surfaces.system),
    resume,
    // The run's own cut: a stop on any task, a lost owner or admission, a
    // failed production. A local run has no deadline (`ChatTurnRunBound`).
    abortSignal: abortController.signal,
    handOverSignal,
    historyTrimmed: historyNotice !== null,
    onHistoryTrimmed: () => onContextNotice(HISTORY_TRIMMED_NOTICE),
  })) {
    if (reportsSessionNotResumed(chunk)) {
      onContextNotice(SESSION_NOT_RESUMED_NOTICE);
    }
    yield chunk;
  }
};

const runModelAttempts = async function* ({
  abortController,
  abortSignal,
  onAttemptStarted,
  onContextNotice,
  onModelDispatched,
  externalMcpToolSource,
  organizationId,
  modelAdmission,
  promptCacheKey,
  runId,
  parentRunId,
  resume,
  browse,
  safeDb,
  source: {
    cloud: { modelId, models, primaryModel, usageLane },
    fallbackModel,
    runMode,
    sandboxRun,
  },
  surfaces,
  thirdPartyBoundary,
  threadId,
  toolCallIds,
  turnBudget,
  userId,
  workspaceId,
}: RunSourceAttemptsProps<"model">): AsyncIterable<PublicStreamChunk> {
  const primaryState = createChatAttemptState();
  // The caller resolves an explicit agent sandbox before persisting the
  // incoming message. A normal chat never carries a plan, even when the engine
  // is enabled, so BYOK/model-selected turns keep the chosen adapter.
  onModelDispatched(primaryModel);
  onAttemptStarted();
  yield* runChatAttempt({
    abortController,
    abortSignal,
    compactionFeature: "chat.step_compaction",
    externalMcpToolSource,
    onHistoryTrimmed: onContextNotice,
    feature: "chat.stream",
    model: primaryModel,
    modelId,
    organizationId,
    modelAdmission,
    ...models,
    promptCacheKey,
    runId,
    parentRunId,
    resume,
    browse,
    task: "chat",
    safeDb,
    sandboxRun,
    usageLane,
    state: primaryState,
    surfaces,
    thirdPartyBoundary,
    threadId,
    toolCallIds,
    turnBudget,
    userId,
    workspaceId,
  });

  const primaryError = chatAttemptTerminalError(primaryState);
  if (primaryError === null) {
    return;
  }

  if (
    !shouldAttemptChatFallback({
      hasFallbackModel: fallbackModel !== null,
      hasNativeContinuation: resume !== undefined,
      primaryError,
      runMode,
      startedTools: primaryState.startedTools,
    })
  ) {
    // An explicit sandbox request must never cross execution or credential
    // boundaries by falling back to the ordinary server-side model.
    throw primaryError;
  }

  if (fallbackModel === null) {
    panic("Fallback model disappeared after fallback eligibility check");
  }

  const fallbackState = createChatAttemptState();
  onModelDispatched(fallbackModel);
  onAttemptStarted();
  yield* runChatAttempt({
    abortController,
    abortSignal,
    compactionFeature: "chat.step_compaction_fallback",
    externalMcpToolSource,
    onHistoryTrimmed: onContextNotice,
    feature: "chat.stream_fallback",
    model: fallbackModel,
    modelId: undefined,
    organizationId,
    modelAdmission,
    ...models,
    promptCacheKey,
    runId,
    parentRunId,
    task: "reasoning",
    browse,
    safeDb,
    // The provider-fallback attempt serves the same user turn, so it
    // settles against the same budget lane.
    usageLane,
    state: fallbackState,
    surfaces,
    thirdPartyBoundary,
    threadId,
    toolCallIds,
    turnBudget,
    userId,
    workspaceId,
  });

  const fallbackError = chatAttemptTerminalError(fallbackState);
  if (fallbackError !== null) {
    throw fallbackError;
  }
};

type ChatCompactionFeature =
  "chat.step_compaction" | "chat.step_compaction_fallback";

type RunChatAttemptProps = {
  abortController: AbortController;
  abortSignal: AbortSignal;
  compactionFeature: ChatCompactionFeature;
  /** A step's compaction left earlier history out of the request. */
  onHistoryTrimmed: (notice: ChatContextNotice) => void;
  /** Budget lane this turn's consumption settles against. */
  usageLane: UsageEventLane;
  externalMcpToolSource: StellaMcpToolSource | undefined;
  feature: string;
  model: ResolvedTanStackTextModel;
  modelId: string | undefined;
  organizationId: SafeId<"organization">;
  modelAdmission: ModelDispatchAdmission;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  promptCacheKey: string;
  promptCachingEnabled: boolean;
  /** The turn's run, which every attempt of the turn answers in: what an
   *  attempt waits for is resumed under this id. */
  runId: string;
  parentRunId: string | undefined;
  resume?: RunAgentResumeItem[] | undefined;
  browse: BrowseWebTurn | undefined;
  task: ChatAttemptTask;
  safeDb: SafeDb;
  /**
   * When set, this attempt runs inside an agent sandbox: the
   * harness adapter replaces the model adapter and the sandbox middleware is
   * added. When absent (the default for every normal chat), the attempt is
   * unchanged. Explicit agent runs never fall back to a plain server-side
   * model attempt.
   */
  sandboxRun?: StellaSandboxRunInput | undefined;
  state: ChatAttemptState;
  surfaces: GuardedChatSurfaces;
  thirdPartyBoundary: ChatThirdPartyBoundary;
  threadId: SafeId<"chatThread">;
  toolCallIds: ToolCallIdLedger;
  turnBudget: ChatTurnBudgetRun;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace"> | null;
};

/** Attaches what the provider said to each error chunk of its stream. */
const withProviderDiagnostics = async function* (
  stream: AsyncIterable<PublicStreamChunk>,
  model: ResolvedTanStackTextModel,
): AsyncIterable<PublicStreamChunk> {
  for await (const chunk of stream) {
    if (chunk.type !== EventType.RUN_ERROR) {
      yield chunk;
      continue;
    }
    const diagnostic = createProviderDiagnostic({
      model,
      evidence: providerDetailFromRunErrorChunk(chunk),
    });
    yield diagnostic === undefined
      ? chunk
      : {
          ...chunk,
          metadata: { ...chunk.metadata, providerDiagnostic: diagnostic },
        };
  }
};

const runChatAttempt = async function* (
  props: RunChatAttemptProps,
): AsyncIterable<PublicStreamChunk> {
  const {
    abortController,
    abortSignal,
    compactionFeature,
    onHistoryTrimmed,
    externalMcpToolSource,
    feature,
    model,
    modelId,
    organizationId,
    modelAdmission,
    orgAIConfig,
    managedAIResidency,
    promptCacheKey,
    promptCachingEnabled,
    runId,
    parentRunId,
    resume,
    task,
    safeDb,
    sandboxRun,
    usageLane,
    state,
    surfaces,
    threadId,
    toolCallIds,
    turnBudget,
    userId,
    workspaceId,
  } = props;
  // The one place the guard's brands are widened back to the plain types the
  // provider SDK takes: everything below this line is dispatch.
  const {
    messages: preparedMessages,
    system: baseSystem,
    systemLayers,
    tenantWorkspaceIds,
    tools: modelTools,
  } = surfaces;
  const caching = resolveCaching({
    promptCachingEnabled,
    task,
    scopeKey: promptCacheKey,
  });
  // Sandbox turns dispatch on the harness's own model, not the thread's
  // selection, so their consumption must rate against the task default
  // rather than a model that never served them.
  const servedModelId = sandboxRun ? undefined : modelId;
  // Sandbox turns are machine work: they settle against the pool
  // regardless of the interactive lane the pre-flight resolved.
  const servedLane = sandboxRun ? "pool" : usageLane;
  const analytics = createChatAttemptAnalytics({
    feature,
    modelTask: task,
    modelTier: modelAdmission.modelTier,
    organizationId,
    orgAIConfig,
    // The turn's own model calls; compaction below builds another prompt.
    promptCacheSurface: sandboxRun ? undefined : "chat",
    safeDb,
    selectedModelId: servedModelId,
    usageLane: servedLane,
    threadId,
    userId,
    workspaceId,
  });
  const compactionAnalytics = createChatAttemptAnalytics({
    feature: compactionFeature,
    modelTask: task,
    modelTier: modelAdmission.modelTier,
    organizationId,
    orgAIConfig,
    safeDb,
    // Compaction runs on the same adapter as the turn itself, so its
    // consumption rates against the same selection.
    selectedModelId: servedModelId,
    usageLane: servedLane,
    threadId,
    userId,
    workspaceId,
  });
  const toolCallMetrics = createChatToolCallMetrics(props);
  // Each run of the turn, the harness's or a provider send, gets its own.
  const runtimeMiddleware = () =>
    createChatRuntimeMiddleware({
      abortSignal,
      baseSystem,
      caching,
      compactionAnalytics,
      compactionFeature,
      // The sandbox's Codex harness runs its own OpenAI model, while the
      // turn's model still writes the summaries.
      compactionModels: sandboxRun
        ? [model, { modelId: sandboxRun.harnessModel, provider: "openai" }]
        : [model],
      onHistoryTrimmed,
      model,
      modelId,
      organizationId,
      modelAdmission,
      orgAIConfig,
      managedAIResidency,
      task,
      state,
      systemLayers,
      tenantWorkspaceIds,
      threadId,
    });

  if (sandboxRun) {
    // The harness adapter drives the sandbox run and
    // reaches stella tools only through the bridged MCP server in the sandbox
    // workspace, so `tools`/`mcp` are intentionally not passed here — the
    // bridge is the sole tool surface. The analytics + runtime middleware are
    // shared with the normal path; the sandbox middleware provides the
    // capability the harness adapter requires.
    //
    // `systemPromptsPatch(... baseSystem)` is likewise intentionally omitted:
    // the harness's instruction surface is the workspace AGENTS.md
    // (`sandbox.instructions`), not the chat `system` message. The base chat
    // persona is written for the server-side chat model and its tool surface,
    // so injecting it verbatim into a coding-agent harness would be wrong.
    // `baseSystem` stays wired below for loop-recovery parity.
    const { adapter, middleware: sandboxMiddleware } =
      resolveStellaSandboxRun(sandboxRun);
    // The harness run is sent once: nothing retries it.
    yield* streamProviderRequest(
      providerRequestScope({
        abortSignal: abortController.signal,
        analytics,
        generation: undefined,
      }),
      (providerRequest) => {
        const run = sendThrough(
          providerRequest,
          withRunToolCallIds(withProviderStreamContract(adapter), toolCallIds),
        );
        return streamChatChunks({
          adapter: run.adapter,
          messages: preparedMessages,
          agentLoopStrategy: CHAT_TURN_LOOP_STRATEGY,
          abortController,
          threadId,
          runId,
          ...(parentRunId === undefined ? {} : { parentRunId }),
          ...(resume === undefined ? {} : { resume }),
          middleware: [
            analytics.middlewareFor(run.attempt),
            runtimeMiddleware(),
            sandboxMiddleware,
            turnBudget.middleware,
            toolCallMetrics,
          ],
        });
      },
    );
    return;
  }

  // The provider request is sent again while the run fails before its
  // first output; the generation layer owns that retry.
  const stream = withProviderChatRunRetry({
    scope: providerRequestScope({
      abortSignal,
      analytics,
      generation: undefined,
    }),
    model,
    open: (retryGuard, providerRequest) => {
      const attemptOptions = chatAttemptRequestOptions({
        caching,
        model,
        modelTools,
        task,
        system: baseSystem,
        systemLayers,
        toolCallIds,
      });
      const run = sendThrough(providerRequest, attemptOptions.adapter);
      return streamChatChunks({
        ...attemptOptions,
        adapter: run.adapter,
        messages: preparedMessages,
        ...(externalMcpToolSource
          ? {
              mcp: {
                clients: guardedMcpClients({
                  provider: model.provider,
                  source: externalMcpToolSource,
                  tenantWorkspaceIds,
                }),
                connection: "close",
                lazyTools: true,
              },
            }
          : {}),
        agentLoopStrategy: CHAT_TURN_LOOP_STRATEGY,
        abortController,
        threadId,
        runId,
        ...(parentRunId === undefined ? {} : { parentRunId }),
        ...(resume === undefined ? {} : { resume }),
        ...browseWebSubagents(props),
        middleware: [
          analytics.middlewareFor(run.attempt),
          runtimeMiddleware(),
          turnBudget.middleware,
          toolCallMetrics,
          retryGuard,
        ],
      });
    },
  });

  yield* withProviderDiagnostics(stream, model);
};

/**
 * The runtime middleware rewrites the two surfaces the guard already cleared,
 * mid-loop and after dispatch, so both rewrites re-enter it here.
 *
 * The loop-recovery prompt is rebuilt from the already-guarded base prompt
 * plus a signal line naming the looping tool. For an org MCP connector that
 * name is org-authored text — the tool-schema trust class — so a hit is
 * redacted and reported instead of killing the turn.
 */
export const guardedLoopRecoveryPrompts = ({
  baseSystem,
  detection,
  tenantWorkspaceIds,
}: {
  baseSystem: GuardedSystemPrompt;
  detection: Parameters<typeof createLoopRecoverySystemPrompt>[0]["detection"];
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
}): GuardedSystemPrompt[] => [
  redactModelSystemPrompt({
    system: createLoopRecoverySystemPrompt({ baseSystem, detection }),
    workspaceIds: tenantWorkspaceIds,
  }),
];

/**
 * A consult's synthesis prompt is the already-guarded base prompt plus the
 * participants' answers. Those are model-written, so a hit is redacted, for a
 * synthesizer in the cloud and for one on a computer.
 */
export const guardedConsultSynthesisPrompt = ({
  answers,
  baseSystem,
  tenantWorkspaceIds,
}: {
  answers: string;
  baseSystem: GuardedSystemPrompt;
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
}): GuardedSystemPrompt =>
  redactModelSystemPrompt({
    system: consultSynthesisInstructions(baseSystem, answers),
    workspaceIds: tenantWorkspaceIds,
  });

/**
 * Compaction replaces history with a model-written summary, text that never
 * passed the ingress guard, so the replacement is re-guarded (redact mode, as
 * for any model-authored surface). Returns undefined when compaction left the
 * history alone: an unchanged array is already the guarded one.
 */
export const guardedCompactedMessages = ({
  compacted,
  previous,
  tenantWorkspaceIds,
}: {
  compacted: ModelMessage[];
  previous: readonly ModelMessage[];
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
}): GuardedModelMessages<ModelMessage[]> | undefined =>
  compacted === previous
    ? undefined
    : guardModelMessages({
        messages: compacted,
        workspaceIds: tenantWorkspaceIds,
      });

type ChatRuntimeMiddlewareProps = {
  abortSignal: AbortSignal;
  baseSystem: GuardedSystemPrompt;
  caching: CachingDecision;
  compactionAnalytics: TanStackAIAnalyticsCallbacks;
  compactionFeature: ChatCompactionFeature;
  /** The models whose windows the run's history has to fit. */
  compactionModels: Parameters<typeof compactionBudgetForRun>[0]["models"];
  onHistoryTrimmed: (notice: ChatContextNotice) => void;
  model: ResolvedTanStackTextModel;
  modelId: string | undefined;
  organizationId: SafeId<"organization">;
  modelAdmission: ModelDispatchAdmission;
  orgAIConfig: OrgAIConfig | null;
  managedAIResidency: ManagedAIResidency;
  task: ChatAttemptTask;
  state: ChatAttemptState;
  systemLayers: ChatSafePromptLayers;
  tenantWorkspaceIds: readonly SafeId<"workspace">[];
  threadId: SafeId<"chatThread">;
};

/** What a request carries besides its messages. */
const estimatePromptTokens = (
  config: Pick<ChatMiddlewareConfig, "systemPrompts" | "tools">,
): number =>
  estimateTextTokens(
    JSON.stringify([
      config.systemPrompts,
      config.tools.map(({ description, inputSchema, name }) => ({
        description,
        inputSchema: convertSchemaToJsonSchema(inputSchema),
        name,
      })),
    ]),
  );

const createChatRuntimeMiddleware = ({
  abortSignal,
  baseSystem,
  caching,
  compactionAnalytics,
  compactionFeature,
  compactionModels,
  onHistoryTrimmed,
  model,
  modelId,
  organizationId,
  modelAdmission,
  orgAIConfig,
  managedAIResidency,
  task,
  state,
  systemLayers,
  tenantWorkspaceIds,
  threadId,
}: ChatRuntimeMiddlewareProps): ChatMiddleware => {
  let lastLoopRecoveryKey: string | null = null;
  const terminalHooks = createTanStackTerminalHooks((event) => {
    switch (event.type) {
      case "completed":
        recordChatAttemptFinish({
          finishReason: event.info.finishReason,
          messages: event.context.messages,
          modelInfo: model,
          state,
          threadId,
        });
        break;
      case "aborted":
      case "failed":
        return;
      default:
        event satisfies never;
        panic(`Unhandled event: ${String(event)}`);
    }
  });
  return {
    name: "stella-chat-runtime",
    ...terminalHooks,
    onChunk: (ctx, chunk) => {
      state.producedAnswer ||= chunkCarriesAnswer(chunk);
      return attachSnapshotMessageOwners(ctx, chunk);
    },
    // The engine's last hook before a call runs, also for the calls a
    // continuation runs before its first model request. A call the page runs
    // has no `execute` and starts nothing here.
    onGuardToolCall: (_ctx, { tool, toolName }) => {
      if (tool === undefined || tool.execute !== undefined) {
        state.startedTools.add(toolName);
      }
    },
    onConfig: async (ctx, config) => {
      if (ctx.phase !== "beforeModel") {
        return undefined;
      }

      const patch: Partial<ChatMiddlewareConfig> = {};
      const loopDetection = detectModelLoop(config.messages);
      if (shouldStopLoopRecovery(loopDetection)) {
        throw new ChatLoopDetectedError({
          message: CHAT_LOOP_DETECTED_MESSAGE,
        });
      }

      if (shouldInjectLoopRecovery(loopDetection)) {
        const recoveryKey = getLoopRecoveryKey(loopDetection);
        if (recoveryKey !== lastLoopRecoveryKey) {
          lastLoopRecoveryKey = recoveryKey;
          const [recoverySystem] = guardedLoopRecoveryPrompts({
            baseSystem,
            detection: loopDetection,
            tenantWorkspaceIds,
          });
          // The recovery section joins the turn layer, so the cached layers
          // before it keep their markers.
          patch.systemPrompts = chatSystemPrompts({
            caching,
            model,
            system: recoverySystem ?? baseSystem,
            systemLayers,
          });
        }
      }

      // Superseded tool results (earlier page snapshots) shrink before
      // compaction measures the history, so a browsing turn holds one page
      // instead of every page.
      // A browsing run's answer reads as untrusted web content.
      const projectedMessages = browseWebResultsForModel(
        retainToolResultsForModel(config.messages),
      );
      const compactedMessages = await compactModelMessagesForModel({
        // Per step: a discovered tool joins the prompt mid-run.
        ...compactionBudgetForRun({
          models: compactionModels,
          orgAIConfig,
          promptTokens: estimatePromptTokens(config),
        }),
        abortSignal,
        aiAnalytics: compactionAnalytics,
        messages: projectedMessages,
        modelId,
        organizationId,
        admission: modelAdmission,
        orgAIConfig,
        managedAIResidency,
        task,
        tenantWorkspaceIds,
        onSummaryError: (error) => {
          captureError(
            error,
            handlerErrorContext(`chat.compactedMessages.${compactionFeature}`, {
              feature: compactionFeature,
              modelId: model.modelId,
              provider: model.provider,
              threadId,
            }),
          );
        },
      });
      if (Result.isError(compactedMessages)) {
        throw compactedMessages.error;
      }
      if (compactedMessages.value.notice !== null) {
        onHistoryTrimmed(compactedMessages.value.notice);
      }

      const guardedCompaction = guardedCompactedMessages({
        compacted: compactedMessages.value.messages,
        previous: config.messages,
        tenantWorkspaceIds,
      });
      if (guardedCompaction !== undefined) {
        patch.messages = guardedCompaction;
      }
      const sortedToolJson = sortToolJsonKeys(
        patch.messages ?? config.messages,
      );
      if (sortedToolJson !== undefined) {
        patch.messages = sortedToolJson;
      }

      return Object.keys(patch).length === 0 ? undefined : patch;
    },
  };
};

type ProcessServerChatStreamProps = {
  reportSnapshotFailure?:
    ((error: SnapshotReconciliationError) => void) | undefined;
  /**
   * Store the answer so far of a turn whose source released it to another
   * task (`CHAT_TURN_RELEASED_EVENT`) instead of settling it: the message as
   * it stands, open calls open, with no outcome. Only a source that can be
   * released needs it.
   */
  onRelease?:
    | ((responseMessage: PersistableChatMessage) => Promise<void> | void)
    | undefined;
  /**
   * What the turn answered before this read: nothing, or the answer a read
   * released to another task stored, which this read continues. A released
   * answer is the turn's own, so a read that only ends it completes the turn
   * instead of failing it as empty; a continuation's earlier answer is not.
   */
  answerSoFar?: ChatTurnAnswerSoFar | undefined;
  /** The run's own signal: aborted by the provider deadline below *and* by the
   *  response stream's cancel, which is how a client disconnect arrives. */
  abortSignal: AbortSignal;
  /** Original run control keeps user-stop and ownership-loss precedence. */
  runSignal?: AbortSignal;
  getRestorableCheckpoint?:
    (() => PersistableChatMessage | undefined) | undefined;
  /** The metered provider deadline the caller set for this turn. It is the
   *  only one of the two causes that reaches this signal, so it is what tells
   *  a deadline apart from a disconnect. */
  deadlineSignal: AbortSignal;
  flushPendingSource?: (() => PublicStreamChunk[]) | undefined;
  getResponseMessage: () => ChatMessage | null;
  visualOrigin?: Pick<VisualResourceOrigin, "accepts"> | undefined;
  /** The history the run starts from: the messages it may continue. */
  initialMessages: readonly ChatMessage[];
  mapMessageId: MessageIdMapper;
  onFinish: (event: StreamedTurnEnd) => Promise<void> | void;
  processor: ChatStreamProcessor;
  source: AsyncIterable<PublicStreamChunk>;
  /** The turn's budget: a loop it ended settles as `paused`, and every
   *  terminal message stores what the turn has spent. */
  turnBudget?: Pick<ChatTurnBudgetRun, "pause" | "spend"> | undefined;
  /**
   * Whether the continuation dismissed every interaction the turn awaited
   * (each resume item `cancelled`). A run that then ends cancelled was
   * stopped by the member, as a Stop stops it, not cut off.
   */
  dismissesAwaited?: boolean | undefined;
};

/** Whether `resume` dismisses everything it answers; see `dismissesAwaited`. */
const resumeDismissesAwaited = (
  resume: readonly RunAgentResumeItem[] | undefined,
): boolean =>
  resume !== undefined &&
  resume.length > 0 &&
  resume.every(({ status }) => status === "cancelled");

/**
 * Which abort cut this run. A stop aborts the run's controller with
 * upstream's explicit-cancel reason, and a run that no longer owns its turn
 * with its own owner-lost reason. The deadline fires on its own timer and
 * reaches the controller through the signal it derives from, so the deadline
 * itself has to be asked. Any other abort is the response stream's cancel,
 * which is how a dropped connection arrives.
 */
const chatCutShortOutcome = ({
  abortSignal,
  deadlineSignal,
}: {
  abortSignal: AbortSignal;
  deadlineSignal: AbortSignal;
}): CutShortOutcome => {
  const cut = chatTurnRunCutOf(abortSignal.reason);
  switch (cut) {
    case "member-stop":
      return USER_STOP_OUTCOME;
    case "owner-lost":
      return OWNER_LOST_OUTCOME;
    case "production-failed":
    case "admission-lost":
    case "other":
      return {
        type: "interrupted",
        reason: deadlineSignal.aborted ? "timeout" : "client-disconnected",
      };
    default:
      cut satisfies never;
      return panic(`Unhandled chat turn run cut: ${String(cut)}`);
  }
};

type RunErrorChunk = Extract<PublicStreamChunk, { type: EventType.RUN_ERROR }>;

/** The end of a run that failed here, as the page reads it. */
const runErrorNow = (
  error: Pick<RunErrorChunk, "code" | "message" | "rawEvent">,
): RunErrorChunk => ({
  type: EventType.RUN_ERROR,
  ...error,
  timestamp: Temporal.Now.instant().epochMilliseconds,
});

const runErrorMessage = (chunk: RunErrorChunk): string =>
  chunk.message || "AI stream error";

const errorFromRunErrorChunk = (
  chunk: RunErrorChunk,
  cause?: unknown,
): Error => {
  const error: Error & { code?: string } =
    cause === undefined
      ? new Error(runErrorMessage(chunk))
      : new Error(runErrorMessage(chunk), { cause });
  const code = chunk.code;
  if (code !== undefined) {
    error.code = code;
  }
  return error;
};

const providerDetailFromRunErrorChunk = (chunk: RunErrorChunk): unknown => {
  const rawEvent: unknown = chunk.rawEvent;
  return rawEvent ?? providerErrorBody(runErrorMessage(chunk));
};

const errorForRunErrorChunk = (chunk: RunErrorChunk): unknown =>
  providerDetailFromRunErrorChunk(chunk) ?? errorFromRunErrorChunk(chunk);

export const classifyRunErrorChunk = (chunk: RunErrorChunk): AIErrorKind => {
  const providerDetail = providerDetailFromRunErrorChunk(chunk);
  // Keep the stream's code on the outer error and the structured provider
  // body as its cause. The classifier understands both shapes and walks the
  // cause; choosing either one would discard evidence the adapter preserved.
  // Reporting still receives the original provider detail above, so this
  // synthetic wrapper cannot replace its established telemetry fingerprint.
  return kindWithProviderSetup(
    classifyAIError(errorFromRunErrorChunk(chunk, providerDetail)),
    providerDiagnosticFromChunk(chunk),
  );
};

// Classified kinds (quota, billing, retired model, provider outage) are
// expected operational states, and so is a sub-500 `HandlerError` this
// service raised for a configuration state the caller can act on; only an
// unanticipated shape is logged at ERROR severity and reported as a defect.
// Fingerprint only — provider error messages can echo request content.
type ReportStreamFailureOptions = {
  scope: Parameters<typeof captureError>[1]["scope"];
  kind: AIErrorKind;
  fingerprintKey: `chat.${string}`;
  providerMessage?: string | undefined;
};

const reportStreamFailure = (
  error: unknown,
  { kind, scope, fingerprintKey, providerMessage }: ReportStreamFailureOptions,
): void => {
  if (isAnticipatedAIFailure(error, kind)) {
    return;
  }
  classifyRejectedProviderRequest(error, kind);
  captureError(error, {
    fingerprintKey: `${fingerprintKey}.${kind}`,
    scope,
    context: { kind },
  });
  logger.error(
    "chat.stream_failed",
    sanitizeErrorAttributesForOutput({
      kind,
      ...errorFingerprint(error),
      ...providerStatusFields(error),
      // Structural fields only (code, param, type), never the body's message.
      ...providerErrorFields(error),
      // The template name only; the message itself can echo request content.
      ...(providerMessage === undefined
        ? {}
        : { "error.provider.reason": providerErrorReason(providerMessage) }),
    }),
  );
};

const normalizeRunErrorChunk = (chunk: RunErrorChunk): RunErrorChunk => {
  const error = errorForRunErrorChunk(chunk);
  const kind = classifyRunErrorChunk(chunk);
  reportStreamFailure(error, {
    scope: { type: "handler", handlerId: "chat.runErrorChunk" },
    kind,
    fingerprintKey: "chat.runErrorChunk",
    providerMessage: chunk.message,
  });
  const usage = safeTokenUsageFromTerminalChunk(chunk);
  const providerDiagnostic = providerDiagnosticFromChunk(chunk);
  const limit =
    kind === "local_runner_limit_reached"
      ? localRunLimitFromChunk(chunk)
      : undefined;
  const harness = chatLocalRunFailedHarnessOf(chunk.metadata);
  return {
    type: EventType.RUN_ERROR,
    ...(chunk.timestamp === undefined ? {} : { timestamp: chunk.timestamp }),
    ...aiRunFailure(kind),
    ...(usage === undefined ? {} : { usage }),
    ...(providerDiagnostic === undefined &&
    limit === undefined &&
    harness === null
      ? {}
      : {
          metadata: {
            ...(providerDiagnostic === undefined ? {} : { providerDiagnostic }),
            ...(limit === undefined
              ? {}
              : { [CHAT_LOCAL_RUN_LIMIT_METADATA_KEY]: limit }),
            ...(harness === null
              ? {}
              : { [CHAT_LOCAL_RUN_FAILED_HARNESS_METADATA_KEY]: harness }),
          },
        }),
  };
};

/**
 * When the usage limit of a computer's harness resets, as the local turn's
 * own run error carries it (`local-run-chunks.ts`), checked again here.
 */
const localRunLimitFromChunk = (chunk: RunErrorChunk) => {
  const parsed = v.safeParse(
    chatLocalRunLimitSchema,
    chunk.metadata?.[CHAT_LOCAL_RUN_LIMIT_METADATA_KEY],
  );
  return parsed.success ? parsed.output : undefined;
};

/**
 * The diagnostic a run error carries on its way to the page and the stored
 * turn, redacted again at this boundary whatever produced the chunk.
 */
const providerDiagnosticFromChunk = (chunk: RunErrorChunk) => {
  const parsed = v.safeParse(
    providerDiagnosticSchema,
    chunk.metadata?.["providerDiagnostic"],
  );
  return parsed.success ? redactedProviderDiagnostic(parsed.output) : undefined;
};

type AwaitingInteraction = Extract<
  ChatTurnOutcome,
  { type: "awaiting-user" }
>["interaction"];

const awaitsCompleteInput = (interaction: AwaitingInteraction): boolean => {
  switch (interaction.type) {
    case "approval":
      return false;
    case "ask-user":
    case "client-tool":
    case "harness-question":
      return true;
    default:
      interaction satisfies never;
      return panic(`Unhandled interaction: ${String(interaction)}`);
  }
};

const trackIncompleteToolCallInput = (
  chunk: PublicStreamChunk,
  rawArgumentsByToolCallId: Map<string, string>,
): void => {
  if (chunk.type === EventType.TOOL_CALL_START) {
    if (!rawArgumentsByToolCallId.has(chunk.toolCallId)) {
      rawArgumentsByToolCallId.set(chunk.toolCallId, "");
    }
    return;
  }
  if (chunk.type === EventType.TOOL_CALL_ARGS) {
    rawArgumentsByToolCallId.set(
      chunk.toolCallId,
      (rawArgumentsByToolCallId.get(chunk.toolCallId) ?? "") + chunk.delta,
    );
    return;
  }
  if (chunk.type === EventType.TOOL_CALL_END) {
    rawArgumentsByToolCallId.delete(chunk.toolCallId);
  }
};

const restoreInterruptedToolCallInputs = (
  message: ChatMessage | null,
  rawArgumentsByToolCallId: ReadonlyMap<string, string>,
): ChatMessage | null => {
  if (message === null || rawArgumentsByToolCallId.size === 0) {
    return message;
  }
  return {
    ...message,
    parts: message.parts.map((part) => {
      if (part.type !== "tool-call") {
        return part;
      }
      const argumentsText = rawArgumentsByToolCallId.get(part.id);
      // The output limit fails a call cut off inside its arguments while the
      // run goes on; that call was closed before the stop.
      if (argumentsText === undefined || isFailedCall(part)) {
        return part;
      }
      const metadata = "metadata" in part ? part.metadata : undefined;
      const candidate: unknown = {
        arguments: argumentsText,
        id: part.id,
        ...(metadata === undefined ? {} : { metadata }),
        name: part.name,
        state:
          argumentsText.length === 0 ? "awaiting-input" : "input-streaming",
        type: "tool-call",
      };
      if (!isChatPart(candidate) || candidate.type !== "tool-call") {
        return panic("Interrupted tool call cannot be restored");
      }
      return candidate;
    }),
  };
};

const TOOL_STEP_WITHOUT_RESULT = failureSink({
  event: "chat.turn.tool_step_without_result",
  expected: [],
});

type CloseAnswerCallsOptions = {
  /** The run's final finish events; none when it was cut before them. */
  finished: readonly PublicStreamChunk[];
  message: ChatMessage | null;
  outcome: ChatTurnOutcome;
};

/** The step of the last call `parts` hold, as its metadata names it. */
const lastCallStepOf = (parts: readonly ChatPart[]): string | undefined => {
  const last = parts.findLast((part) => part.type === "tool-call");
  return last === undefined || !("metadata" in last)
    ? undefined
    : toolCallStepOf(last.metadata);
};

/**
 * The answer with the calls its turn left open closed, and the events that
 * tell the page the same before the run's finish reaches it. Every response
 * hands its calls to the engine except one the provider's filter ended, so
 * any other call left open lost its result and is reported. The filtered
 * response's own calls are those of the message's last step.
 */
const closeAnswerCalls = ({
  finished,
  message,
  outcome,
}: CloseAnswerCallsOptions): {
  message: ChatMessage | null;
  results: PublicStreamChunk[];
} => {
  const parts = message === null ? [] : message.parts;
  const left = findCallsLeftOpen({ outcome: outcome.type, parts });
  if (message === null || left.length === 0) {
    return { message, results: [] };
  }
  const lastFinish = finished.at(-1);
  const filteredStep =
    lastFinish?.type === EventType.RUN_FINISHED &&
    finishReasonOf(lastFinish) === "content_filter"
      ? { id: lastCallStepOf(parts) }
      : null;
  const lost = left.filter(
    (part) =>
      filteredStep === null ||
      ("metadata" in part ? toolCallStepOf(part.metadata) : undefined) !==
        filteredStep.id,
  );
  if (lost.length > 0) {
    observeFailure(
      new ChatTurnUnsettledToolCallError({
        message: "The engine finished a tool step without a call's result",
      }),
      { sink: TOOL_STEP_WITHOUT_RESULT },
    );
  }
  return {
    message: {
      ...message,
      parts: closeCallsLeftOpen({ outcome: outcome.type, parts }),
    },
    results: left.map(({ id }) => ({
      type: EventType.TOOL_CALL_RESULT,
      timestamp: Temporal.Now.instant().epochMilliseconds,
      messageId: message.id,
      toolCallId: id,
      content: JSON.stringify({ error: UNRESOLVED_CALL_ERROR }),
      role: "tool",
      metadata: { tanstack: { state: "output-error" } },
    })),
  };
};

const isRunFinishedOutcome = (
  lifecycle: ReturnType<typeof tanStackStreamEventLifecycle>,
): boolean => {
  switch (lifecycle) {
    case "completed":
    case "waiting":
    case "cancelled":
      return true;
    case "content":
    case "failed":
    case "started":
      return false;
    default:
      lifecycle satisfies never;
      return panic(`Unhandled TanStack stream lifecycle: ${String(lifecycle)}`);
  }
};

/** The calls bound to the interrupts a run handed out with its final
 *  finish. */
const interruptToolCallIdsOf = (
  chunks: readonly PublicStreamChunk[],
): ReadonlySet<string> =>
  new Set(
    chunks.flatMap((chunk) =>
      chunk.type === EventType.RUN_FINISHED &&
      chunk.outcome?.type === "interrupt"
        ? chunk.outcome.interrupts.flatMap(({ toolCallId }) =>
            toolCallId === undefined ? [] : [toolCallId],
          )
        : [],
    ),
  );

/**
 * How a run whose source drained ended. A cut run that handed out no
 * interaction is cut short; a client-resolved call whose input never finished
 * (no TOOL_CALL_END) cannot be answered by any client, so the turn fails
 * instead of waiting.
 */
const drainedRunOutcome = ({
  abortSignal,
  deadlineSignal,
  dismissesAwaited,
  finalRunFinishedChunks,
  pause,
  responseMessage,
  runCancelled,
  toolCallsWithCompleteInput,
}: {
  abortSignal: AbortSignal;
  deadlineSignal: AbortSignal;
  dismissesAwaited: boolean;
  finalRunFinishedChunks: readonly PublicStreamChunk[];
  /** The budget cap that ended the loop, if one did. */
  pause: ChatTurnPause | null;
  responseMessage: ChatMessage | null;
  runCancelled: boolean;
  toolCallsWithCompleteInput: ReadonlySet<string>;
}): ChatTurnOutcome => {
  const awaitingUserInteraction = findHandedOutInteraction({
    interruptToolCallIds: interruptToolCallIdsOf(finalRunFinishedChunks),
    message: responseMessage,
  });
  if (
    (abortSignal.aborted || runCancelled) &&
    awaitingUserInteraction === null
  ) {
    // A cancelled run drains like a finished one. TanStack's agent loop
    // checks its cancellation before it reads each adapter chunk, so the
    // terminal `RUN_ERROR` the adapter yields for the aborted provider
    // request is dropped rather than forwarded, and this generator sees a
    // source that simply ended. Grading that silence as a completion
    // persists a turn with no answer and no reason; the signal is what says
    // the turn was cut, and which signal says why. A finish whose outcome is
    // `cancelled` says the same; with no signal, after the member dismissed
    // what the turn awaited, it is their stop.
    return !abortSignal.aborted && dismissesAwaited
      ? USER_STOP_OUTCOME
      : chatCutShortOutcome({ abortSignal, deadlineSignal });
  }
  const openInteraction = getAwaitingUserInteraction(responseMessage);
  if (
    openInteraction !== null &&
    awaitsCompleteInput(openInteraction) &&
    !toolCallsWithCompleteInput.has(openInteraction.toolCallId)
  ) {
    return { type: "failed", error: "unknown" };
  }
  if (awaitingUserInteraction !== null) {
    return { type: "awaiting-user", interaction: awaitingUserInteraction };
  }
  // A card the user owes keeps the turn first; otherwise a loop the budget
  // ended waits for the user's next message.
  if (pause !== null) {
    return pause;
  }
  return { type: "completed" };
};

type AdmissionLossOutcomeOptions = Pick<
  ProcessServerChatStreamProps,
  "getRestorableCheckpoint" | "getResponseMessage" | "processor"
> & {
  deferredRunFinishedChunks: readonly PublicStreamChunk[];
  /** Whether the run streamed an answer (see `processServerChatStream`). */
  producedAnswer: boolean;
  toolCallsWithCompleteInput: ReadonlySet<string>;
};

const resolveAdmissionLossOutcome = ({
  deferredRunFinishedChunks,
  getRestorableCheckpoint,
  getResponseMessage,
  processor,
  producedAnswer,
  toolCallsWithCompleteInput,
}: AdmissionLossOutcomeOptions): ChatTurnOutcome => {
  const originalInteraction = getAwaitingUserInteraction(
    getRestorableCheckpoint?.() ?? null,
  );
  if (originalInteraction !== null) {
    return { type: "awaiting-user", interaction: originalInteraction };
  }
  const handedOut = interruptToolCallIdsOf(deferredRunFinishedChunks);
  for (const chunk of deferredRunFinishedChunks) {
    processor.processChunk(chunk);
  }
  finalizeResponseProcessor(processor);
  const interaction = memberWaitsOf(getResponseMessage()).find(
    (candidate) =>
      toolCallsWithCompleteInput.has(candidate.toolCallId) &&
      (candidate.type === "approval" || handedOut.has(candidate.toolCallId)),
  );
  if (interaction !== undefined) {
    return { type: "awaiting-user", interaction };
  }
  const lastFinish = deferredRunFinishedChunks.at(-1);
  const response = getResponseMessage();
  // Provider success can precede deferred consumption and connector cleanup.
  // A tool-call finish still needs another iteration and cannot prove completion.
  if (
    lastFinish?.type === EventType.RUN_FINISHED &&
    tanStackStreamEventLifecycle(lastFinish) === "completed" &&
    finishReasonOf(lastFinish) !== "tool_calls" &&
    getAwaitingUserInteraction(response) === null
  ) {
    return producedAnswer
      ? { type: "completed" }
      : { type: "failed", error: "empty_completion" };
  }
  return { type: "failed", error: "provider_unavailable" };
};

const streamControlSignal = (
  abortSignal: AbortSignal,
  runSignal: AbortSignal,
) => (isCutByStopOrOwnerLoss(runSignal) ? runSignal : abortSignal);

type StreamSettlementOptions = Pick<
  ProcessServerChatStreamProps,
  | "abortSignal"
  | "deadlineSignal"
  | "flushPendingSource"
  | "getRestorableCheckpoint"
  | "getResponseMessage"
  | "mapMessageId"
  | "onFinish"
  | "onRelease"
  | "processor"
> & {
  runSignal: AbortSignal;
  deferredRunFinishedChunks: PublicStreamChunk[];
  rawArgumentsByIncompleteToolCallId: Map<string, string>;
  toolCallsWithCompleteInput: Set<string>;
  /**
   * What the run reported so far (usage, and for a turn on the member's
   * computer its context and models), read when the turn settles.
   */
  runState: Readonly<PersistenceRunState>;
  getTurnSpend: () => ChatTurnSpend | undefined;
  announceBeforeFailure: () => StreamChunk[];
  /** Whether the run streamed an answer (see `processServerChatStream`). */
  getProducedAnswer: () => boolean;
  terminal: { state: "open" | "settled" };
  remapChunk: ReturnType<typeof createChunkMessageIdRemapper>;
};

const createStreamSettlement = ({
  abortSignal,
  runSignal,
  deadlineSignal,
  flushPendingSource,
  getRestorableCheckpoint,
  getResponseMessage,
  mapMessageId,
  onFinish,
  onRelease,
  processor,
  remapChunk,
  deferredRunFinishedChunks,
  rawArgumentsByIncompleteToolCallId,
  toolCallsWithCompleteInput,
  runState,
  getTurnSpend,
  getProducedAnswer,
  announceBeforeFailure,
  terminal,
}: StreamSettlementOptions) => {
  /**
   * Store the answer so far of a read released to another task instead of
   * an outcome: the adopter continues the message and settles the turn, so
   * nothing here ends it or closes it for viewers. Finalizing only captures
   * the message as it stands.
   */
  const release = async (): Promise<void> => {
    terminal.state = "settled";
    finalizeResponseProcessor(processor);
    const store =
      onRelease ?? panic("A released turn's processor has no release");
    await store(
      releasedAnswer(
        mapMessageId(ASSISTANT_RESPONSE_MESSAGE_ID_SENTINEL),
        getResponseMessage(),
      ),
    );
  };
  const admissionCut = () =>
    chatTurnRunCutOf(abortSignal.reason) === "admission-lost";
  const admissionLost = () =>
    admissionCut() && !isCutByStopOrOwnerLoss(runSignal);
  const admissionCutByControl = () =>
    admissionCut() && isCutByStopOrOwnerLoss(runSignal);
  const cutShortOutcome = () =>
    chatCutShortOutcome({
      abortSignal: streamControlSignal(abortSignal, runSignal),
      deadlineSignal,
    });
  const admissionLossOutcome = (): ChatTurnOutcome => {
    const outcome = resolveAdmissionLossOutcome({
      deferredRunFinishedChunks,
      getRestorableCheckpoint,
      getResponseMessage,
      processor,
      producedAnswer: getProducedAnswer(),
      toolCallsWithCompleteInput,
    });
    if (
      outcome.type !== "failed" ||
      outcome.error === "empty_completion" ||
      !ActionAdmissionError.is(abortSignal.reason)
    ) {
      return outcome;
    }
    return {
      type: "failed",
      error: outcome.error,
      refusal: actionAdmissionRefusal(abortSignal.reason),
    };
  };
  /** What the source still holds back, given its ids as every chunk read from
   *  the source is. */
  const heldChunks = (): PublicStreamChunk[] =>
    arrayOrEmpty(flushPendingSource?.()).map(remapChunk);
  /** Stores how the turn ended. What comes back is stored text, and the
   *  results of calls it closed, that viewers have not been sent yet. */
  const terminalize = async ({
    finished = [],
    flushProcessor = false,
    outcome,
  }: {
    finished?: CloseAnswerCallsOptions["finished"];
    flushProcessor?: boolean;
    outcome: ChatTurnOutcome;
  }): Promise<PublicStreamChunk[]> => {
    if (terminal.state === "settled") {
      return [];
    }
    // Text held back until it can be read whole is the answer's however the
    // turn ends. A source that ends by itself has released its own.
    const held = heldChunks();
    for (const chunk of held) {
      trackIncompleteToolCallInput(chunk, rawArgumentsByIncompleteToolCallId);
      processor.processChunk(chunk);
    }
    if (flushProcessor || held.length > 0) {
      finalizeResponseProcessor(processor);
    }
    // An empty completion is a provider outcome: the model streamed no
    // answer. A run that streamed one cannot be one; losing that answer
    // between the stream and the persistence processor is a defect in this
    // pipeline, so it must not be graded as an anticipated provider state.
    if (
      (outcome.type === "completed" ||
        outcome.type === "awaiting-user" ||
        outcome.type === "paused") &&
      getProducedAnswer() &&
      (getResponseMessage()?.parts.length ?? 0) === 0
    ) {
      panic(
        "Persistence processor dropped an assistant turn that streamed an answer",
      );
    }
    const { message: responseMessage, results } = closeAnswerCalls({
      finished,
      message: isStoppedOutcome(outcome)
        ? restoreInterruptedToolCallInputs(
            getResponseMessage(),
            rawArgumentsByIncompleteToolCallId,
          )
        : getResponseMessage(),
      outcome,
    });
    const checkpoint = admissionLost()
      ? getRestorableCheckpoint?.()
      : undefined;
    const terminalResponseMessage =
      checkpoint === undefined
        ? createTerminalResponseMessage({
            mapMessageId,
            outcome,
            producedAnswer: getProducedAnswer(),
            responseMessage,
            turnSpend: getTurnSpend(),
            usage: runState.usage,
            localRunContext: runState.localRunContext,
            localRunModel: runState.localRunModel,
          })
        : attachTerminalTurnOutcome({
            message: checkpoint,
            turnOutcome: outcome,
          });
    terminal.state = "settled";
    await onFinish({ outcome, responseMessage: terminalResponseMessage });
    return checkpoint === undefined ? [...held, ...results] : [];
  };
  const admissionFailureChunks = function* (
    outcome: ChatTurnOutcome,
  ): Generator<PublicStreamChunk> {
    if (outcome.type !== "failed" || outcome.refusal === undefined) {
      return;
    }
    const refusal = outcome.refusal;
    yield* announceBeforeFailure();
    yield runErrorNow({
      code: refusal.code,
      message: refusal.message,
      rawEvent: refusal,
    });
  };
  /**
   * End the stream for a lost admission, or a control cut that also cut it:
   * the outcome stored, then what the run deferred and the refusal.
   */
  const endForAdmission =
    async function* (): AsyncGenerator<PublicStreamChunk> {
      const outcome = admissionCutByControl()
        ? cutShortOutcome()
        : admissionLossOutcome();
      yield* await terminalize({
        flushProcessor: admissionCutByControl(),
        outcome,
      });
      yield* deferredRunFinishedChunks.splice(0);
      yield* admissionFailureChunks(outcome);
    };
  return {
    endForAdmission,
    release,
    admissionLost,
    admissionCutByControl,
    cutShortOutcome,
    admissionLossOutcome,
    admissionFailureChunks,
    terminalize,
  };
};

type PersistenceRunState = {
  cancelled: boolean;
  /** What the turn's provider reported spending. */
  usage?: TokenUsage | undefined;
  /** The last run's context report is the one the next turn starts from. */
  localRunContext?: ChatLocalRunContext | undefined;
  /** The last run's models: a later run of the turn may have been rerouted. */
  localRunModel?: ChatLocalRunModel | undefined;
};

type ProcessPersistenceChunkOptions = {
  responseMessageId: SafeId<"chatMessage">;
  sourceChunk: PublicStreamChunk;
  deferredRunFinishedChunks: PublicStreamChunk[];
  processor: ChatStreamProcessor;
  runState: PersistenceRunState;
  partProvenance: SnapshotPartReconciler;
};

type PersistenceChunkResult =
  | { type: "deferred" }
  | { type: "iteration"; chunks: PublicStreamChunk[] }
  | {
      type: "chunk";
      chunk: PublicStreamChunk;
      lifecycle: ReturnType<typeof tanStackStreamEventLifecycle>;
      resumeChunks: PublicStreamChunk[];
    };

type SnapshotProcessorOptions = Pick<
  ProcessPersistenceChunkOptions,
  "responseMessageId" | "processor" | "partProvenance"
>;

type MessagesSnapshotChunk = Extract<
  PublicStreamChunk,
  { type: EventType.MESSAGES_SNAPSHOT }
>;

type ProcessSnapshotChunkOptions = SnapshotProcessorOptions & {
  chunk: MessagesSnapshotChunk;
};

/**
 * TanStack AI (0.65.1) answers an approved call it has not executed yet with
 * a placeholder tool row (`uiMessagesToWire` / `uiMessageToModelMessages` in
 * `@tanstack/ai`), and the interrupt MESSAGES_SNAPSHOT that hands an
 * approved client tool to the browser carries it. Folded into UI parts, the
 * placeholder becomes the call's complete output: the browser would treat the
 * call as already run, and the tool's output schema rejects it at persistence.
 * The SDK exports no type for the row, so it is matched by its exact shape.
 */
const approvedPendingExecutionSchema = v.strictObject({
  approved: v.literal(true),
  message: v.string(),
  pendingExecution: v.literal(true),
});

const isApprovedPendingExecutionRow = (
  message: MessagesSnapshotChunk["messages"][number],
): boolean => {
  if (message.role !== "tool" || typeof message.content !== "string") {
    return false;
  }
  const parsed = parseToolResultContent({
    content: message.content,
    metadata: message.metadata,
  });
  return (
    parsed.type === "json" && v.is(approvedPendingExecutionSchema, parsed.value)
  );
};

/** Keep an approved, not yet executed call approval-responded with input only,
 *  still owed its real result, on every processor that reads the snapshot. */
const withoutApprovedPendingExecutionRows = (
  chunk: MessagesSnapshotChunk,
): MessagesSnapshotChunk =>
  chunk.messages.some(isApprovedPendingExecutionRow)
    ? {
        ...chunk,
        messages: chunk.messages.filter(
          (message) => !isApprovedPendingExecutionRow(message),
        ),
      }
    : chunk;

const processPersistenceSnapshot = ({
  chunk: sourceChunk,
  processor,
  responseMessageId,
  partProvenance,
}: ProcessSnapshotChunkOptions) => {
  let chunk = withoutApprovedPendingExecutionRows(sourceChunk);
  const preservesPartLayout = chunk.messages.some(
    (message) => message.id === responseMessageId && "parts" in message,
  );
  const previous = processor
    .getMessages()
    .find(({ id }) => id === responseMessageId);
  // History-only snapshots must preserve the in-flight response on both
  // processors. Feed its streamed parts through the same reconciliation
  // path as a snapshot that already includes this turn.
  if (
    previous?.role === "assistant" &&
    !chunk.messages.some(
      ({ id, role }) => id === responseMessageId && role === "assistant",
    )
  ) {
    chunk = {
      ...chunk,
      messages: [
        ...chunk.messages,
        { ...previous, role: "assistant", content: "" },
      ],
    };
  }
  // A snapshot can carry resumed results without corresponding deltas.
  // Only a snapshot with this turn can reactivate the owning response.
  if (
    chunk.messages.some(
      ({ id, role }) => id === responseMessageId && role === "assistant",
    )
  ) {
    processor.processChunk(chunk);
    const snapshot = processor
      .getMessages()
      .find(({ id }) => id === responseMessageId);
    if (previous !== undefined && snapshot !== undefined) {
      // Model history cannot reconstruct the streamed transcript's text,
      // reasoning placement. Keep that transcript
      // and reconcile the presentation state available only in snapshots.
      const parts = partProvenance.reconcile({
        previous,
        snapshot,
        preservesPartLayout,
        parseResultOutput: (result) => parseToolResultContent(result).value,
      });
      chunk = {
        ...chunk,
        messages: chunk.messages.flatMap((message, index, messages) => {
          // These results are now in the assistant's UI parts. Keeping the
          // wire tool rows would make the SDK append them a second time.
          if (
            message.role === "tool" &&
            parts.some(
              (part) =>
                part.type === "tool-result" &&
                part.toolCallId === message.toolCallId,
            )
          ) {
            return [];
          }
          if (
            message.role === "reasoning" &&
            messages
              .slice(index + 1)
              .find((candidate) => candidate.role !== "reasoning")?.id ===
              responseMessageId
          ) {
            return [];
          }
          return [
            message.id === responseMessageId && message.role === "assistant"
              ? { ...message, parts }
              : message,
          ];
        }),
      };
      processor.processChunk(chunk);
      partProvenance.adoptSnapshot(
        parts,
        processor.getMessages().find(({ id }) => id === responseMessageId)
          ?.parts ?? panic("Reconciled snapshot lost its response"),
      );
    } else if (snapshot !== undefined) {
      for (const part of snapshot.parts) {
        partProvenance.snapshot(part);
      }
    }
    // Snapshots reset run state; the deferred finish still needs the
    // owning assistant active to capture the complete turn. An empty delta
    // resumes the SDK's accumulator from the retained parts; START would
    // create an empty accumulator that truncates the next text delta.
    const beforeResume = arrayOrEmpty(
      processor.getMessages().find(({ id }) => id === responseMessageId)?.parts,
    );
    processor.processChunk({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: responseMessageId,
      delta: "",
    });
    partProvenance.observe(
      beforeResume,
      arrayOrEmpty(
        processor.getMessages().find(({ id }) => id === responseMessageId)
          ?.parts,
      ),
    );
  }
  return chunk;
};

/** The turn's messages as they stand, its answer with `parts`. */
const answerSnapshot = ({
  parts,
  processor,
  responseMessageId,
}: Pick<SnapshotProcessorOptions, "processor" | "responseMessageId"> & {
  parts: UIMessage["parts"];
}): MessagesSnapshotChunk => ({
  type: EventType.MESSAGES_SNAPSHOT,
  messages: processor.getMessages().flatMap((message) => {
    const partsForMessage =
      message.id === responseMessageId ? parts : message.parts;
    switch (message.role) {
      case "activity":
        return uiMessagesToWire([message], { includeActivity: true }).map(
          (wire) => ({
            ...wire,
            parts: partsForMessage,
          }),
        );
      case "assistant":
      case "system":
      case "user":
        return [
          {
            ...message,
            role: message.role,
            content: partsForMessage
              .flatMap((part) => (part.type === "text" ? [part.content] : []))
              .join(""),
            parts: partsForMessage,
          },
        ];
      default:
        message.role satisfies never;
        return panic("Unhandled UI message role in a reconciled snapshot");
    }
  }),
});

/**
 * Whether the answer's next words start a part of their own although a
 * reader may still write on the text before it. The SDK writes text through a
 * buffer that a call or a new thought ends, and a result does not.
 */
const holdsTextBeforeResult = (parts: UIMessage["parts"]): boolean => {
  const last = parts.at(-1);
  return (
    last !== undefined &&
    last.type !== "text" &&
    last.type !== "thinking" &&
    parts.findLastIndex(({ type }) => type === "text") >
      parts.findLastIndex(({ type }) => type === "tool-call")
  );
};

type ProcessDeltaChunkOptions = SnapshotProcessorOptions & {
  chunk: PublicStreamChunk;
};

const processPersistenceDelta = ({
  chunk: sourceChunk,
  processor,
  responseMessageId,
  partProvenance,
}: ProcessDeltaChunkOptions) => {
  let chunk = sourceChunk;
  const resumeChunks: PublicStreamChunk[] = [];
  const answerParts = () =>
    arrayOrEmpty(
      processor.getMessages().find(({ id }) => id === responseMessageId)?.parts,
    );
  /** Put `resumed` before the chunk, for this processor and every reader. */
  const resume = (resumed: PublicStreamChunk) => {
    processor.processChunk(resumed);
    resumeChunks.push(resumed);
  };
  /** Put the answer at `parts`, for this processor and every reader. */
  const standAt = (parts: UIMessage["parts"]) => {
    resume(answerSnapshot({ parts, processor, responseMessageId }));
    const standing = answerParts();
    partProvenance.adoptSnapshot(parts, standing);
    return standing;
  };
  let before = answerParts();
  if (
    chunk.type === EventType.TEXT_MESSAGE_CONTENT &&
    chunk.messageId === responseMessageId &&
    holdsTextBeforeResult(before)
  ) {
    before = standAt(before);
  }
  // Snapshots clear SDK transient routing maps. Rehydrate only a call
  // that is still collecting input, immediately before its next delta;
  // send the same repair to the client so live and persistence agree.
  if (
    (chunk.type === EventType.TOOL_CALL_ARGS ||
      chunk.type === EventType.TOOL_CALL_END) &&
    !processor.getState().toolCalls.has(chunk.toolCallId)
  ) {
    const { toolCallId } = chunk;
    const call = before.find(
      (part) => part.type === "tool-call" && part.id === toolCallId,
    );
    if (
      call?.type === "tool-call" &&
      (call.state === "awaiting-input" || call.state === "input-streaming")
    ) {
      resume({
        type: EventType.TOOL_CALL_START,
        parentMessageId: responseMessageId,
        toolCallId: call.id,
        toolCallName: call.name,
        ...(isRecord(call.metadata) ? { metadata: call.metadata } : {}),
      });
      if (call.arguments.length > 0) {
        resume({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId: call.id,
          delta: call.arguments,
        });
      }
    }
  }
  processor.processChunk(chunk);
  const after = answerParts();
  const parts = partProvenance.reconcileDelta({ before, after, chunk });
  if (parts === after) {
    partProvenance.observe(before, after);
    return { chunk, resumeChunks };
  }
  // The SDK wrote the delta over another part. Words are written again, onto
  // the parts as they stood, so they reach every reader as a delta. A thought
  // is placed by a step key only its writer holds: its snapshot includes it,
  // and an empty delta opens the answer again.
  const writesText = chunk.type === EventType.TEXT_MESSAGE_CONTENT;
  if (!writesText) {
    partProvenance.observe(before, parts);
    chunk = {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: responseMessageId,
      delta: "",
    };
  }
  const standing = standAt(writesText ? before : parts);
  processor.processChunk(chunk);
  partProvenance.observe(standing, answerParts());
  return { chunk, resumeChunks };
};

/** Whether a run finished one step of its tool loop, not its answer. */
const endsToolStep = (chunk: PublicStreamChunk): boolean =>
  chunk.type === EventType.RUN_FINISHED &&
  finishReasonOf(chunk) === "tool_calls";

const processPersistenceChunk = ({
  responseMessageId,
  sourceChunk,
  deferredRunFinishedChunks,
  processor,
  runState,
  partProvenance,
}: ProcessPersistenceChunkOptions): PersistenceChunkResult => {
  if (
    sourceChunk.type === EventType.RUN_STARTED &&
    deferredRunFinishedChunks.length > 0
  ) {
    // A later run in the same turn. What the client and the persistence
    // processor see depends on whether B is a new run or another iteration
    // of A; the client receives FINISH(A) before START(B), never after it.
    //
    // TanStack reuses one runId across the model iterations of a request
    // (server tool executed, model called again). An intermediate finish
    // with that same id would empty the processor's active-run set,
    // finalize the shared assistant message, and leave a tool-only B (no
    // TEXT_MESSAGE_START to reactivate it) appended to an inactive message
    // that `onStreamEnd` never reports: the client-tool call is visible
    // live but missing from the persisted turn. An intermediate finish
    // never carries an interrupt (an interrupt ends the run), so the
    // processor loses nothing by seeing only the terminal finish.
    //
    // A run with a different id must close the prior run for the processor,
    // but only after B is registered, so the shared assistant message stays
    // active across both.
    const priorRunFinishedChunks = deferredRunFinishedChunks.splice(0);
    const isSameRunIteration = priorRunFinishedChunks.every(
      (chunk) =>
        chunk.type === EventType.RUN_FINISHED &&
        chunk.runId === sourceChunk.runId,
    );
    const before = arrayOrEmpty(
      processor.getMessages().find(({ id }) => id === responseMessageId)?.parts,
    );
    processor.processChunk(sourceChunk);
    if (!isSameRunIteration) {
      for (const chunk of priorRunFinishedChunks) {
        processor.processChunk(chunk);
      }
    }
    partProvenance.observe(
      before,
      arrayOrEmpty(
        processor.getMessages().find(({ id }) => id === responseMessageId)
          ?.parts,
      ),
    );
    return {
      type: "iteration",
      // A client takes a finish that ends no tool step as the end of its run,
      // so a run that a second model continues reaches the client as one run.
      chunks:
        isSameRunIteration && !priorRunFinishedChunks.every(endsToolStep)
          ? []
          : [...priorRunFinishedChunks, sourceChunk],
    };
  }
  const chunk =
    sourceChunk.type === EventType.RUN_ERROR
      ? normalizeRunErrorChunk(sourceChunk)
      : sourceChunk;
  const lifecycle = tanStackStreamEventLifecycle(chunk);
  if (isRunFinishedOutcome(lifecycle)) {
    runState.cancelled ||= lifecycle === "cancelled";
    if (chunk.type !== EventType.RUN_FINISHED) {
      panic("Unhandled TanStack completed stream event");
    }
    if (chunk.usage) {
      runState.usage = tokenUsageFromTerminalChunk(chunk);
    }
    runState.localRunContext =
      localRunContextFromChunk(chunk) ?? runState.localRunContext;
    runState.localRunModel =
      localRunModelFromChunk(chunk) ?? runState.localRunModel;
    // TanStack's agent loop can emit continuation events after a model
    // run finishes, notably `approval-requested` for a gated server tool.
    // The client already receives RUN_FINISHED only after the source is
    // drained; keep the server-side processor on that same ordering too.
    // Processing this now would finalize `responseMessage` before the
    // later approval event changes the tool call from `input-complete` to
    // `approval-requested`, persisting a turn that hydration then treats
    // as interrupted.
    deferredRunFinishedChunks.push(chunk);
    return { type: "deferred" };
  }
  const reconciled =
    chunk.type === EventType.MESSAGES_SNAPSHOT
      ? {
          chunk: processPersistenceSnapshot({
            chunk,
            processor,
            responseMessageId,
            partProvenance,
          }),
          resumeChunks: [],
        }
      : processPersistenceDelta({
          chunk,
          processor,
          responseMessageId,
          partProvenance,
        });
  return { type: "chunk", lifecycle, ...reconciled };
};

type ObserveSnapshotAnswerOptions = Pick<
  ProcessPersistenceChunkOptions,
  "sourceChunk" | "responseMessageId" | "processor"
> & {
  producedAnswer: boolean;
  initial: UIMessage | undefined;
};

const observeSnapshotAnswer = ({
  producedAnswer,
  sourceChunk,
  responseMessageId,
  processor,
  initial,
}: ObserveSnapshotAnswerOptions) => {
  if (producedAnswer || sourceChunk.type !== EventType.MESSAGES_SNAPSHOT) {
    return producedAnswer;
  }
  if (
    !sourceChunk.messages.some(
      (message) => message.id === responseMessageId && "parts" in message,
    )
  ) {
    return false;
  }
  const message = processor
    .getMessages()
    .find(({ id }) => id === responseMessageId);
  return (
    message !== undefined && snapshotMessageAddsAnswer({ message, initial })
  );
};

type FailedRunDetailsOptions = {
  chunk: PublicStreamChunk;
  sourceChunk: PublicStreamChunk;
};

const failedRunDetails = ({ chunk, sourceChunk }: FailedRunDetailsOptions) => {
  if (
    chunk.type !== EventType.RUN_ERROR ||
    sourceChunk.type !== EventType.RUN_ERROR
  ) {
    panic("Unhandled TanStack failed stream event");
  }
  const providerDiagnostic = providerDiagnosticFromChunk(chunk);
  const limit = localRunLimitFromChunk(chunk);
  const harness = chatLocalRunFailedHarnessOf(chunk.metadata);
  return {
    chunk,
    usage: tokenUsageFromTerminalChunk(chunk),
    outcome: {
      type: "failed",
      error: classifyRunErrorChunk(sourceChunk),
      ...(providerDiagnostic === undefined ? {} : { providerDiagnostic }),
      ...(limit === undefined ? {} : { limitResetsAt: limit.resetsAt }),
      ...(harness === null ? {} : { harness }),
    } as const satisfies ChatTurnOutcome,
  };
};

const SOURCE_CLEANUP_AFTER_CUT_FAILURE = failureSink({
  event: "chat.source_cleanup_after_cut_failed",
  expected: [],
});

type ReadSourceUntilCutArgs = Pick<
  ProcessServerChatStreamProps,
  "initialMessages" | "mapMessageId" | "source"
> & { signal: AbortSignal };

const mapChunks = async function* (
  source: AsyncIterable<PublicStreamChunk>,
  map: (chunk: PublicStreamChunk) => PublicStreamChunk,
): AsyncIterable<PublicStreamChunk> {
  for await (const chunk of source) {
    yield map(chunk);
  }
};

/** A provider that ignores cancellation cannot hold the turn's settlement.
 * @yields Source chunks until the run is cut short.
 */
const readSourceUntilCut = async function* ({
  initialMessages,
  mapMessageId,
  source,
  signal,
}: ReadSourceUntilCutArgs): AsyncIterable<Result<PublicStreamChunk, unknown>> {
  const cancellation = new AIGenerationCancelledError({
    message: "Chat source iteration was cancelled",
  });
  const isRunCut = () => signal.aborted;
  const iterator = ensureAssistantMessageStart({
    getOrCreateMessageId: () =>
      mapMessageId(ASSISTANT_RESPONSE_MESSAGE_ID_SENTINEL),
    source: keepDeniedApprovalsOnScreen({
      deniedApprovals: findDeniedApprovals(initialMessages),
      source,
    }),
  })[Symbol.asyncIterator]();
  let ended = false;
  try {
    while (true) {
      if (isRunCut()) {
        yield Result.err(cancellation);
        return;
      }
      const next = Result.tryPromise({
        try: async () => await iterator.next(),
        catch: (error: unknown) => error,
      });
      const raced = await Result.tryPromise({
        try: async () =>
          await withTimeout(async () => await next, {
            label: "chat source iteration",
            signal,
            timeoutMs: 0,
          }),
        catch: (error: unknown) => error,
      });
      if (Result.isError(raced)) {
        yield Result.err(isRunCut() ? cancellation : raced.error);
        return;
      }
      const read = raced.value;
      if (Result.isError(read)) {
        yield Result.err(read.error);
        return;
      }
      const step = read.value;
      if (step.done) {
        ended = true;
        return;
      }
      yield Result.ok(step.value);
    }
  } finally {
    if (!ended && iterator.return !== undefined) {
      if (isRunCut()) {
        // Async generator return waits for its outstanding next. Request
        // cleanup, but let settlement finish while an uncooperative next is
        // still blocked; the race already observes that next's rejection.
        // loss-ok: the source to close lives in this process and ends with it
        detached(
          async () =>
            Result.tryPromise(async () => await iterator.return?.()).then(
              (result) => {
                if (Result.isError(result)) {
                  observeFailure(result.error, {
                    sink: SOURCE_CLEANUP_AFTER_CUT_FAILURE,
                  });
                }
                return undefined;
              },
            ),
          "chat.source-cleanup-after-cut",
        );
      } else {
        await iterator.return();
      }
    }
  }
};

const createClientAssistantOwner = (responseMessageId: string) => {
  let state: "active" | "inactive" = "inactive";
  return {
    announceBeforeFailure: (): StreamChunk[] =>
      state === "active" ? [] : [assistantMessageStartChunk(responseMessageId)],
    observeChunk: (chunk: PublicStreamChunk) => {
      if (chunk.type === EventType.MESSAGES_SNAPSHOT) {
        state = "inactive";
        return;
      }
      if (
        chunk.type === EventType.TEXT_MESSAGE_START ||
        chunk.type === EventType.TEXT_MESSAGE_CONTENT ||
        chunk.type === EventType.REASONING_MESSAGE_CONTENT ||
        chunk.type === EventType.TOOL_CALL_START
      ) {
        state = "active";
      }
    },
  };
};

const finalizeCompletedSource = (
  processor: ChatStreamProcessor,
  finishedChunks: readonly PublicStreamChunk[],
): void => {
  for (const chunk of finishedChunks) {
    processor.processChunk(chunk);
  }
  // The source is drained, so the turn is over. A finish that reports
  // `tool_calls` leaves the processor waiting for the next iteration of the
  // agent loop, and an iteration that never comes would leave the assistant
  // message unfinalized and `onStreamEnd` unfired: the turn a client tool or
  // an approval is waiting on would read as an empty completion. Finalizing
  // is what ends the message; it is the same call the SDK makes when it
  // drives the stream itself, and repeating it later is a no-op.
  processor.finalizeStream();
};

const reportCancelledStreamFailure = (
  error: unknown,
  kind: AIErrorKind,
): void => {
  // Run control cancellation is expected; retain other upstream failures
  // that arrive during cancellation.
  if (AIGenerationCancelledError.is(error)) {
    return;
  }
  captureError(
    error,
    handlerErrorContext(`chat.processServerChatStream.${kind}`, { kind }),
  );
};
/** The approved client calls a resumed message holds, those of its suspended
 *  sub-agents included. Their input completed in the run that asked for
 *  approval; the resumed run hands them to the client without streaming that
 *  input again. */
const approvedCallIdsOf = (message: ChatMessage | undefined): Set<string> =>
  new Set(
    answerableToolCalls(arrayOrEmpty(message?.parts)).flatMap((part) =>
      isApprovedClientCallAwaitingResult(part) ? [part.id] : [],
    ),
  );

/**
 * The chunks that close a drained run: a paused turn's outcome on the live
 * message first (the provider finish does not carry it), then the run's
 * deferred finish.
 */
const closingChunks = function* (
  outcome: ChatTurnOutcome,
  messageId: string,
  finished: readonly PublicStreamChunk[],
): Generator<PublicStreamChunk> {
  if (outcome.type === "paused") {
    yield {
      type: EventType.TEXT_MESSAGE_END,
      messageId,
      metadata: { turnOutcome: outcome },
    } as const satisfies PublicStreamChunk;
  }
  yield* finished;
};

/**
 * Open the released answer this read writes on, and say whether there is one:
 * the answer a released read stored is this turn's, so a read that only ends
 * it completes the turn. Open from the start, it is what every ending reports,
 * one that added nothing included, and the next words join the ones it holds.
 */
const openReleasedAnswer = (
  processor: ChatStreamProcessor,
  released: ChatMessage | undefined,
): boolean => {
  if (released === undefined || released.parts.length === 0) {
    return false;
  }
  processor.processChunk({
    type: EventType.TEXT_MESSAGE_CONTENT,
    messageId: released.id,
    delta: "",
  });
  return true;
};

/**
 * `source` without the marker a read released to another task ends with
 * (`CHAT_TURN_RELEASED_EVENT`), and whether it ended so.
 */
const withoutReleaseMarker = (source: AsyncIterable<PublicStreamChunk>) => {
  const seen = { released: false };
  return {
    released: () => seen.released,
    source: (async function* (): AsyncIterable<PublicStreamChunk> {
      for await (const chunk of source) {
        if (isChatTurnReleasedChunk(chunk)) {
          seen.released = true;
          continue;
        }
        yield chunk;
      }
    })(),
  };
};

/**
 * The answer so far of a read released to another task: the processor's
 * message as it stands under the turn's id, empty when nothing was shown yet.
 */
const releasedAnswer = (
  id: SafeId<"chatMessage">,
  current: ChatMessage | null,
): PersistableChatMessage =>
  current === null
    ? toPersistableChatMessage({ id, parts: [], role: "assistant" })
    : toPersistableChatMessage({
        id,
        parts: current.parts,
        role: "assistant",
        ...(current.metadata === undefined
          ? {}
          : { metadata: current.metadata }),
      });

export const processServerChatStream = async function* ({
  abortSignal,
  dismissesAwaited = false,
  runSignal = abortSignal,
  reportSnapshotFailure,
  getRestorableCheckpoint,
  deadlineSignal,
  flushPendingSource,
  getResponseMessage,
  initialMessages,
  mapMessageId,
  onFinish,
  onRelease,
  answerSoFar = "none",
  processor,
  source,
  turnBudget,
}: ProcessServerChatStreamProps): AsyncIterable<PublicStreamChunk> {
  const deferredRunFinishedChunks: PublicStreamChunk[] = [];
  const runState: PersistenceRunState = { cancelled: false };
  const responseMessageId = mapMessageId(
    ASSISTANT_RESPONSE_MESSAGE_ID_SENTINEL,
  );
  // Snapshots clear the SDK owner; failures must reassert the same message.
  const clientAssistantOwner = createClientAssistantOwner(responseMessageId);
  const initialResponseMessage = initialMessages.find(
    ({ id }) => id === responseMessageId,
  );
  const partProvenance = new SnapshotPartReconciler(
    arrayOrEmpty(initialResponseMessage?.parts),
    reportSnapshotFailure,
  );
  // Source deltas or new content in an explicit UI snapshot establish an
  // answer. Continuation history alone cannot make an empty run successful.
  let producedAnswer = openReleasedAnswer(
    processor,
    answerSoFar === "released" ? initialResponseMessage : undefined,
  );
  const releasable = withoutReleaseMarker(source);
  const rawArgumentsByIncompleteToolCallId = new Map<string, string>();
  const toolCallsWithCompleteInput = approvedCallIdsOf(initialResponseMessage);
  // One accepted turn has exactly one terminal callback. Set before awaiting
  // persistence so a callback failure cannot re-enter and double-write a
  // different outcome from catch/finally.
  const terminal: { state: "open" | "settled" } = { state: "open" };
  const remapChunk = createChunkMessageIdRemapper({
    existingMessageIds: new Set(initialMessages.map(({ id }) => id)),
    mapMessageId,
  });
  const {
    admissionLost,
    admissionCutByControl,
    cutShortOutcome,
    admissionLossOutcome,
    admissionFailureChunks,
    endForAdmission,
    release,
    terminalize,
  } = createStreamSettlement({
    abortSignal,
    runSignal,
    deadlineSignal,
    flushPendingSource,
    getRestorableCheckpoint,
    getResponseMessage,
    mapMessageId,
    onFinish,
    onRelease,
    processor,
    remapChunk,
    deferredRunFinishedChunks,
    rawArgumentsByIncompleteToolCallId,
    toolCallsWithCompleteInput,
    runState,
    getTurnSpend: () => turnBudget?.spend(),
    getProducedAnswer: () => producedAnswer,
    announceBeforeFailure: clientAssistantOwner.announceBeforeFailure,
    terminal,
  });
  try {
    for await (const sourceRead of readSourceUntilCut({
      initialMessages,
      mapMessageId,
      source: mapChunks(releasable.source, remapChunk),
      signal: runSignal,
    })) {
      if (Result.isError(sourceRead)) {
        const { error } = sourceRead;
        throw error;
      }
      const sourceChunk = sourceRead.value;
      trackIncompleteToolCallInput(
        sourceChunk,
        rawArgumentsByIncompleteToolCallId,
      );
      producedAnswer ||= chunkCarriesAnswer(sourceChunk);
      if (sourceChunk.type === EventType.TOOL_CALL_END) {
        toolCallsWithCompleteInput.add(sourceChunk.toolCallId);
      }
      if (
        sourceChunk.type === EventType.RUN_ERROR &&
        (admissionLost() || admissionCutByControl())
      ) {
        runState.usage =
          tokenUsageFromTerminalChunk(sourceChunk) ?? runState.usage;
        yield* endForAdmission();
        return;
      }
      const processed = processPersistenceChunk({
        responseMessageId,
        sourceChunk,
        deferredRunFinishedChunks,
        processor,
        runState,
        partProvenance,
      });
      if (processed.type === "deferred") {
        continue;
      }
      if (processed.type === "iteration") {
        yield* processed.chunks;
        continue;
      }
      const { chunk, lifecycle, resumeChunks } = processed;
      producedAnswer = observeSnapshotAnswer({
        producedAnswer,
        sourceChunk,
        responseMessageId,
        processor,
        initial: initialResponseMessage,
      });
      yield* resumeChunks;
      if (lifecycle === "failed") {
        const failure = failedRunDetails({ chunk, sourceChunk });
        runState.usage = failure.usage ?? runState.usage;
        yield* await terminalize({
          flushProcessor: true,
          outcome: failure.outcome,
        });
        yield* clientAssistantOwner.announceBeforeFailure();
        yield failure.chunk;
        return;
      }
      clientAssistantOwner.observeChunk(chunk);
      yield chunk;
    }

    if (releasable.released()) {
      await release();
      return;
    }
    if (admissionLost() || admissionCutByControl()) {
      yield* endForAdmission();
      return;
    }
    const finalRunFinishedChunks = deferredRunFinishedChunks.splice(0);
    finalizeCompletedSource(processor, finalRunFinishedChunks);
    const outcome = drainedRunOutcome({
      abortSignal: streamControlSignal(abortSignal, runSignal),
      deadlineSignal,
      dismissesAwaited,
      finalRunFinishedChunks,
      pause: turnBudget?.pause() ?? null,
      responseMessage: getResponseMessage(),
      runCancelled: runState.cancelled,
      toolCallsWithCompleteInput,
    });
    yield* await terminalize({ finished: finalRunFinishedChunks, outcome });
    yield* closingChunks(outcome, responseMessageId, finalRunFinishedChunks);
  } catch (error) {
    if (admissionLost()) {
      const outcome = admissionLossOutcome();
      yield* await terminalize({ outcome });
      yield* deferredRunFinishedChunks.splice(0);
      yield* admissionFailureChunks(outcome);
      return;
    }
    const kind = classifyAIError(error);
    if (abortSignal.aborted) {
      reportCancelledStreamFailure(error, kind);
      yield* await terminalize({
        flushProcessor: true,
        outcome: cutShortOutcome(),
      });
      return;
    }
    reportStreamFailure(error, {
      scope: { type: "handler", handlerId: "chat.streamRun" },
      kind,
      fingerprintKey: "chat.streamRun",
    });
    yield* await terminalize({
      flushProcessor: true,
      outcome: { type: "failed", error: kind },
    });
    yield* clientAssistantOwner.announceBeforeFailure();
    yield runErrorNow(aiRunFailure(kind));
  } finally {
    // Stop, budgets, ownership loss or transport failure can return the
    // generator before natural completion. Preserve its accumulated message.
    if (terminal.state === "open") {
      await terminalize({
        flushProcessor: true,
        outcome: admissionLost() ? admissionLossOutcome() : cutShortOutcome(),
      });
    }
  }
};

type ProcessTurnForPersistenceProps = Omit<
  ProcessServerChatStreamProps,
  | "getResponseMessage"
  | "initialMessages"
  | "mapMessageId"
  | "processor"
  | "turnBudget"
> & {
  /** Every persisted turn runs under its budget. */
  turnBudget: Pick<ChatTurnBudgetRun, "pause" | "spend">;
  /** The history the run starts from: the messages it may continue. */
  initialMessages: ChatMessage[];
  owningAssistantMessageId: SafeId<"chatMessage"> | undefined;
  /** Filled while the stream runs; read once the response message ends. */
  restorationPairs: readonly ChatAnonRestoration[];
  /** See `ProduceChatTurnOptions.beforeChunk`. */
  beforeChunk: ProduceChatTurnOptions["beforeChunk"];
};

/**
 * The one place a turn's stream becomes the assistant message `onFinish`
 * persists: the turn's message ids, the stream processor that accumulates the
 * message, and the capture of its final state. Every turn that persists runs
 * through this function inside `streamChat`, which the chat harness drives
 * too, so a change to what gets persisted cannot pass a test that wires its
 * own copy.
 */
const processTurnForPersistence = ({
  beforeChunk,
  visualOrigin,
  initialMessages,
  owningAssistantMessageId,
  restorationPairs,
  source,
  ...stream
}: ProcessTurnForPersistenceProps): AsyncIterable<PublicStreamChunk> => {
  const initialMessageIds = new Set(initialMessages.map(({ id }) => id));
  const processorRef: { current: ChatStreamProcessor | null } = {
    current: null,
  };
  const capture = (streamed: UIMessage): ChatMessage | null => {
    const allMessages =
      processorRef.current === null ? [] : processorRef.current.getMessages();
    const turnActivityParts = allMessages
      .filter(
        (entry) =>
          entry.role === "activity" && !initialMessageIds.has(entry.id),
      )
      .flatMap((entry) =>
        entry.parts.filter((part) => part.type === "activity"),
      );
    const streamedWithActivities =
      turnActivityParts.length === 0
        ? streamed
        : {
            ...streamed,
            parts: [...turnActivityParts, ...streamed.parts],
          };
    const convertedMessage = toChatMessage(
      withLocalRunFileParts(streamedWithActivities),
      visualOrigin,
    );
    return convertedMessage === null
      ? null
      : attachRestorationMetadata({
          message: withLocalRunAnswerMetadata(
            convertedMessage,
            streamedWithActivities,
          ),
          restorationPairs,
        });
  };
  const { processor, message } = createStreamMessageCapture({
    initialMessages,
    capture,
  });
  processorRef.current = processor;
  const mapMessageId = createTurnMessageIdMapper(owningAssistantMessageId);
  const readAnswer = (): ChatMessage | null => {
    const id = mapMessageId(ASSISTANT_RESPONSE_MESSAGE_ID_SENTINEL);
    const streamed = processor.getMessages().find((entry) => entry.id === id);
    return streamed === undefined ? null : capture(streamed);
  };
  return processServerChatStream({
    ...stream,
    source:
      beforeChunk === undefined
        ? source
        : mapChunks(source, (chunk) => {
            beforeChunk(readAnswer);
            return chunk;
          }),
    getResponseMessage: message,
    initialMessages,
    mapMessageId,
    processor,
  });
};

type FinishResponseMessageProps = {
  mapMessageId: MessageIdMapper;
  outcome: ChatTurnOutcome;
  /** Whether the run streamed an answer (see `processServerChatStream`). */
  producedAnswer: boolean;
  responseMessage: ChatMessage | null;
  /** What the turn has spent of its budget, which a later request of the
   *  same turn adds to. */
  turnSpend: ChatTurnSpend | undefined;
  usage: TokenUsage | undefined;
  localRunContext: ChatLocalRunContext | undefined;
  localRunModel: ChatLocalRunModel | undefined;
};

const createTerminalResponseMessage = ({
  mapMessageId,
  outcome,
  producedAnswer,
  responseMessage,
  turnSpend,
  usage,
  localRunContext,
  localRunModel,
}: FinishResponseMessageProps): PersistableTerminalAssistantMessage => {
  if (outcome.type === "completed" && !producedAnswer) {
    throw new ChatEmptyCompletionError({
      message: CHAT_EMPTY_COMPLETION_MESSAGE,
    });
  }
  // A turn waits on the user only for a call its message holds
  // (`drainedRunOutcome` reads the interaction off that message), so a
  // waiting turn without a message is a defect here, not a provider outcome.
  if (
    outcome.type === "awaiting-user" &&
    (responseMessage === null || responseMessage.parts.length === 0)
  ) {
    panic("A turn awaiting the user holds no message to wait on");
  }

  // A turn that failed before its first part still spent what the provider
  // reported, so the usage rides on the message it writes either way.
  const persistableMessage = attachUsageMetadata({
    message:
      responseMessage === null
        ? toPersistableChatMessage({
            id: mapMessageId(ASSISTANT_RESPONSE_MESSAGE_ID_SENTINEL),
            parts: [],
            role: "assistant",
          })
        : normalizeFinalAssistantMessageId({
            mapMessageId,
            message: responseMessage,
          }),
    usage,
  });
  return attachTerminalTurnOutcome({
    message:
      turnSpend === undefined &&
      localRunContext === undefined &&
      localRunModel === undefined
        ? persistableMessage
        : {
            ...persistableMessage,
            metadata: {
              ...persistableMessage.metadata,
              ...(turnSpend === undefined ? {} : { turnSpend }),
              ...(localRunContext === undefined ? {} : { localRunContext }),
              ...(localRunModel === undefined ? {} : { localRunModel }),
            },
          },
    turnOutcome: outcome,
  });
};

/**
 * The context report of a turn run on the member's computer, as the local
 * run's own reader checked it (`local-run-chunks.ts`), checked again here.
 */
const localRunContextFromChunk = (
  chunk: Extract<PublicStreamChunk, { type: EventType.RUN_FINISHED }>,
) => {
  const parsed = v.safeParse(
    chatLocalRunContextSchema,
    chunk.metadata?.[CHAT_LOCAL_RUN_CONTEXT_METADATA_KEY],
  );
  return parsed.success ? parsed.output : undefined;
};

/**
 * The models a turn run on the member's computer asked for and ran on, as the
 * local run's own reader checked them (`local-run-chunks.ts`), checked again.
 */
const localRunModelFromChunk = (
  chunk: Extract<PublicStreamChunk, { type: EventType.RUN_FINISHED }>,
) => {
  const parsed = v.safeParse(
    chatLocalRunModelSchema,
    chunk.metadata?.[CHAT_LOCAL_RUN_MODEL_METADATA_KEY],
  );
  return parsed.success ? parsed.output : undefined;
};

const finalizeResponseProcessor = (processor: ChatStreamProcessor): void => {
  try {
    processor.finalizeStream();
  } catch (error) {
    captureError(
      error,
      handlerErrorContext("chat.finalizeResponseProcessor", {
        kind: "aborted_stream_finish_failed",
      }),
    );
  }
};

type TransformOutgoingStreamProps = {
  boundary: ChatThirdPartyBoundary;
  initialRestorationPlaceholders: ReadonlySet<string>;
  /** The stored answer a released turn's read goes on with. */
  continuedAnswer?: ChatMessage | undefined;
  resolveAssistantTextRefs?: ((text: string) => string) | undefined;
  resolveAssistantToolInputRefs?: AssistantToolInputRefResolver | undefined;
  resolveAssistantToolOutputRefs?: AssistantToolOutputRefResolver | undefined;
  resolveAssistantValueRefs?: AssistantValueRefResolver | undefined;
  registerPendingFlush?: (flushPending: () => StreamChunk[]) => void;
  restorationPairs: ChatAnonRestoration[];
  source: AsyncIterable<PublicStreamChunk>;
  /** Server-owned facts written into the assistant's own text. */
  stamper?: ChatPassageStamper | undefined;
};

/**
 * The chunk with its text stamped. The transformer releases text only once
 * every `#stella-` href in it is whole, so a delta never splits a citation.
 */
/**
 * Rewrite every assistant text a snapshot carries, in place: the AG-UI
 * `content` string and the UI `parts` the server's snapshots extend it with.
 */
const forEachAssistantSnapshotText = (
  messages: unknown,
  visit: (text: string) => string,
): void => {
  if (!Array.isArray(messages)) {
    return;
  }
  for (const message of messages) {
    if (!isRecord(message) || message["role"] !== "assistant") {
      continue;
    }
    const content = message["content"];
    if (typeof content === "string") {
      message["content"] = visit(content);
    }
    const parts = message["parts"];
    if (!Array.isArray(parts)) {
      continue;
    }
    for (const part of parts) {
      if (
        isRecord(part) &&
        part["type"] === "text" &&
        typeof part["content"] === "string"
      ) {
        part["content"] = visit(part["content"]);
      }
    }
  }
};

/** The assistant text one chunk carries, and the chunk with it rewritten. */
type StampableChunk = {
  text: string;
  rewrite: (stamp: (text: string) => string) => StreamChunk;
};

/** Every assistant text a snapshot carries, in order. */
const snapshotAssistantText = (messages: unknown): string => {
  const texts: string[] = [];
  forEachAssistantSnapshotText(structuredClone(messages), (text) => {
    texts.push(text);
    return text;
  });
  return texts.join("\n");
};

/**
 * What of a chunk carries assistant text a stamp may rewrite, or null. Every
 * event type is named, so a new one has to say whether it carries answer text
 * before it can stream past the stamp unstamped.
 */
const stampableChunk = (chunk: StreamChunk): StampableChunk | null => {
  switch (chunk.type) {
    case EventType.TEXT_MESSAGE_CONTENT:
    case EventType.REASONING_MESSAGE_CONTENT:
      return {
        text: chunk.delta,
        rewrite: (stamp) => ({ ...chunk, delta: stamp(chunk.delta) }),
      };
    // Chunk events are held per message like content events, so a citation
    // split across two of them reaches the stamp whole.
    case EventType.TEXT_MESSAGE_CHUNK:
    case EventType.REASONING_MESSAGE_CHUNK: {
      const { delta } = chunk;
      return delta === undefined
        ? null
        : {
            text: delta,
            rewrite: (stamp) => ({ ...chunk, delta: stamp(delta) }),
          };
    }
    // A snapshot can be what a turn is stored from, so its answers carry the
    // same stamp as the deltas that built them.
    case EventType.MESSAGES_SNAPSHOT:
      return {
        text: snapshotAssistantText(chunk.messages),
        rewrite: (stamp) => {
          const messages = structuredClone(chunk.messages);
          forEachAssistantSnapshotText(messages, stamp);
          return { ...chunk, messages };
        },
      };
    case "ACTIVITY_DELTA" satisfies StreamChunk["type"]:
    case "ACTIVITY_SNAPSHOT" satisfies StreamChunk["type"]:
    case "CUSTOM" satisfies StreamChunk["type"]:
    case "TOOL_CALL_END" satisfies StreamChunk["type"]:
    case "TOOL_CALL_START" satisfies StreamChunk["type"]:
    case EventType.RAW:
    case EventType.REASONING_ENCRYPTED_VALUE:
    case EventType.REASONING_END:
    case EventType.REASONING_MESSAGE_END:
    case EventType.REASONING_MESSAGE_START:
    case EventType.REASONING_START:
    case EventType.RUN_ERROR:
    case EventType.RUN_FINISHED:
    case EventType.RUN_STARTED:
    case EventType.STATE_DELTA:
    case EventType.STATE_SNAPSHOT:
    case EventType.STEP_FINISHED:
    case EventType.STEP_STARTED:
    case EventType.SUBAGENT_ERROR:
    case EventType.SUBAGENT_FINISHED:
    case EventType.SUBAGENT_STARTED:
    case EventType.TEXT_MESSAGE_END:
    case EventType.TEXT_MESSAGE_START:
    case EventType.TOOL_CALL_ARGS:
    case EventType.TOOL_CALL_CHUNK:
    case EventType.TOOL_CALL_RESULT:
      return null;
    default:
      chunk satisfies never;
      return panic(`Unhandled stream chunk: ${String(chunk)}`);
  }
};

const stampedChunk = (
  chunk: StreamChunk,
  stamper: ChatPassageStamper,
): StreamChunk => stampableChunk(chunk)?.rewrite(stamper.stamp) ?? chunk;

const stampChunk = async (
  chunk: StreamChunk,
  stamper: ChatPassageStamper | undefined,
): Promise<StreamChunk> => {
  if (stamper === undefined) {
    return chunk;
  }
  const stampable = stampableChunk(chunk);
  if (stampable === null) {
    return chunk;
  }
  await stamper.prepare(stampable.text);
  return stampable.rewrite(stamper.stamp);
};

export const transformOutgoingStream = async function* ({
  boundary,
  initialRestorationPlaceholders,
  continuedAnswer,
  resolveAssistantTextRefs,
  resolveAssistantToolInputRefs,
  resolveAssistantToolOutputRefs,
  resolveAssistantValueRefs,
  registerPendingFlush,
  restorationPairs,
  source,
  stamper,
}: TransformOutgoingStreamProps): AsyncIterable<StreamChunk> {
  const transform = createOutgoingChunkTransformer({
    boundary,
    holdStellaHrefs: stamper !== undefined,
    initialRestorationPlaceholders,
    continuedAnswer,
    resolveAssistantTextRefs,
    resolveAssistantToolInputRefs,
    resolveAssistantToolOutputRefs,
    resolveAssistantValueRefs,
    restorationPairs,
  });
  // A cut-short turn flushes synchronously: its tail is stamped from what the
  // turn already resolved, and a decision it had not loses only its number.
  registerPendingFlush?.(() =>
    stamper === undefined
      ? transform.flush()
      : transform.flush().map((chunk) => stampedChunk(chunk, stamper)),
  );

  for await (const chunk of source) {
    for (const transformed of transform(chunk)) {
      yield await stampChunk(transformed, stamper);
    }
  }

  for (const flushed of transform.flush()) {
    yield await stampChunk(flushed, stamper);
  }
};

type TransformPersistenceVisibleStreamProps = Pick<
  TransformOutgoingStreamProps,
  | "boundary"
  | "initialRestorationPlaceholders"
  | "restorationPairs"
  | "source"
  | "stamper"
>;

type PersistenceVisibleStream = AsyncIterable<StreamChunk> & {
  flushPending: () => StreamChunk[];
};

/**
 * Deanonymize the processor's copy while preserving model-facing chat refs,
 * and stamp the server's facts into the assistant's text. The processor's
 * copy is what is stored and what the client stream is derived from, so a
 * stamp here reaches the stored answer, the live answer and every reload.
 */
export const transformPersistenceVisibleStream = ({
  boundary,
  initialRestorationPlaceholders,
  restorationPairs,
  source,
  stamper,
}: TransformPersistenceVisibleStreamProps): PersistenceVisibleStream => {
  let flushPending = (): StreamChunk[] => [];
  const transformed = transformOutgoingStream({
    boundary,
    initialRestorationPlaceholders,
    registerPendingFlush: (flush) => {
      flushPending = flush;
    },
    restorationPairs,
    source,
    stamper,
  });
  return {
    flushPending: () => flushPending(),
    [Symbol.asyncIterator]: () => transformed[Symbol.asyncIterator](),
  };
};

type TransformClientVisibleStreamProps = Pick<
  TransformOutgoingStreamProps,
  | "continuedAnswer"
  | "resolveAssistantTextRefs"
  | "resolveAssistantToolInputRefs"
  | "resolveAssistantToolOutputRefs"
  | "resolveAssistantValueRefs"
  | "source"
> & {
  /** Calls the history denied (see `findDeniedApprovals`). */
  deniedApprovals?: ReadonlyMap<string, DeniedApproval> | undefined;
  storedHistory: StoredHistory;
};

/**
 * Resolve refs only after the server-side processor has consumed its copy,
 * then present the calls the history denied as denied, built from the
 * resolved snapshot, and the rest of the history as stored.
 */
export const transformClientVisibleStream = ({
  deniedApprovals = new Map(),
  continuedAnswer,
  resolveAssistantTextRefs,
  resolveAssistantToolInputRefs,
  resolveAssistantToolOutputRefs,
  resolveAssistantValueRefs,
  source,
  storedHistory,
}: TransformClientVisibleStreamProps): AsyncIterable<StreamChunk> =>
  projectClientVisibleStream(
    presentStoredHistory({
      history: storedHistory,
      source: keepDeniedApprovalsOnScreen({
        deniedApprovals,
        source: transformOutgoingStream({
          boundary: { type: "raw" },
          initialRestorationPlaceholders: new Set(),
          continuedAnswer,
          resolveAssistantTextRefs,
          resolveAssistantToolInputRefs,
          resolveAssistantToolOutputRefs,
          resolveAssistantValueRefs,
          restorationPairs: [],
          source,
        }),
      }),
    }),
  );

const projectClientVisibleStream = async function* (
  source: AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk> {
  for await (const chunk of source) {
    yield clientVisibleStreamChunk(chunk);
  }
};

type OutgoingChunkTransformerOptions = {
  boundary: ChatThirdPartyBoundary;
  initialRestorationPlaceholders: ReadonlySet<string>;
  continuedAnswer?: ChatMessage | undefined;
  resolveAssistantTextRefs?: ((text: string) => string) | undefined;
  resolveAssistantToolInputRefs?: AssistantToolInputRefResolver | undefined;
  resolveAssistantToolOutputRefs?: AssistantToolOutputRefResolver | undefined;
  resolveAssistantValueRefs?: AssistantValueRefResolver | undefined;
  restorationPairs: ChatAnonRestoration[];
  /** Release text only once every `#stella-` href in it is whole. */
  holdStellaHrefs?: boolean | undefined;
};

/** A content event whose delta the transformer may hold back in part. */
type HeldContentChunk = Extract<
  StreamChunk,
  {
    type:
      | EventType.REASONING_MESSAGE_CONTENT
      | EventType.TEXT_MESSAGE_CONTENT
      | EventType.TOOL_CALL_ARGS;
  }
>;

/**
 * The fields that route a content event to the run that produced it: a child
 * run's `subagentRunId`, which the engine sets on each of that run's events.
 * A released delta that lost it would land in the parent's message.
 */
const routingOf = (chunk: HeldContentChunk): { subagentRunId?: string } => {
  const subagentRunId: unknown = Reflect.get(chunk, "subagentRunId");
  return typeof subagentRunId === "string" ? { subagentRunId } : {};
};

/** An event whose text arrives in message chunks without an END of its own. */
type TextLikeChunk = Extract<
  StreamChunk,
  { type: EventType.TEXT_MESSAGE_CHUNK | EventType.REASONING_MESSAGE_CHUNK }
>;

const createOutgoingChunkTransformer = ({
  boundary,
  initialRestorationPlaceholders,
  continuedAnswer,
  resolveAssistantTextRefs,
  resolveAssistantToolInputRefs,
  resolveAssistantToolOutputRefs,
  resolveAssistantValueRefs,
  restorationPairs,
  holdStellaHrefs = false,
}: OutgoingChunkTransformerOptions) => {
  // Held text with the event it came from, so what is released later keeps
  // that event's routing (`routingOf`).
  const buffers = new Map<string, { chunk: HeldContentChunk; text: string }>();
  const emittedPlaceholders = new Set(initialRestorationPlaceholders);
  const toolNamesByCallId = new Map<string, string>();
  const unsentPairs: ChatAnonRestoration[] = [];
  // Every restoration this stream has records each pair as it writes the
  // pair's text, so no restored text is stored without it.
  const recordPair = (pair: ChatAnonRestoration): void => {
    if (emittedPlaceholders.has(pair.placeholder)) {
      return;
    }
    emittedPlaceholders.add(pair.placeholder);
    restorationPairs.push(pair);
    unsentPairs.push(pair);
  };
  const restore: BoundaryRestorer = (value, mode) =>
    deanonymizeUnknownStringsFromBoundary(boundary, value, mode, recordPair);
  const restoreText = (text: string): string => {
    const restored = restore(text, "strict");
    return typeof restored === "string"
      ? restored
      : panic("Restoring a text changed its type");
  };

  if (boundary.type === "anonymized") {
    const restorationOf = boundaryRestorationReader(boundary);
    for (const placeholder of initialRestorationPlaceholders) {
      const pair = restorationOf(placeholder);
      if (pair !== undefined) {
        restorationPairs.push(pair);
      }
    }
  }

  /** `chunks`, after the pairs their restoration added. */
  const withRestorations = (chunks: StreamChunk[]): StreamChunk[] =>
    unsentPairs.length === 0
      ? chunks
      : [
          {
            type: EventType.CUSTOM,
            name: STELLA_ANON_RESTORATIONS_EVENT,
            value: { pairs: unsentPairs.splice(0) },
            timestamp: Temporal.Now.instant().epochMilliseconds,
          },
          ...chunks,
        ];

  const transformText = (text: string): string => {
    const resolved = resolveAssistantTextRefs
      ? resolveAssistantTextRefs(text)
      : text;
    return restoreText(resolved);
  };

  /** `text` released as `chunk`'s delta, restored for the reader. */
  const releaseHeld = ({
    chunk,
    text,
  }: {
    chunk: HeldContentChunk;
    text: string;
  }): StreamChunk[] => {
    if (text.length === 0) {
      return [];
    }
    const timestamp = Temporal.Now.instant().epochMilliseconds;
    const routing = routingOf(chunk);
    switch (chunk.type) {
      case EventType.TOOL_CALL_ARGS:
        return [
          {
            type: EventType.TOOL_CALL_ARGS,
            toolCallId: chunk.toolCallId,
            delta: deanonymizeJsonFromBoundary(boundary, text, recordPair),
            timestamp,
            ...routing,
          },
        ];
      case EventType.TEXT_MESSAGE_CONTENT:
        return [
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: chunk.messageId,
            delta: transformText(text),
            timestamp,
            ...routing,
          },
        ];
      case EventType.REASONING_MESSAGE_CONTENT:
        return [
          {
            type: EventType.REASONING_MESSAGE_CONTENT,
            messageId: chunk.messageId,
            delta: transformText(text),
            timestamp,
            ...routing,
          },
        ];
      default:
        chunk satisfies never;
        return panic("Unhandled held content event");
    }
  };

  /** The text held under `key`, released, and the hold dropped. */
  const releaseHeldKey = (key: string): StreamChunk[] => {
    const held = buffers.get(key);
    buffers.delete(key);
    return held === undefined ? [] : releaseHeld(held);
  };

  // The longest prefix every text rewrite can see whole: a placeholder for
  // the anonymizer, and a `#stella-` href for the ref resolver and the stamp.
  const completeTextPrefixLength = (buffer: string): number => {
    if (boundary.type !== "anonymized") {
      return getCompleteRefTextPrefixLength(buffer);
    }
    const deanonymisable = getDeanonymisablePrefixLength(buffer);
    return !holdStellaHrefs
      ? deanonymisable
      : Math.min(deanonymisable, getCompleteRefTextPrefixLength(buffer));
  };

  // Chunk events carry no END of their own: a message's chunks run until a
  // different message or another event begins. Their text is held like the
  // content events' so the stamp never sees half a `#stella-` href, and the
  // held tail is released when the message ends.
  let openChunkMessage: { first: TextLikeChunk; text: string } | null = null;

  const closeChunkMessage = (): StreamChunk[] => {
    if (openChunkMessage === null) {
      return [];
    }
    const { first, text } = openChunkMessage;
    openChunkMessage = null;
    return text.length === 0 ? [] : [{ ...first, delta: text }];
  };

  const holdChunkText = (chunk: TextLikeChunk): StreamChunk[] => {
    const continues =
      openChunkMessage !== null &&
      openChunkMessage.first.type === chunk.type &&
      (chunk.messageId === undefined ||
        chunk.messageId === openChunkMessage.first.messageId);
    const closed = continues ? [] : closeChunkMessage();
    const first = openChunkMessage?.first ?? chunk;
    if (chunk.delta === undefined) {
      openChunkMessage = { first, text: openChunkMessage?.text ?? "" };
      return [...closed, chunk];
    }
    const buffer = `${openChunkMessage?.text ?? ""}${chunk.delta}`;
    const prefixLength = getCompleteRefTextPrefixLength(buffer);
    openChunkMessage = { first, text: buffer.slice(prefixLength) };
    return prefixLength === 0
      ? closed
      : [...closed, { ...first, delta: buffer.slice(0, prefixLength) }];
  };

  const transformChunk = (chunk: PublicStreamChunk): StreamChunk[] => {
    if (chunk.type === EventType.TOOL_CALL_START) {
      const toolName = toolCallNameOf(chunk);
      if (toolName !== undefined) {
        toolNamesByCallId.set(chunk.toolCallId, toolName);
      }
      return [chunk];
    }

    if (chunk.type === EventType.MESSAGES_SNAPSHOT) {
      return [
        {
          ...chunk,
          messages: restoreSnapshotMessages(chunk.messages, {
            restore,
            continuedAnswer,
            resolveAssistantToolInputRefs,
            resolveAssistantToolOutputRefs,
            resolveAssistantValueRefs,
            toolNamesByCallId,
          }),
        },
      ];
    }

    if (
      chunk.type === EventType.RUN_FINISHED &&
      chunk.outcome?.type === "interrupt"
    ) {
      return [
        {
          ...chunk,
          outcome: {
            ...chunk.outcome,
            interrupts: restoreInterrupts(chunk.outcome.interrupts, {
              restore,
              resolveAssistantToolInputRefs,
              resolveAssistantValueRefs,
            }),
          },
        },
      ];
    }

    if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
      const key = `text:${chunk.messageId}`;
      const buffer = `${buffers.get(key)?.text ?? ""}${chunk.delta}`;
      const prefixLength = completeTextPrefixLength(buffer);
      buffers.set(key, { chunk, text: buffer.slice(prefixLength) });
      return releaseHeld({ chunk, text: buffer.slice(0, prefixLength) });
    }

    if (chunk.type === EventType.TEXT_MESSAGE_END) {
      return [...releaseHeldKey(`text:${chunk.messageId}`), chunk];
    }

    if (chunk.type === EventType.REASONING_MESSAGE_CONTENT) {
      const key = `reasoning:${chunk.messageId}`;
      const buffer = `${buffers.get(key)?.text ?? ""}${chunk.delta}`;
      const prefixLength = completeTextPrefixLength(buffer);
      buffers.set(key, { chunk, text: buffer.slice(prefixLength) });
      return releaseHeld({ chunk, text: buffer.slice(0, prefixLength) });
    }

    if (chunk.type === EventType.REASONING_MESSAGE_END) {
      return [...releaseHeldKey(`reasoning:${chunk.messageId}`), chunk];
    }

    if (chunk.type === EventType.TOOL_CALL_ARGS) {
      const key = `tool:${chunk.toolCallId}`;
      const buffer = `${buffers.get(key)?.text ?? ""}${chunk.delta}`;
      const prefixLength =
        boundary.type === "anonymized"
          ? getDeanonymisablePrefixLength(buffer)
          : buffer.length;
      buffers.set(key, { chunk, text: buffer.slice(prefixLength) });
      return releaseHeld({ chunk, text: buffer.slice(0, prefixLength) });
    }

    if (chunk.type === EventType.TOOL_CALL_END) {
      const toolName =
        toolCallNameOf(chunk) ?? toolNamesByCallId.get(chunk.toolCallId);
      if (toolName !== undefined) {
        toolNamesByCallId.set(chunk.toolCallId, toolName);
      }
      // The transformed values are written at the top level: the persistence
      // processor reads that before the metadata copy, and the wire encoder
      // merges a top-level value over the metadata copy when it re-normalizes
      // the chunk for the client.
      const rawInput = toolCallEndInputOf(chunk);
      let input: unknown;
      if (rawInput !== undefined) {
        input = transformToolCallInput({
          restore,
          input: rawInput,
          resolveAssistantToolInputRefs,
          resolveAssistantValueRefs,
          toolName,
        });
      }
      const rawOutput = toolCallEndOutputOf(chunk);
      let output: unknown;
      if (rawOutput !== undefined) {
        output = transformToolCallOutput({
          restore,
          output: rawOutput,
          resolveAssistantToolOutputRefs,
          resolveAssistantValueRefs,
          toolName,
        });
      }
      return [
        ...releaseHeldKey(`tool:${chunk.toolCallId}`),
        input === undefined && output === undefined
          ? chunk
          : {
              ...chunk,
              ...(input === undefined ? {} : { input }),
              ...(output === undefined ? {} : { output }),
            },
      ];
    }

    if (chunk.type === EventType.TOOL_CALL_RESULT) {
      if (typeof chunk.content !== "string") {
        return panic("The engine emits a tool result's content as a string");
      }
      const toolName = toolNamesByCallId.get(chunk.toolCallId);
      const content = transformToolResultContent({
        restore,
        content: chunk.content,
        metadata: chunk.metadata,
        resolveAssistantToolOutputRefs,
        resolveAssistantValueRefs,
        toolName,
      });
      toolNamesByCallId.delete(chunk.toolCallId);
      return [{ ...chunk, content }];
    }

    if (
      chunk.type === EventType.CUSTOM &&
      chunk.name === "tool-input-available"
    ) {
      const value = isRecord(chunk.value) ? chunk.value : {};
      const rawInput = value["input"];
      const toolName =
        typeof value["toolName"] === "string" ? value["toolName"] : undefined;
      const input = transformToolCallInput({
        restore,
        input: rawInput,
        resolveAssistantToolInputRefs,
        resolveAssistantValueRefs,
        toolName,
      });
      return [{ ...chunk, value: { ...value, input } }];
    }

    return [chunk];
  };

  const releaseAll = (): StreamChunk[] => {
    const chunks: StreamChunk[] = [
      ...closeChunkMessage(),
      ...[...buffers.values()].flatMap((held) => releaseHeld(held)),
    ];
    buffers.clear();
    return chunks;
  };

  const transform = (chunk: PublicStreamChunk): StreamChunk[] => {
    if (chunk.type === EventType.RUN_ERROR) {
      return withRestorations([...releaseAll(), chunk]);
    }
    return withRestorations(
      holdStellaHrefs &&
        (chunk.type === EventType.TEXT_MESSAGE_CHUNK ||
          chunk.type === EventType.REASONING_MESSAGE_CHUNK)
        ? holdChunkText(chunk)
        : [...closeChunkMessage(), ...transformChunk(chunk)],
    );
  };

  transform.flush = (): StreamChunk[] => withRestorations(releaseAll());

  return transform;
};

/** The start of a placeholder at the end of a text, as Markdown or a JSON
 *  string may write it. */
const PARTIAL_PLACEHOLDER_TAIL =
  /(?<!\\)\\*\[(?:[A-Z][A-Z0-9_\\]*)?$|(?<!\\)\\+$/u;
/** More than any placeholder takes, each underscore escaped twice. */
const PARTIAL_PLACEHOLDER_LENGTH_MAX = 256;
const PLACEHOLDER_TOKEN = /\[[A-Z][A-Z0-9_]*\]/gu;

const getDeanonymisablePrefixLength = (text: string): number => {
  const match = PARTIAL_PLACEHOLDER_TAIL.exec(text);
  return match === null || match[0].length > PARTIAL_PLACEHOLDER_LENGTH_MAX
    ? text.length
    : match.index;
};

export const collectInitialRestorationPlaceholders = ({
  latestMessageId,
  messages,
  redactionMap,
}: {
  latestMessageId: string;
  messages: ChatMessage[];
  redactionMap: ReadonlyMap<string, string>;
}): Set<string> => {
  const placeholders = new Set<string>();
  const latestMessage = messages.find(
    (message) => message.id === latestMessageId,
  );
  if (!latestMessage) {
    return placeholders;
  }

  for (const placeholder of collectUnknownStringPlaceholders(
    latestMessage.parts,
  )) {
    if (redactionMap.has(placeholder)) {
      placeholders.add(placeholder);
    }
  }
  return placeholders;
};

const collectTextPlaceholders = (text: string): Set<string> => {
  const placeholders = new Set<string>();
  PLACEHOLDER_TOKEN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_TOKEN.exec(text)) !== null) {
    placeholders.add(match[0]);
  }
  return placeholders;
};

const collectUnknownStringPlaceholders = (value: unknown): Set<string> => {
  const placeholders = new Set<string>();
  const walk = (next: unknown): void => {
    if (typeof next === "string") {
      for (const placeholder of collectTextPlaceholders(next)) {
        placeholders.add(placeholder);
      }
      return;
    }
    if (Array.isArray(next)) {
      for (const item of next) {
        walk(item);
      }
      return;
    }
    if (typeof next !== "object" || next === null) {
      return;
    }
    for (const nested of Object.values(next)) {
      walk(nested);
    }
  };
  walk(value);
  return placeholders;
};

/** Puts originals back into every string of a value (`restore` of
 *  `createOutgoingChunkTransformer`). */
type BoundaryRestorer = (value: unknown, mode: "lenient" | "strict") => unknown;

type TransformToolCallInputOptions = {
  restore: BoundaryRestorer;
  input: unknown;
  resolveAssistantToolInputRefs?: AssistantToolInputRefResolver | undefined;
  resolveAssistantValueRefs?: AssistantValueRefResolver | undefined;
  toolName: string | undefined;
};

/**
 * The client-bound copy of a tool call's input, deanonymized and with this
 * turn's chat refs resolved back to real ids.
 *
 * Ref resolution matters twice here. The approval card renders this input
 * verbatim, and a per-turn `mat_3` is meaningless to the person deciding
 * whether to allow the write; with the real id the client resolves the matter's
 * own name and colour. It also keeps the client's copy of the call equal to the
 * one `resolveAssistantMessageRefs` persists, which the approval continuation
 * compares field by field (`validateContinuationToolCallIntegrity`) before
 * replaying the call. `arguments` (the provider-visible copy) keeps its refs on
 * both sides and is not touched.
 */
const transformToolCallInput = ({
  restore,
  input,
  resolveAssistantToolInputRefs,
  resolveAssistantValueRefs,
  toolName,
}: TransformToolCallInputOptions): unknown => {
  const visibleInput = restore(input, "lenient");
  const declaredInput =
    toolName !== undefined && resolveAssistantToolInputRefs !== undefined
      ? resolveAssistantToolInputRefs({ input: visibleInput, toolName })
      : visibleInput;
  return resolveAssistantValueRefs
    ? resolveAssistantValueRefs(declaredInput)
    : declaredInput;
};

type TransformToolCallOutputOptions = {
  restore: BoundaryRestorer;
  output: unknown;
  resolveAssistantToolOutputRefs?: AssistantToolOutputRefResolver | undefined;
  resolveAssistantValueRefs?: AssistantValueRefResolver | undefined;
  toolName: string | undefined;
};

const transformToolCallOutput = ({
  restore,
  output,
  resolveAssistantToolOutputRefs,
  resolveAssistantValueRefs,
  toolName,
}: TransformToolCallOutputOptions): unknown => {
  // A tool's output names every original in brackets, as its result content
  // does; a bare spelling in it is the tool's own text.
  const visibleOutput = restore(output, "strict");
  const declaredOutput =
    toolName !== undefined && resolveAssistantToolOutputRefs !== undefined
      ? resolveAssistantToolOutputRefs({ output: visibleOutput, toolName })
      : visibleOutput;
  return resolveAssistantValueRefs
    ? resolveAssistantValueRefs(declaredOutput)
    : declaredOutput;
};

type RestoreVisibleStringOptions = {
  restore: BoundaryRestorer;
  resolveAssistantToolInputRefs?: AssistantToolInputRefResolver | undefined;
  resolveAssistantToolOutputRefs?: AssistantToolOutputRefResolver | undefined;
  resolveAssistantValueRefs?: AssistantValueRefResolver | undefined;
};

const createVisibleValueRestorer =
  ({ resolveAssistantValueRefs, restore }: RestoreVisibleStringOptions) =>
  (value: unknown): unknown => {
    const visible = restore(value, "lenient");
    return resolveAssistantValueRefs?.(visible) ?? visible;
  };

const createVisibleStringRestorer = (options: RestoreVisibleStringOptions) => {
  const restoreValue = createVisibleValueRestorer(options);
  const restoreString = (text: string): string => {
    const resolved = restoreValue(text);
    if (typeof resolved !== "string") {
      return panic("Value restoration changed an AG-UI string's shape");
    }
    return resolved;
  };
  return restoreString;
};

const restoreRecordProperty = (
  record: Record<string, unknown>,
  key: string,
  restoreValue: (value: unknown) => unknown,
): void => {
  const value = record[key];
  if (value !== undefined) {
    Object.defineProperty(record, key, {
      value: restoreValue(value),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
};

const restoreMetadataValuesInPlace = (
  metadata: unknown,
  restoreValue: (value: unknown) => unknown,
): void => {
  if (!isRecord(metadata)) {
    return;
  }
  const applicationMetadata = Object.fromEntries(
    Object.entries(metadata).filter(
      ([key]) => key !== "tanstack:interruptBinding",
    ),
  );
  const restoredMetadata = restoreValue(applicationMetadata);
  if (!isRecord(restoredMetadata)) {
    panic("Value restoration changed AG-UI metadata's shape");
  }
  for (const [key, value] of Object.entries(restoredMetadata)) {
    metadata[key] = value;
  }

  const binding = metadata["tanstack:interruptBinding"];
  if (isRecord(binding)) {
    restoreRecordProperty(binding, "originalArgs", restoreValue);
  }
};

const restoreSnapshotToolArguments = ({
  argumentsText,
  options,
  restoreString,
  toolName,
}: {
  argumentsText: string;
  options: RestoreVisibleStringOptions;
  restoreString: (text: string) => string;
  toolName: string;
}): string => {
  // Restore decoded strings so quotes and backslashes in a name stay data.
  const parsed = Result.try((): unknown => JSON.parse(argumentsText));
  if (Result.isError(parsed)) {
    return restoreString(argumentsText);
  }
  const resolved = transformToolCallInput({
    restore: options.restore,
    input: parsed.value,
    resolveAssistantToolInputRefs: options.resolveAssistantToolInputRefs,
    resolveAssistantValueRefs: options.resolveAssistantValueRefs,
    toolName,
  });
  const serialized = Result.try(() => JSON.stringify(resolved));
  return Result.isOk(serialized) && typeof serialized.value === "string"
    ? serialized.value
    : restoreString(argumentsText);
};

/**
 * Restore only user/application-bearing fields in AG-UI messages. Protocol
 * identifiers and discriminators stay byte-for-byte stable, while arbitrary
 * application records (activity content and media metadata) restore every
 * nested leaf, even when an application happens to use keys such as `id` or
 * `type`.
 */
type RestoreSnapshotMessagesOptions = RestoreVisibleStringOptions & {
  continuedAnswer?: ChatMessage | undefined;
  toolNamesByCallId: Map<string, string>;
};

const restoreSnapshotMessages = <T extends object>(
  messages: T,
  options: RestoreSnapshotMessagesOptions,
): T => {
  const restored = structuredClone(messages);
  const restoreValue = createVisibleValueRestorer(options);
  const restoreString = createVisibleStringRestorer(options);
  if (!Array.isArray(restored)) {
    return restored;
  }
  for (const message of restored) {
    if (!isRecord(message)) {
      continue;
    }
    const role = message["role"];
    const content = message["content"];
    restoreSnapshotToolCalls({
      toolCalls: message["toolCalls"],
      options,
      restoreString,
      restoreValue,
    });
    if (role === "activity") {
      message["content"] = restoreValue(content);
    } else if (role === "user" && Array.isArray(content)) {
      for (const part of content) {
        if (!isRecord(part)) {
          continue;
        }
        if (part["type"] === "text") {
          restoreRecordProperty(part, "text", restoreValue);
        } else {
          restoreMetadataValuesInPlace(part["metadata"], restoreValue);
          if (part["type"] === "binary") {
            restoreRecordProperty(part, "filename", restoreValue);
          }
        }
      }
    } else if (
      role === "tool" &&
      typeof content === "string" &&
      typeof message["toolCallId"] === "string"
    ) {
      message["content"] = transformToolResultContent({
        restore: options.restore,
        content,
        metadata: message["metadata"],
        resolveAssistantToolOutputRefs: options.resolveAssistantToolOutputRefs,
        resolveAssistantValueRefs: options.resolveAssistantValueRefs,
        toolName: options.toolNamesByCallId.get(message["toolCallId"]),
      });
    } else if (typeof content === "string") {
      message["content"] = restoreString(content);
    }
    restoreMetadataValuesInPlace(message["metadata"], restoreValue);
    if (role === "tool") {
      restoreRecordProperty(message, "error", restoreValue);
    }

    // The response's UI parts (`processPersistenceSnapshot`), which the client
    // takes in place of `content` and `toolCalls`.
    const parts = message["parts"];
    if (role === "assistant" && Array.isArray(parts)) {
      const restorePart = <TPart>(part: TPart): TPart => {
        restoreSnapshotPart({ options, part, restoreString, restoreValue });
        return part;
      };
      const { continuedAnswer } = options;
      if (
        continuedAnswer === undefined ||
        message["id"] !== continuedAnswer.id
      ) {
        for (const part of parts) {
          restorePart(part);
        }
        continue;
      }
      const shown = restoreReleasedParts({
        parts,
        continuedAnswer,
        restorePart,
        restoreString,
      });
      message["parts"] = shown;
      message["content"] = shown
        .flatMap((part) =>
          isChatPart(part) && part.type === "text" ? [part.content] : [],
        )
        .join("");
    }
  }
  return restored;
};

/** The parts of a released answer as its snapshot carries them: what the
 *  thread stores of them already stands (`resolveAnswerPart`). */
const restoreReleasedParts = ({
  parts,
  continuedAnswer,
  restorePart,
  restoreString,
}: {
  parts: readonly unknown[];
  continuedAnswer: ChatMessage;
  restorePart: <TPart>(part: TPart) => TPart;
  restoreString: (text: string) => string;
}): unknown[] => {
  const stored = {
    refEncoding: continuedAnswer.metadata?.refEncoding,
    share: storedShareOf(
      { handed: continuedAnswer, stored: continuedAnswer },
      parts.filter(isChatPart),
    ),
  };
  return parts.map((part) =>
    isChatPart(part)
      ? resolveAnswerPart({
          part,
          resolvePart: restorePart,
          resolveText: restoreString,
          stored,
        }).part
      : restorePart(part),
  );
};

type SnapshotPartType = UIMessage["parts"][number]["type"];

type RestoreSnapshotPartContext = {
  options: RestoreSnapshotMessagesOptions;
  part: Record<string, unknown>;
  restoreString: (text: string) => string;
  restoreValue: (value: unknown) => unknown;
};

const restoreSnapshotToolCalls = ({
  toolCalls,
  options,
  restoreString,
  restoreValue,
}: Omit<RestoreSnapshotPartContext, "part"> & { toolCalls: unknown }): void => {
  if (!Array.isArray(toolCalls)) {
    return;
  }
  for (const call of toolCalls) {
    if (!isRecord(call) || !isRecord(call["function"])) {
      continue;
    }
    const fn = call["function"];
    const toolName = fn["name"];
    if (typeof call["id"] === "string" && typeof toolName === "string") {
      options.toolNamesByCallId.set(call["id"], toolName);
    }
    const argumentsText = fn["arguments"];
    if (typeof argumentsText === "string" && typeof toolName === "string") {
      fn["arguments"] = restoreSnapshotToolArguments({
        argumentsText,
        options,
        restoreString,
        toolName,
      });
    } else {
      restoreRecordProperty(fn, "arguments", restoreValue);
    }
  }
};

const keepSnapshotPart = (): void => undefined;

/**
 * What each kind of UI part needs restored in a snapshot.
 * `processPersistenceSnapshot` hands the client the response message with the
 * persistence processor's parts, which hold the model's refs, and the client
 * takes those parts as they are. Each part is restored as the event that
 * built it is (`transformChunk`). Total, so a new part kind needs a decision.
 */
const SNAPSHOT_PART_RESTORERS = {
  activity: ({ part, restoreValue }) => {
    restoreRecordProperty(part, "content", restoreValue);
  },
  audio: keepSnapshotPart,
  document: keepSnapshotPart,
  image: keepSnapshotPart,
  "structured-output": keepSnapshotPart,
  subagent: keepSnapshotPart,
  text: ({ part, restoreValue }) => {
    restoreRecordProperty(part, "content", restoreValue);
  },
  thinking: ({ part, restoreValue }) => {
    restoreRecordProperty(part, "content", restoreValue);
  },
  "tool-call": ({ options, part, restoreString }) => {
    const toolName = part["name"];
    if (typeof toolName !== "string") {
      return;
    }
    if (typeof part["id"] === "string") {
      options.toolNamesByCallId.set(part["id"], toolName);
    }
    if (part["input"] !== undefined) {
      part["input"] = transformToolCallInput({
        restore: options.restore,
        input: part["input"],
        resolveAssistantToolInputRefs: options.resolveAssistantToolInputRefs,
        resolveAssistantValueRefs: options.resolveAssistantValueRefs,
        toolName,
      });
    }
    const argumentsText = part["arguments"];
    if (typeof argumentsText === "string") {
      part["arguments"] = restoreSnapshotToolArguments({
        argumentsText,
        options,
        restoreString,
        toolName,
      });
    }
    if (part["output"] !== undefined) {
      part["output"] = transformToolCallOutput({
        restore: options.restore,
        output: part["output"],
        resolveAssistantToolOutputRefs: options.resolveAssistantToolOutputRefs,
        resolveAssistantValueRefs: options.resolveAssistantValueRefs,
        toolName,
      });
    }
  },
  "tool-result": ({ options, part, restoreValue }) => {
    const content = part["content"];
    const toolCallId = part["toolCallId"];
    if (typeof content === "string" && typeof toolCallId === "string") {
      part["content"] = transformToolResultContent({
        restore: options.restore,
        content,
        metadata: part["metadata"],
        resolveAssistantToolOutputRefs: options.resolveAssistantToolOutputRefs,
        resolveAssistantValueRefs: options.resolveAssistantValueRefs,
        toolName: options.toolNamesByCallId.get(toolCallId),
      });
    } else {
      restoreRecordProperty(part, "content", restoreValue);
    }
    restoreRecordProperty(part, "error", restoreValue);
  },
  "ui-resource": keepSnapshotPart,
  video: keepSnapshotPart,
} as const satisfies Record<
  SnapshotPartType,
  (context: RestoreSnapshotPartContext) => void
>;

const isSnapshotPartType = (type: unknown): type is SnapshotPartType =>
  typeof type === "string" && Object.hasOwn(SNAPSHOT_PART_RESTORERS, type);

const restoreSnapshotPart = ({
  part,
  ...context
}: Omit<RestoreSnapshotPartContext, "part"> & { part: unknown }): void => {
  if (!isRecord(part)) {
    return;
  }
  const type = part["type"];
  if (isSnapshotPartType(type)) {
    SNAPSHOT_PART_RESTORERS[type]({ ...context, part });
    return;
  }
  panic(`A snapshot carries an unknown part kind: ${String(type)}`);
};

/** Restore interrupt display/application payloads without touching correlation
 * ids, discriminators, expiry data, or response schemas. TanStack's binding is
 * protocol-owned except for `originalArgs`, which is application input. */
const restoreInterrupts = <T extends object>(
  interrupts: T,
  options: RestoreVisibleStringOptions,
): T => {
  const restored = structuredClone(interrupts);
  const restoreValue = createVisibleValueRestorer(options);
  if (!Array.isArray(restored)) {
    return restored;
  }
  for (const interrupt of restored) {
    if (!isRecord(interrupt)) {
      continue;
    }
    restoreRecordProperty(interrupt, "message", restoreValue);
    const metadata = interrupt["metadata"];
    restoreMetadataValuesInPlace(metadata, restoreValue);
    if (
      !isRecord(metadata) ||
      options.resolveAssistantToolInputRefs === undefined
    ) {
      continue;
    }

    const binding = metadata["tanstack:interruptBinding"];
    let toolName: string | undefined;
    if (typeof metadata["toolName"] === "string") {
      toolName = metadata["toolName"];
    } else if (isRecord(binding) && typeof binding["toolName"] === "string") {
      toolName = binding["toolName"];
    }
    if (toolName === undefined) {
      continue;
    }

    const resolveInput = (input: unknown): unknown => {
      const declared = options.resolveAssistantToolInputRefs?.({
        input,
        toolName,
      });
      return options.resolveAssistantValueRefs?.(declared) ?? declared;
    };
    if ("input" in metadata) {
      metadata["input"] = resolveInput(metadata["input"]);
    }
    if (isRecord(binding) && "originalArgs" in binding) {
      binding["originalArgs"] = resolveInput(binding["originalArgs"]);
    }
  }
  return restored;
};

type ParsedToolResultContent =
  { type: "json"; value: unknown } | { type: "text"; value: string };

type TransformToolResultContentOptions = {
  restore: BoundaryRestorer;
  content: string;
  /** The tool result's metadata, where TanStack marks a string result. */
  metadata: unknown;
  resolveAssistantToolOutputRefs?: AssistantToolOutputRefResolver | undefined;
  resolveAssistantValueRefs?: AssistantValueRefResolver | undefined;
  toolName: string | undefined;
};

const transformToolResultContent = ({
  restore,
  content,
  metadata,
  resolveAssistantToolOutputRefs,
  resolveAssistantValueRefs,
  toolName,
}: TransformToolResultContentOptions): string => {
  const parsed = parseToolResultContent({ content, metadata });
  const visibleValue = restore(parsed.value, "strict");
  const declaredValue =
    toolName !== undefined && resolveAssistantToolOutputRefs !== undefined
      ? resolveAssistantToolOutputRefs({ output: visibleValue, toolName })
      : visibleValue;
  const resolvedValue = resolveAssistantValueRefs
    ? resolveAssistantValueRefs(declaredValue)
    : declaredValue;

  return parsed.type === "text" && typeof resolvedValue === "string"
    ? resolvedValue
    : safeStringifyToolResultContent({
        fallback: content,
        value: resolvedValue,
      });
};

type ToolResultContentOptions = {
  content: string;
  /** The tool result's metadata, where TanStack marks a string result. */
  metadata: unknown;
};

/**
 * A tool result's content as the tool returned it. TanStack sends a string
 * result unchanged and marks it `toolResultKind: "text"`, so marked content
 * stays a string even when it is JSON text; anything else is the JSON the SDK
 * serialized, or an adapter's plain text, which stays a string.
 */
const parseToolResultContent = ({
  content,
  metadata,
}: ToolResultContentOptions): ParsedToolResultContent => {
  if (
    isRecord(metadata) &&
    tanstackMetadata(metadata)?.toolResultKind === "text"
  ) {
    return { type: "text", value: content };
  }
  try {
    const value: unknown = JSON.parse(content);
    return { type: "json", value };
  } catch {
    return { type: "text", value: content };
  }
};

const safeStringifyToolResultContent = ({
  fallback,
  value,
}: {
  fallback: string;
  value: unknown;
}): string => {
  try {
    const serialized: unknown = JSON.stringify(value);
    return typeof serialized === "string" ? serialized : fallback;
  } catch {
    return fallback;
  }
};

/**
 * The answer with the files a local run handed back as its parts: the stream
 * carries them as metadata (`CHAT_LOCAL_RUN_FILES_METADATA_KEY`), and the stored
 * message holds them the way every other reader expects a file.
 */
const withLocalRunFileParts = (streamed: UIMessage): UIMessage => {
  const files = chatLocalRunFilePartsOf(streamed.metadata, streamed.parts);
  return files.length === 0
    ? streamed
    : { ...streamed, parts: [...streamed.parts, ...files] };
};

const attachLocalRunFilesNotShared = (
  message: ChatMessage,
  streamed: UIMessage,
): ChatMessage => {
  const notShared = v.safeParse(
    chatLocalRunFilesNotSharedSchema,
    streamed.metadata?.[CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY],
  );
  return notShared.success && notShared.output.length > 0
    ? {
        ...message,
        metadata: {
          ...message.metadata,
          [CHAT_LOCAL_RUN_FILES_NOT_SHARED_METADATA_KEY]: notShared.output,
        },
      }
    : message;
};

/**
 * The answer with what its local run asked the member, each in its latest
 * state, as the stream restated it (`CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY`):
 * a reloaded answer shows its requests as the live one did.
 */
const attachLocalRunRequests = (
  message: ChatMessage,
  streamed: UIMessage,
): ChatMessage => {
  const requests = chatLocalRunRequestsOf(streamed.metadata);
  return requests.length === 0
    ? message
    : {
        ...message,
        metadata: {
          ...message.metadata,
          [CHAT_LOCAL_RUN_REQUESTS_METADATA_KEY]: [...requests],
        },
      };
};

/**
 * The answer with what its local run said about itself, each notice in its
 * latest state, as the stream restated it
 * (`CHAT_LOCAL_RUN_NOTICES_METADATA_KEY`): a reloaded answer shows the same
 * notices as the live one did. The answer is captured where its stream
 * ends, so a retry still under way ended with it: a stop or a cut ends the
 * read before the run settles it.
 */
const attachLocalRunNotices = (
  message: ChatMessage,
  streamed: UIMessage,
): ChatMessage => {
  const { notices: streamedNotices, unread } = readChatLocalRunNotices(
    streamed.metadata,
  );
  if (unread > 0) {
    logger.warn("Skipped local run notices that do not read", {
      "chat.local_run.unread_notices": unread,
    });
  }
  const notices = endedChatLocalRunNotices(streamedNotices) ?? streamedNotices;
  return notices.length === 0
    ? message
    : {
        ...message,
        metadata: {
          ...message.metadata,
          [CHAT_LOCAL_RUN_NOTICES_METADATA_KEY]: [...notices],
        },
      };
};

/**
 * The stored answer with what the stream said about its local run and the
 * stored answer keeps: the files it could not share, what it asked the
 * member and what it said about itself, each as the stream last restated it.
 */
export const withLocalRunAnswerMetadata = (
  message: ChatMessage,
  streamed: UIMessage,
): ChatMessage =>
  attachLocalRunNotices(
    attachLocalRunRequests(
      attachLocalRunFilesNotShared(message, streamed),
      streamed,
    ),
    streamed,
  );

/** The stored answer with the names it restores, each value as the thread
 *  stores it. */
export const attachRestorationMetadata = ({
  message,
  restorationPairs,
}: {
  message: ChatMessage;
  restorationPairs: readonly ChatAnonRestoration[];
}): ChatMessage => {
  if (restorationPairs.length === 0) {
    return message;
  }
  return {
    ...message,
    metadata: {
      ...message.metadata,
      anonRestorations: {
        pairs: restorationPairs.map(({ original, placeholder }) => ({
          original: storedOriginalOf(original),
          placeholder,
        })),
      },
    },
  };
};

const attachUsageMetadata = ({
  message,
  usage,
}: {
  message: PersistableChatMessage;
  usage: TokenUsage | undefined;
}): PersistableChatMessage => {
  if (usage === undefined) {
    return message;
  }

  return {
    ...message,
    metadata: {
      ...message.metadata,
      usage: chatMessageUsageFromTokenUsage(usage),
    },
  };
};

export const chatMessageUsageFromTokenUsage = (
  usage: TokenUsage,
): ChatMessageUsage => {
  const reasoningTokens = usage.completionTokensDetails?.reasoningTokens;
  return {
    completionTokens: usage.completionTokens,
    promptTokens: usage.promptTokens,
    totalTokens: usage.totalTokens,
    ...(reasoningTokens === undefined
      ? {}
      : { completionTokensDetails: { reasoningTokens } }),
  };
};

export const toChatMessage = (
  message: UIMessage,
  visualOrigin?: Pick<VisualResourceOrigin, "accepts">,
): ChatMessage | null => {
  const parts = toChatParts(message.parts, visualOrigin);
  if (parts.length === 0) {
    return null;
  }
  return {
    id: message.id,
    role: message.role,
    parts,
  };
};

// Which parts a message carries is decided by the model and SDK. The exhaustive
// persistence policy validates and canonicalizes every supported variant. When
// a future SDK variant is deliberately classified as dropped, the rest of the
// turn still persists; an entirely part-less turn remains null so no blank
// assistant message can reach storage.
const toChatParts = (
  parts: readonly UIMessage["parts"][number][],
  visualOrigin: Pick<VisualResourceOrigin, "accepts"> | undefined,
): ChatPart[] => {
  const chatParts: ChatPart[] = [];
  for (const part of parts) {
    const decision = classifyChatPartForPersistence(part, visualOrigin);
    if (decision.type === "persist") {
      chatParts.push(decision.part);
      continue;
    }
    // Telemetry only: the discriminator alone. A part's content can carry
    // document text, so it is never logged.
    logger.warn("Dropped an unsupported part from a streamed chat message", {
      "chat.part_type": decision.partType,
    });
  }
  const budgeted = applyChatPartPersistenceBudget(chatParts);
  for (const partType of budgeted.droppedPartTypes) {
    logger.warn("Dropped a rich part that exceeded the message budget", {
      "chat.part_type": partType,
    });
  }
  return budgeted.parts;
};

/** Where the model that answers reads the files attached to the messages. */
type AttachedFilesPlace =
  | { type: "in_messages" }
  /**
   * In the folder of a run on the member's computer, which gets these copies.
   * Never with anonymized text, which a raw copy would defeat.
   */
  | { type: "in_run_folder"; copied: readonly LocalRunAttachment[] };

type HydrateMessagesProps = {
  filesPlace: AttachedFilesPlace;
  messages: ChatMessage[];
  safeDb: SafeDb;
  sendMode: ChatSendMode;
  /**
   * The user message this request sends. None when it continues a turn or
   * regenerates an answer: every message is then already in the chat.
   */
  sentMessageId: string | undefined;
  userId: SafeId<"user">;
  /** The organization's, for an archive among the attachments. */
  zipNameCodePage: ZipNameCodePage;
};

/** What a completion run's model takes as input beside text. */
const COMPLETION_ATTACHMENT_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
]);

/**
 * The attached files of the turn's messages that a run takes, by message from
 * the newest. Beyond the cap the newest files win, the last attached ones of a
 * message among them; an older one was copied on the turn that attached it.
 */
export const localRunAttachmentsOf = async ({
  messages,
  safeDb,
  binaryOnly = false,
  maxFiles = MAX_RUN_ATTACHMENTS,
}: Pick<HydrateMessagesProps, "messages" | "safeDb"> & {
  binaryOnly?: boolean | undefined;
  /** What the run may still take beside its other files. */
  maxFiles?: number | undefined;
}) =>
  await Result.gen(async function* () {
    const files = yield* Result.await(readUserFilesByIds({ messages, safeDb }));
    const attachments = new Map<string, MessageFileAttachment>();
    for (const message of messages.toReversed()) {
      const attached = new Map<string, MessageFileAttachment>();
      for (const part of message.parts) {
        const fileId =
          isChatAttachmentPart(part) && !isAnswerFilePart(message.role, part)
            ? getUserFileIdFromAttachmentPart(part)
            : null;
        const file = fileId === null ? undefined : files.get(fileId);
        if (
          file !== undefined &&
          !attachments.has(file.id) &&
          (!binaryOnly ||
            COMPLETION_ATTACHMENT_MIME_TYPES.has(file.mimeType.toLowerCase()))
        ) {
          // Attached twice in one message, it counts where it came last.
          attached.delete(file.id);
          attached.set(file.id, {
            path: localRunFilePath(file),
            fileId: file.id,
            fileName: sanitizeFilename(file.fileName),
            s3Key: file.s3Key,
            source: "message",
          });
        }
      }
      const over = attachments.size + attached.size - maxFiles;
      for (const [id, attachment] of [...attached].slice(Math.max(0, over))) {
        attachments.set(id, attachment);
      }
    }
    return Result.ok([...attachments.values()]);
  });

type AttachmentTextCacheWrite = {
  file: StoredUserFile;
  text: string;
};

const persistAttachmentTextCacheWrites = async ({
  cacheWrites,
  safeDb,
  userId,
}: {
  cacheWrites: readonly AttachmentTextCacheWrite[];
  safeDb: SafeDb;
  userId: SafeId<"user">;
}) => {
  if (cacheWrites.length === 0) {
    return Result.ok(undefined);
  }

  const cacheTextByFileId = sql.join(
    cacheWrites.map(({ file, text }) => sql`WHEN ${file.id} THEN ${text}`),
    sql` `,
  );
  const fileOwnership = anyOf(
    cacheWrites.map(({ file }) =>
      and(eq(userFiles.id, file.id), eq(userFiles.threadId, file.threadId)),
    ),
  );

  return await safeDb((tx) => {
    // audit: skip — derived text cache; no user-visible or source-file state changes
    const update = tx
      .update(userFiles)
      .set({
        extractedText: sql`CASE ${userFiles.id} ${cacheTextByFileId} END`,
      })
      .where(
        and(
          eq(userFiles.userId, userId),
          isNull(userFiles.extractedText),
          fileOwnership,
        ),
      );
    return update;
  });
};

export const hydrateMessages = async ({
  filesPlace,
  messages,
  safeDb,
  sendMode,
  sentMessageId,
  userId,
  zipNameCodePage,
}: HydrateMessagesProps) =>
  await Result.gen(async function* () {
    const userFilesById = yield* Result.await(
      readUserFilesByIds({ messages, safeDb }),
    );
    const hydratedMessages: ChatMessage[] = [];
    const cacheWrites: AttachmentTextCacheWrite[] = [];

    for (const message of messages) {
      const parts: ChatMessage["parts"] = [];

      for (const part of message.parts) {
        if (
          !isChatAttachmentPart(part) ||
          isAnswerFilePart(message.role, part)
        ) {
          parts.push(part);
          continue;
        }

        const fileId = getUserFileIdFromAttachmentPart(part);
        if (fileId === null) {
          parts.push(part);
          continue;
        }

        const userFile = userFilesById.get(fileId);
        if (!userFile) {
          panic("Persisted chat file reference missing user_files row");
        }

        if (filesPlace.type === "in_run_folder") {
          const copy = filesPlace.copied.find(
            ({ fileId: copiedFileId }) => copiedFileId === userFile.id,
          );
          parts.push(
            createChatTextPart(
              attachedFileLine({
                copiedPath: copy?.path,
                file: userFile,
              }),
            ),
          );
          // An image or PDF stays out of the run's stored messages: the agent
          // reads the copy. Text it could not extract without tools stays too.
          if (!localRunInlinesAttachmentText(userFile)) {
            continue;
          }
        }

        const hydrated = await hydrateFilePart({
          extractedText: userFile.extractedText,
          fileName: userFile.fileName,
          mimeType: userFile.mimeType,
          sendMode,
          s3Key: userFile.s3Key,
          zipNameCodePage,
        });
        // The member can take a file only off the message being sent. One that
        // an earlier message holds would refuse every later turn of the chat.
        if (
          hydrated.isErr() &&
          message.id !== sentMessageId &&
          isRefusedChatPdf(hydrated.error)
        ) {
          logger.info("chat.earlier_pdf_left_out", {
            "error.code": failureLabel(readEvidence(hydrated.error)).code,
          });
          parts.push(createChatTextPart(leftOutFileText(userFile.fileName)));
          continue;
        }
        const hydratedPart = yield* hydrated;

        if (
          hydratedPart.type === "blocked" ||
          (sendMode === CHAT_SEND_MODE.anonymized &&
            hydratedPart.type !== "anonymizable")
        ) {
          return Result.err(
            refuseAnonymizedCrossing({
              message: THIRD_PARTY_BOUNDARY_REFUSAL_MESSAGE,
              code: attachmentRefusalCode({
                messageId: message.id,
                sentMessageId,
              }),
              reason: "unsupported_content",
              site: "file_hydration",
              status: 422,
            }),
          );
        }

        if (hydratedPart.type === "anonymizable") {
          switch (hydratedPart.cache.status) {
            case "unchanged":
              break;
            case "write": {
              const { text } = hydratedPart.cache;
              cacheWrites.push({ file: userFile, text });
              userFilesById.set(fileId, {
                ...userFile,
                extractedText: text,
              });
              break;
            }
            default:
              hydratedPart.cache satisfies never;
              return panic("Unsupported attachment text cache status");
          }
        }

        parts.push(hydratedPart.part);
      }

      hydratedMessages.push({
        ...message,
        parts,
      });
    }

    yield* Result.await(
      persistAttachmentTextCacheWrites({
        cacheWrites,
        safeDb,
        userId,
      }),
    );

    return Result.ok(hydratedMessages);
  });

type ReadUserFilesByIdsProps = {
  messages: ChatMessage[];
  safeDb: SafeDb;
};

/**
 * The files the messages attach, whichever of the thread's members uploaded
 * them: the row policy admits the files of the threads the caller reads.
 */
const readUserFilesByIds = async ({
  messages,
  safeDb,
}: ReadUserFilesByIdsProps): Promise<
  Result<Map<SafeId<"userFile">, StoredUserFile>, SafeDbError>
> => {
  const ids = collectMessageUserFileIds(messages);

  if (ids.length === 0) {
    return Result.ok(new Map<SafeId<"userFile">, StoredUserFile>());
  }

  const rowsResult = await safeDb((tx) =>
    tx.query.userFiles.findMany({
      where: {
        id: { in: ids },
      },
      columns: {
        id: true,
        userId: true,
        threadId: true,
        fileName: true,
        extractedText: true,
        mimeType: true,
        s3Key: true,
      },
      limit: ids.length,
    }),
  );

  return rowsResult.map((rows) => new Map(rows.map((row) => [row.id, row])));
};

const collectMessageUserFileIds = (
  messages: readonly ChatMessage[],
): SafeId<"userFile">[] => {
  const ids = new Set<SafeId<"userFile">>();

  for (const message of messages) {
    for (const part of message.parts) {
      if (!isChatAttachmentPart(part) || isAnswerFilePart(message.role, part)) {
        continue;
      }

      const fileId = getUserFileIdFromAttachmentPart(part);
      if (fileId !== null) {
        ids.add(fileId);
      }
    }
  }

  return [...ids];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
