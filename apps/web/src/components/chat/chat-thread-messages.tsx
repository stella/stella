import {
  createContext,
  Fragment,
  memo,
  use,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ComponentProps, ReactElement, ReactNode, RefObject } from "react";

import { panic } from "better-result";
import type { PluggableList } from "unified";
import { useTranslations } from "use-intl";

import {
  aiErrorKindFromMessage,
  isFixedInDesktopSettings,
} from "@stll/api-contract/ai-errors";
import { isChatPastedTextPart } from "@stll/api-contract/chat";
import type { ChatPastedTextPart } from "@stll/api-contract/chat";
import {
  CHAT_CONSULT_ACTIVITY_TYPE,
  parseChatConsultActivityContent,
} from "@stll/api-contract/chat-consult";
import {
  CHAT_LOCAL_RUN_QUESTION_TOOL,
  type LocalRunAnsweredQuestion,
} from "@stll/api-contract/chat-local-run-question";
import {
  answeredLocalRunQuestions,
  chatLocalRunRequestsOf,
  unansweredLocalRunRequest,
} from "@stll/api-contract/chat-local-run-request";
import { localRunSubagentGroups } from "@stll/api-contract/chat-local-run-steps";
import {
  chatLocalRunParentCallId,
  isChatLocalRunToolName,
} from "@stll/api-contract/chat-local-run-tool";
import { CHAT_LOCAL_RUN_STEER_TOOL } from "@stll/api-contract/chat-run-target";
import { readChatStepRefTargets } from "@stll/api-contract/chat-step-ledger";
import {
  answerAttributionOf,
  type ChatThreadSeat,
  messageAuthors,
  messageRewrites,
  queuedMessageRights,
  rewriteNoteOf,
  threadPersonName,
  viewerActsOnTurn,
  viewerRewritesMessages,
} from "@stll/api-contract/chat-thread-seat";
import {
  CHAT_THREAD_SHARE_REFUSAL_CODE,
  type ChatMessageRewriteMark,
  type ChatThreadAuthorship,
  type ChatThreadPerson,
} from "@stll/api-contract/chat-thread-shares";
import {
  groupProcessParts,
  isProcessPart,
  isVisibleProcessStep,
  narratedIntentIndex,
  summarizeProcessRun,
} from "@stll/api-contract/chat-tool-activity";
import type { ProcessSummaryPiece } from "@stll/api-contract/chat-tool-activity";
import { UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE } from "@stll/api-contract/chat-unsupported-part";
import { desktopAgentSettingsUrl } from "@stll/api-contract/desktop-account-link";
import { knownUnscannedContentReasons } from "@stll/api-contract/file-scan-warnings";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import { thumbnailPlaceholderOf } from "@stll/api-contract/user-file-url";
import { Temporal } from "@stll/time";
import {
  ActionRow,
  ActionRowButton,
  type ActionRowDensity,
  ActionRowGroup,
  ActionRowMeta,
} from "@stll/ui/action-row";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import {
  useExternalSyncEffect,
  useKeyedState,
  useLatestCallback,
  useLayoutSyncEffect,
} from "@stll/ui/effects";
import {
  type EntityAction,
  EntityActions,
  EntityActionsButton,
} from "@stll/ui/entity-actions";
import {
  ArrowUpIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  ClockIcon,
  PaperclipIcon,
  RotateCcwIcon,
} from "@stll/ui/icons";
import { StatusMark } from "@stll/ui/status-mark";
import { SwapText } from "@stll/ui/swap-text";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { ActionAdmissionOutcome } from "@/components/action-admission-outcome";
import {
  Message,
  MessageContent,
  MessageResponse,
} from "@/components/ai-elements/message";
import { THREAD_QUESTION_CLASS } from "@/components/ai-elements/message.pending";
import { AISettingsButton } from "@/components/ai-settings-button";
import { useChatEditorManager } from "@/components/chat-editor-provider";
import { AnonymizedSpan } from "@/components/chat/anonymized-span";
import {
  rehypeWideAnswerBlocks,
  WIDE_ANSWER_BLOCKS_CLASS_NAME,
} from "@/components/chat/answer-wide-blocks";
import type { AnswerBlockMeasure } from "@/components/chat/answer-wide-blocks";
import { AskUserCard } from "@/components/chat/ask-user-card";
import { AttachmentChip } from "@/components/chat/attachment-chip";
import type { AttachmentChipOpen } from "@/components/chat/attachment-chip";
import { chatAppOrigins } from "@/components/chat/chat-app-origins";
import { useChatApproval } from "@/components/chat/chat-approval-context";
import { ChatConsultCard } from "@/components/chat/chat-consult-card";
import { ConsultDisclosureScope } from "@/components/chat/chat-consult-disclosure";
import { ChatAnswerDecisionProvider } from "@/components/chat/chat-decision-citation";
import { ChatAttachmentChip } from "@/components/chat/chat-draft-attachment-chips";
import {
  ChatImageAttachment,
  ChatThumbnailCard,
} from "@/components/chat/chat-image-attachment";
import { ChatLocalRunQuestionContext } from "@/components/chat/chat-local-run-question-context";
import { ChatMemoryAttribution } from "@/components/chat/chat-memory-attribution";
import {
  ChatMessageActionsButton,
  ChatMessageActionsScope,
} from "@/components/chat/chat-message-actions-menu";
import { CHAT_PENDING_TEXT_CLASS } from "@/components/chat/chat-pending-text";
import { ChatProse } from "@/components/chat/chat-prose";
import { ChatRanOnModel } from "@/components/chat/chat-ran-on-model";
import { ChatRenderErrorBoundary } from "@/components/chat/chat-render-error-boundary";
import {
  ChatRichMessagePart,
  isRichChatPart,
} from "@/components/chat/chat-rich-message-part";
import type { RichChatPart } from "@/components/chat/chat-rich-message-part";
import type { ChatBranchSource } from "@/components/chat/chat-selection-branch.logic";
import { ChatSelectionToolbar } from "@/components/chat/chat-selection-toolbar";
import { ChatSteeredMessage } from "@/components/chat/chat-steered-message";
import { processSummaryText } from "@/components/chat/chat-step-summary";
import type { SubagentChatPart } from "@/components/chat/chat-subagent-parts.logic";
import {
  pairSubagentRuns,
  subagentRunMessages,
  subagentRunTask,
  subagentRunTitleKey,
} from "@/components/chat/chat-subagent-run.logic";
import {
  buildMessageTurns,
  CHAT_MESSAGE_RENDER_POLICY,
  collectAnonRestorations,
  DATA_URL_PREFIX,
  decodeBase64DataUrl,
  EMPTY_RESTORATION_PAIRS,
  getFollowingAssistantRestorations,
  getMentionTagAttr,
  sentinelIsAboveRoot,
  stickyUserHeaderLayout,
} from "@/components/chat/chat-thread-messages.logic";
import { ChatTranscriptCopy } from "@/components/chat/chat-transcript-copy";
import { ChatTurnStatus } from "@/components/chat/chat-turn-status";
import { turnPhaseFromParts } from "@/components/chat/chat-turn-status.logic";
import type {
  ApprovalToolPart,
  AskUserOutput,
  ChatAnonRestoration,
  ChatAttachmentPart,
  ChatPart,
  ChatUIMessage,
  ChatUIPart,
  ChatUITools,
  PersistedChatMessage,
  RegisteredChatUIToolCallPart,
  ResolvedChatAssistantTurnOutcome,
} from "@/components/chat/chat-ui-tools";
import {
  getAwaitedAssistantMessageId,
  getPausedChatTurn,
  hasApprovalResponseAwaitingModelStep,
  hasUserAnswerablePart,
  isApprovalPart,
  isOpaquePersistedChatToolCallPart,
  isPendingApprovalPart,
  resolveChatAssistantTurnOutcome,
  savedPlaybookId,
} from "@/components/chat/chat-ui-tools";
import {
  canForkAssistantMessage,
  canRetryAssistantMessage,
  canRetryChatRequest,
  isChatMessageEditRefusal,
  settledChatErrorKey,
} from "@/components/chat/chat-user-actions";
import {
  type ChatViewHeight,
  ChatViewHeightContext,
} from "@/components/chat/chat-view-height-context";
import { ConnectConnectorCard } from "@/components/chat/connect-connector-card";
import {
  AnsweredFromVersionNotice,
  ContextNotice,
  LocalRunFilesNotSharedNotice,
  LocalRunNotices,
} from "@/components/chat/context-notice";
import { GeneratedFilesCard } from "@/components/chat/generated-files-card";
import { LocalRunLimitReminder } from "@/components/chat/local-run-limit-reminder";
import { shownLocalRunNotices } from "@/components/chat/local-run-notices.logic";
import {
  LocalRunAnsweredQuestions,
  LocalRunQuestionCard,
} from "@/components/chat/local-run-question-card";
import { localRunQuestionCallId } from "@/components/chat/local-run-question.logic";
import { LocalRunRequestNotice } from "@/components/chat/local-run-request-notice";
import {
  askedLocalRunCall,
  awaitedLocalRunApproval,
  localRunRequestOfCall,
} from "@/components/chat/local-run-request.logic";
import { localRunSubagentConversation } from "@/components/chat/local-run-step-output";
import { LocalRunSubagentGroup } from "@/components/chat/local-run-subagent-card";
import { findCreateDocumentArtifactForMessage } from "@/components/chat/message-export-menu.logic";
import {
  type KeptMessage,
  MessageRewriteNote,
} from "@/components/chat/message-rewrite-note";
import { NeedsMatterCard } from "@/components/chat/needs-matter-card";
import type { CreateDocumentDestination } from "@/components/chat/needs-matter-card";
import { rehypeAnonSpans } from "@/components/chat/rehype-anon-spans";
import { RequestSecretCard } from "@/components/chat/request-secret-card";
import { SkillLawNotices } from "@/components/chat/skill-law-notices";
import { collectSourceChipEntries } from "@/components/chat/source-chips.logic";
import { SpawnSubagentsCard } from "@/components/chat/spawn-subagents-card";
import { StepDisclosures } from "@/components/chat/step-disclosures";
import { StreamdownMentionLink } from "@/components/chat/streamdown-mention-link";
import {
  PendingToolApprovalCard,
  ToolApprovalCard,
} from "@/components/chat/tool-approval-card";
import {
  mayHaveChangedSomething,
  TOOL_FAILURE_TREATMENT,
  ToolCallCard,
  toolFailureLabelKey,
} from "@/components/chat/tool-call-card";
import {
  getToolCallTitle,
  type ToolCallTitle,
  toolCallTitleText,
} from "@/components/chat/tool-call-title.logic";
import {
  TurnSkillActions,
  TurnSkills,
} from "@/components/chat/turn-skill-actions";
import { uiResourceRenderer } from "@/components/chat/ui-resource-renderer";
import { useChatErrorText } from "@/components/chat/use-chat-error-text";
import { useSteadyValue } from "@/components/chat/use-steady-value";
import {
  EditableUserMessage,
  useUserMessageEdit,
} from "@/components/chat/user-message-edit";
import type { UserMessageEditActions } from "@/components/chat/user-message-edit";
import { versionStarts } from "@/components/chat/version-change.logic";
import { VersionStartLine } from "@/components/chat/version-start-line";
import { WebSearchSources } from "@/components/chat/web-search-sources";
import { ActionRowCopyControl } from "@/components/copy-control";
import { DocumentIcon } from "@/components/document-icon";
import { UnscannedContentMark } from "@/components/inspector/unscanned-content-notice";
import { ProviderSetupGuidanceNotice } from "@/components/provider-diagnostic-content";
import {
  ReferenceRenderScope,
  useReferenceRenderWorkspaceId,
} from "@/components/references/reference-chip";
import {
  mentionAttrsToHref,
  mentionTagAttrs,
} from "@/components/references/reference.logic";
import { useAISettingsStep } from "@/components/use-ai-settings-step";
import { AssistantAnswerMetadata } from "@/features/chat/answer-edit/assistant-answer-metadata";
import { localRunLimitResetsAtFromThrown } from "@/features/chat/chat-local-run-limit";
import { chatMessageRowKey } from "@/features/chat/chat-message-row-keys";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import type { ChatQueueView } from "@/features/chat/chat-queue";
import {
  chatQueueHoldNoticeKey,
  queuedMessageNoticeKey,
  queueMoveTarget,
} from "@/features/chat/chat-queue.logic";
import {
  findDraftSendFailure,
  isChatChangedRefusal,
  offersSendWithoutAnonymization,
} from "@/features/chat/chat-request-error";
import {
  type ChatActivitySession,
  hasChatErrorCode,
} from "@/features/chat/chat-runtime";
import type { ChatThreadAnonymization } from "@/features/chat/chat-runtime-registry";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import {
  EarlierVersionComments,
  MessageCommentButton,
  MessageComments,
  useMessageCommentCount,
} from "@/features/chat/comments/thread-comments";
import { SuggestedFollowups } from "@/features/chat/components/suggested-followups";
import type { SuggestedFollowupsProps } from "@/features/chat/components/suggested-followups";
import type { ChatComputerWait } from "@/features/chat/desktop-launch.logic";
import { draftNoticeKey } from "@/features/chat/draft-notice";
import {
  ChatAnswerAttribution,
  ChatMessageSender,
} from "@/features/chat/thread-shares/chat-message-author";
import { ContinueInOwnChatButton } from "@/features/chat/thread-shares/continue-in-own-chat-button";
import { useDesktopLaunch } from "@/features/chat/use-desktop-launch";
import { useMaybeStickToBottomContext } from "@/hooks/use-stick-to-bottom";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { getAnalytics, useAnalytics } from "@/lib/analytics/provider";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { dedupeById } from "@/lib/dedupe-by-id";
import { openDesktopUrl } from "@/lib/desktop-bridge";
import { detached } from "@/lib/detached";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import {
  aiSettingsFailureKind,
  chatRefusal,
  isDisplayableAPIError,
} from "@/lib/errors/api";
import { providerDiagnosticFromThrown } from "@/lib/errors/provider-diagnostic";
import { ClientTelemetryError } from "@/lib/errors/telemetry";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  apiFileUrl,
  USER_FILE_RENDITION,
  userFileOf,
} from "@/lib/files/api-file-source";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { downloadFile } from "@/lib/utils";

type OlderMessagePagingOptions = {
  firstMessageId: string | null;
  hasOlderMessages: boolean;
  isLoadingOlder: boolean;
  loadOlderError: boolean;
  onLoadOlder: ChatThreadMessagesProps["onLoadOlder"];
  scrollRef: RefObject<HTMLDivElement | null> | null;
};

/** A steered message's tool call; its name is the API's, not a registered tool. */
const isSteerToolName = (name: string) => name === CHAT_LOCAL_RUN_STEER_TOOL;
const isLocalRunQuestionToolName = (name: string) =>
  name === CHAT_LOCAL_RUN_QUESTION_TOOL;

// Pages older messages in from a top sentinel and keeps the viewport
// anchored when they are prepended.
const useOlderMessagePaging = ({
  firstMessageId,
  hasOlderMessages,
  isLoadingOlder,
  loadOlderError,
  onLoadOlder,
  scrollRef,
}: OlderMessagePagingOptions) => {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const prevFirstMessageIdRef = useRef(firstMessageId);
  // Scroll height captured the instant a load-older request fires,
  // before the prepend grows the container above the viewport. Set
  // back to null once consumed so only a genuine prepend (not a
  // bottom-append/stream or a thread switch) restores scroll.
  const anchorScrollHeightRef = useRef<number | null>(null);

  const triggerLoadOlder = useLatestCallback(() => {
    const container = scrollRef?.current;
    if (container) {
      anchorScrollHeightRef.current = container.scrollHeight;
    }
    detached(onLoadOlder?.(), "chat-thread-messages.load-older");
  });

  // Drive the trigger from a top sentinel: when it scrolls into view
  // (with a buffer) and an older page exists, fetch it. The observer
  // re-arms each render so it tracks the latest `canLoadOlder` /
  // `isLoadingOlder` without firing while a fetch is in flight.
  useExternalSyncEffect(() => {
    const root = scrollRef?.current;
    const target = sentinelRef.current;
    if (
      !root ||
      !target ||
      !hasOlderMessages ||
      onLoadOlder === undefined ||
      isLoadingOlder ||
      loadOlderError
    ) {
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry?.isIntersecting) {
          return;
        }
        triggerLoadOlder();
      },
      { root, rootMargin: "240px 0px 0px 0px" },
    );

    observer.observe(target);
    return () => observer.disconnect();
    // Re-arm on paging state AND when the bound load callback changes: its
    // identity changes on thread switch, so this stops the observer from
    // fetching the previous thread's older page into the current transcript.
    // `loadOlderError` keeps the observer detached after a failure so it
    // cannot loop the request; the manual button is the only retry path.
  }, [
    hasOlderMessages,
    isLoadingOlder,
    loadOlderError,
    onLoadOlder,
    scrollRef,
    triggerLoadOlder,
  ]);

  // Scroll anchoring: a prepend changes the first message id and grows
  // scrollHeight above the viewport. Restore the previous offset before
  // paint so the message under the user's eye stays put. Bottom-appends
  // and streaming keep the first id, so they skip this and stick-to-
  // bottom handles them; a thread switch changes the id too but has no
  // captured anchor, so it is also skipped.
  useLayoutSyncEffect(() => {
    const previousFirstId = prevFirstMessageIdRef.current;
    prevFirstMessageIdRef.current = firstMessageId;
    const previousScrollHeight = anchorScrollHeightRef.current;
    anchorScrollHeightRef.current = null;
    if (previousFirstId === firstMessageId || previousScrollHeight === null) {
      return;
    }
    const container = scrollRef?.current;
    if (!container) {
      return;
    }
    // oxlint-disable-next-line react/immutability -- adjust the forwarded DOM node after a prepend to preserve the viewport anchor
    container.scrollTop += container.scrollHeight - previousScrollHeight;
  }, [firstMessageId, scrollRef]);

  return { sentinelRef, triggerLoadOlder };
};

/** A turn can persist an assistant message that shows nothing (only hidden
 *  reasoning, for example) ahead of the one holding its tool card and answer.
 *  Rendered, it is an empty block whose spacing opens a gap under the question.
 *  The last message always renders: its footer carries retry and stop. */
const showsNothing = (message: ChatUIMessage, isLast: boolean) =>
  message.role === "assistant" &&
  !isLast &&
  !carriesAnswerNotice(message) &&
  !hasVisibleAssistantParts(message.parts);

/** Only an answer offers message actions. Its whole box, gaps between its parts
 *  included, is the right-click target for what its "…" opens. */
const answerCanFork = ({
  generationActive,
  message,
  messages,
}: {
  generationActive: boolean;
  message: ChatUIMessage;
  messages: ChatUIMessage[];
}) =>
  CHAT_MESSAGE_RENDER_POLICY[message.role] === "assistant" &&
  canForkAssistantMessage({
    isGenerating: generationActive,
    messageId: message.id,
    messages,
  });

/** Only an answer offers actions. A role never changes, so neither does the
 *  shape of the tree around a message's content. */
const messageActionsThreadRef = (
  message: ChatUIMessage,
  threadRef: ChatThreadRef | undefined,
) =>
  CHAT_MESSAGE_RENDER_POLICY[message.role] === "assistant"
    ? threadRef
    : undefined;

/** The live status line of the turn that is running now. Memoized: the
 *  thread re-renders on every streamed chunk, while the line only changes
 *  with the running assistant message. */
const ActiveTurnStatus = memo(
  ({
    assistant,
    sentAt,
    plan,
  }: {
    assistant: ChatUIMessage | undefined;
    sentAt: number | null | undefined;
    plan: string | null;
  }) => {
    const t = useTranslations();
    const turnSentAt = sentAt ?? null;
    const phase =
      assistant &&
      turnPhaseFromParts(assistant.parts, (call) =>
        toolCallTitleText(getToolCallTitle(call), (key) => t(key)),
      );
    return (
      <ChatTurnStatus
        turn={
          phase === undefined || assistant === undefined
            ? { state: "submitted", phase: null, sentAt: turnSentAt }
            : {
                state: "streaming",
                phase:
                  plan &&
                  phase.type !== "waiting-for-input" &&
                  phase.type !== "waiting-for-approval"
                    ? { type: "using-tool", label: plan }
                    : phase,
                timing: assistant.metadata?.turnTiming,
                sentAt: turnSentAt,
              }
        }
      />
    );
  },
);

/**
 * The running turn's status line, handed to the run of steps it describes.
 * A turn whose message ends in a run of steps shows one line: the run's own,
 * naming the current step with the turn's clock, instead of a summary above
 * a second line saying the same. Null everywhere else.
 */
const LiveTurnStatusContext = createContext<
  ((plan: string | null) => ReactNode) | null
>(null);

/**
 * Whether a message ends in a run of steps that draws something: the run
 * `AssistantMessageParts` renders as live while the turn streams. A run
 * whose steps all show inside a subagent's group draws nothing of its own.
 */
const endsInDrawnStepRun = (message: ChatUIMessage): boolean => {
  const entries = toAssistantPartRenderEntries(message.parts);
  const answeredCalls = answeredLocalRunCallsOf(message);
  const intent = drawnIntentIndex(message, entries, answeredCalls, true);
  const last = toAssistantPartRenderGroups(entries, intent, answeredCalls).at(
    -1,
  );
  if (
    last?.kind !== "process" ||
    last.startIndex + last.items.length !== entries.length
  ) {
    return false;
  }
  const subagentGroups = toLocalRunSubagentGroups(
    toToolCallRenderEntries(entries),
  );
  return last.items
    .filter(
      (entry) =>
        (intent === null || entry !== entries[intent]) &&
        isVisibleProcessEntry(entry),
    )
    .some(
      (entry) =>
        !(
          entry.type === "standard" &&
          entry.part.type === "tool-call" &&
          subagentGroups.rowIn.has(entry.part.id)
        ),
    );
};

/**
 * Where a turn's live status line goes. The live run of steps (the latest
 * answer's last run) carries the line itself, so the turn reads one live
 * line, not two; otherwise it follows the turn.
 */
const placeLiveTurnStatus = ({
  isActive,
  latestAssistantId,
  sentAt,
  turnBody,
}: {
  isActive: boolean;
  latestAssistantId: string | null;
  sentAt: number | null | undefined;
  turnBody: readonly { message: ChatUIMessage }[];
}): { afterTurn: ReactNode; body: (messages: ReactNode) => ReactNode } => {
  const assistant = turnBody.findLast(
    (item) => item.message.role === "assistant",
  )?.message;
  const line = (plan: string | null) => (
    <ActiveTurnStatus assistant={assistant} sentAt={sentAt} plan={plan} />
  );
  const inRun =
    isActive &&
    assistant?.id === latestAssistantId &&
    endsInDrawnStepRun(assistant);
  return {
    afterTurn: isActive && !inRun ? line(null) : null,
    body: (messages) => (
      <LiveTurnStatusContext value={inRun ? line : null}>
        {messages}
      </LiveTurnStatusContext>
    ),
  };
};

/** A page that names no one: the thread is shared with nobody. */
const OWNER_AUTHORSHIP: ChatThreadAuthorship = { type: "owner" };

type ChatMessageNodeProps = {
  turnConsult: ChatActivityPartProps["part"] | undefined;
  activeFileName: ChatThreadMessagesProps["activeFileName"];
  activeOrganizationId: string;
  askUserEditAndRerun: ChatThreadMessagesProps["onAskUserEditAndRerun"];
  textDensity: NonNullable<ChatThreadMessagesProps["textDensity"]>;
  attributionPerson: ChatThreadPerson | null;
  attributionOfEdit: boolean;
  author: ChatThreadPerson | null;
  authorName: string | null | undefined;
  canFork: boolean;
  canRetry: boolean;
  contextMatterIds: readonly string[] | undefined;
  continuePaused: ChatThreadMessagesProps["onContinuePausedTurn"];
  disabled: boolean;
  exportArtifact: ReturnType<typeof findCreateDocumentArtifactForMessage>;
  followUps: ChatThreadMessagesProps["followUps"];
  isAwaitingUser: boolean;
  isGenerating: boolean;
  isLastAnswer: boolean;
  isLatestAssistantMessage: boolean;
  message: ChatUIMessage;
  onAnswerEdited: ChatThreadMessagesProps["onAnswerEdited"];
  onAskUserEditingChange: ChatThreadMessagesProps["onAskUserEditingChange"];
  onAskUserSubmit: ChatThreadMessagesProps["onAskUserSubmit"];
  onCreateDocumentResolve: ChatThreadMessagesProps["onCreateDocumentResolve"];
  onOpenCreateDocumentDraft: ChatThreadMessagesProps["onOpenCreateDocumentDraft"];
  onOpenCreatedDocument: ChatThreadMessagesProps["onOpenCreatedDocument"];
  onOpenPlaybook: ChatThreadMessagesProps["onOpenPlaybook"];
  onResend: ChatThreadMessagesProps["onResend"];
  readOnly: boolean;
  restorationPairs: readonly ChatAnonRestoration[];
  revisionThreadId: string | undefined;
  rewriteNote: ChatMessageRewriteMark | null;
  shouldShowToolCalls: boolean;
  streamdownComponents: ChatThreadMessagesProps["streamdownComponents"];
  threadAnonymization: ChatThreadMessagesProps["threadAnonymization"];
  threadRef: ChatThreadMessagesProps["threadRef"];
  turnRunning: boolean;
  userMessageEdit: UserMessageEditActions | undefined;
  workspaceId: ChatThreadMessagesProps["workspaceId"];
};

const ChatMessageNodeImpl = ({
  turnConsult,
  activeFileName,
  activeOrganizationId,
  askUserEditAndRerun,
  textDensity,
  attributionPerson,
  attributionOfEdit,
  author,
  authorName,
  canFork,
  canRetry,
  contextMatterIds,
  continuePaused,
  disabled,
  exportArtifact,
  followUps,
  isAwaitingUser,
  isGenerating,
  isLastAnswer,
  isLatestAssistantMessage,
  message,
  onAnswerEdited,
  onAskUserEditingChange,
  onAskUserSubmit,
  onCreateDocumentResolve,
  onOpenCreateDocumentDraft,
  onOpenCreatedDocument,
  onOpenPlaybook,
  onResend,
  readOnly,
  restorationPairs,
  revisionThreadId,
  rewriteNote,
  shouldShowToolCalls,
  streamdownComponents,
  threadAnonymization,
  threadRef,
  turnRunning,
  userMessageEdit,
  workspaceId,
}: ChatMessageNodeProps) => {
  const attribution =
    attributionPerson === null
      ? null
      : { person: attributionPerson, ofEdit: attributionOfEdit };
  return (
    <ChatRenderErrorBoundary
      fallback={<MessageRenderFallback message={message} />}
      resetOn={message.parts}
      surface="chat-message"
    >
      <Message
        className={cn(
          "group/answer",
          // Only the standalone transcript reserves space between turns.
          // Keep the full height when sources, comments or suggestions follow.
          !isLatestAssistantMessage &&
            "last:has-[[data-chat-answer-footer]:last-child>[data-chat-answer-actions]:only-child]:-mb-(--answer-gap-credit)",
        )}
        from={message.role}
        data-chat-message-id={message.id}
      >
        <ChatMessageActionsScope
          canExport={hasNonBlankTextPart(message)}
          canFork={canFork}
          contextMatterIds={contextMatterIds}
          exportArtifact={exportArtifact}
          localFilesUndone={message.metadata?.localFilesUndone !== undefined}
          message={message}
          threadRef={messageActionsThreadRef(message, threadRef)}
        >
          <MessageContent
            className={cn(
              textDensity === "compact" && COMPACT_QUESTION_CLASS,
              showsFullWidthResource(message) && "w-full",
            )}
          >
            <MessageBodyRender
              render={() => {
                const policy = CHAT_MESSAGE_RENDER_POLICY[message.role];
                switch (policy) {
                  case "activity":
                    return renderActivityMessage(message.parts);
                  case "assistant":
                    return (
                      <ChatAnswerDecisionProvider
                        message={message}
                        isAwaitingUser={isAwaitingUser}
                        threadAnonymization={threadAnonymization}
                        turnStatus={turnRunning ? "running" : "finished"}
                      >
                        <AssistantMessageParts
                          turnConsult={turnConsult}
                          activeFileName={activeFileName}
                          activeOrganizationId={activeOrganizationId}
                          textDensity={textDensity}
                          isAwaitingUser={isAwaitingUser}
                          isGenerating={isGenerating}
                          isLatestAssistantMessage={isLatestAssistantMessage}
                          message={message}
                          onAskUserEditAndRerun={askUserEditAndRerun}
                          onAskUserEditingChange={onAskUserEditingChange}
                          onAskUserSubmit={onAskUserSubmit}
                          onCreateDocumentResolve={onCreateDocumentResolve}
                          onOpenCreateDocumentDraft={onOpenCreateDocumentDraft}
                          onOpenCreatedDocument={onOpenCreatedDocument}
                          onOpenPlaybook={onOpenPlaybook}
                          readOnly={readOnly}
                          turnStatus={turnRunning ? "running" : "finished"}
                          shouldShowToolCalls={shouldShowToolCalls}
                          streamdownComponents={streamdownComponents}
                          workspaceId={workspaceId}
                          threadRef={threadRef}
                        />
                        <AnswerFooter
                          density={textDensity}
                          followUps={followUps}
                          message={message}
                          latestMessageId={
                            isLatestAssistantMessage ? message.id : null
                          }
                          onContinue={continuePaused}
                        >
                          <AnswerFooterMeta
                            latest={isLastAnswer}
                            attribution={attribution}
                            canFork={canFork}
                            canRetry={canRetry}
                            disabled={disabled}
                            message={message}
                            onAnswerEdited={onAnswerEdited}
                            onResend={onResend}
                            revisionThreadId={revisionThreadId}
                            threadRef={threadRef}
                            turnRunning={turnRunning}
                            workspaceId={workspaceId}
                          />
                        </AnswerFooter>
                      </ChatAnswerDecisionProvider>
                    );
                  case "text":
                    return (
                      <UserMessageBody
                        actions={userMessageEdit}
                        author={author}
                        authorName={authorName}
                        isGenerating={isGenerating}
                        message={message}
                        restorationPairs={restorationPairs}
                        rewriteNote={rewriteNote}
                        threadRef={threadRef}
                      />
                    );
                  default:
                    policy satisfies never;
                    return panic("Unhandled chat message render policy");
                }
              }}
            />
          </MessageContent>
        </ChatMessageActionsScope>
      </Message>
    </ChatRenderErrorBoundary>
  );
};

const areTextMessagePropsEqual = (
  prev: ChatMessageNodeProps,
  next: ChatMessageNodeProps,
): boolean =>
  prev.author === next.author &&
  prev.authorName === next.authorName &&
  prev.contextMatterIds === next.contextMatterIds &&
  prev.isGenerating === next.isGenerating &&
  prev.restorationPairs === next.restorationPairs &&
  prev.rewriteNote === next.rewriteNote &&
  prev.threadRef === next.threadRef &&
  prev.userMessageEdit === next.userMessageEdit;

const areAssistantStatePropsEqual = (
  prev: ChatMessageNodeProps,
  next: ChatMessageNodeProps,
): boolean =>
  prev.turnConsult === next.turnConsult &&
  prev.activeFileName === next.activeFileName &&
  prev.activeOrganizationId === next.activeOrganizationId &&
  prev.textDensity === next.textDensity &&
  prev.attributionOfEdit === next.attributionOfEdit &&
  prev.attributionPerson === next.attributionPerson &&
  prev.canFork === next.canFork &&
  prev.canRetry === next.canRetry &&
  prev.contextMatterIds === next.contextMatterIds &&
  prev.disabled === next.disabled &&
  prev.exportArtifact === next.exportArtifact &&
  prev.followUps === next.followUps &&
  prev.isAwaitingUser === next.isAwaitingUser &&
  prev.isGenerating === next.isGenerating &&
  prev.isLastAnswer === next.isLastAnswer &&
  prev.isLatestAssistantMessage === next.isLatestAssistantMessage &&
  prev.readOnly === next.readOnly &&
  prev.revisionThreadId === next.revisionThreadId &&
  prev.shouldShowToolCalls === next.shouldShowToolCalls &&
  prev.streamdownComponents === next.streamdownComponents &&
  prev.threadAnonymization === next.threadAnonymization &&
  prev.threadRef === next.threadRef &&
  prev.turnRunning === next.turnRunning &&
  prev.workspaceId === next.workspaceId;

const areAssistantHandlerPropsEqual = (
  prev: ChatMessageNodeProps,
  next: ChatMessageNodeProps,
): boolean =>
  prev.askUserEditAndRerun === next.askUserEditAndRerun &&
  prev.continuePaused === next.continuePaused &&
  prev.onAnswerEdited === next.onAnswerEdited &&
  prev.onAskUserEditingChange === next.onAskUserEditingChange &&
  prev.onAskUserSubmit === next.onAskUserSubmit &&
  prev.onCreateDocumentResolve === next.onCreateDocumentResolve &&
  prev.onOpenCreateDocumentDraft === next.onOpenCreateDocumentDraft &&
  prev.onOpenCreatedDocument === next.onOpenCreatedDocument &&
  prev.onOpenPlaybook === next.onOpenPlaybook &&
  prev.onResend === next.onResend;

const areChatMessageNodePropsEqual = (
  prev: ChatMessageNodeProps,
  next: ChatMessageNodeProps,
): boolean => {
  if (prev.message !== next.message) {
    return false;
  }
  const policy = CHAT_MESSAGE_RENDER_POLICY[next.message.role];
  switch (policy) {
    case "activity":
      return true;
    case "text":
      return areTextMessagePropsEqual(prev, next);
    case "assistant":
      return (
        areAssistantStatePropsEqual(prev, next) &&
        areAssistantHandlerPropsEqual(prev, next)
      );
    default:
      policy satisfies never;
      return panic("Unhandled chat message render policy");
  }
};

/**
 * Per-message memo boundary so settled turns skip re-rendering on every
 * streamed chunk appended to the active turn.
 */
const ChatMessageNode = memo(ChatMessageNodeImpl, areChatMessageNodePropsEqual);

// The page-wide Switch back notice owns this refusal. Keep the runtime
// error so the thread can rejoin a live turn after the switch.
const showThreadError = (error: Error | undefined): error is Error => {
  if (!error || hasChatErrorCode(error, PAGE_MEMBER_CHANGED_CODE)) {
    return false;
  }
  const draft = findDraftSendFailure(error);
  return !draft || draftNoticeKey(draft.cause, draft.delivery) === undefined;
};

/** A consult starts as a standalone message and becomes the first part of the
 *  stored answer. Drawn once per turn, its DOM target lasts through pointer-up. */
const openingConsult = (
  first: ChatUIMessage | undefined,
): ChatActivityPartProps["part"] | undefined => {
  const part = first?.parts.at(0);
  return part?.type === "activity" &&
    part.activityType === CHAT_CONSULT_ACTIVITY_TYPE &&
    (first?.role === "assistant" ||
      (first?.role === "activity" && first.parts.length === 1))
    ? part
    : undefined;
};

type ChatViewHeightScopeProps = {
  children: ReactNode;
  messages: ChatUIMessage[];
  running: boolean;
};

const ChatViewHeightScope = ({
  children,
  messages,
  running,
}: ChatViewHeightScopeProps) => {
  // An answered approval has no request of its own until the turn goes on.
  const viewHeight: ChatViewHeight =
    running ||
    getAwaitedAssistantMessageId(messages) !== null ||
    hasApprovalResponseAwaitingModelStep({ messages })
      ? "kept"
      : "follows";
  return (
    <ChatViewHeightContext value={viewHeight}>{children}</ChatViewHeightContext>
  );
};

export const ChatThreadMessages = ({
  activeSkill,
  activitySession,
  activeFileFieldId,
  activeFileName,
  textDensity = "default",
  branchSource,
  error,
  followUps,
  hasOlderMessages = false,
  isGenerating = false,
  isLoadingOlder = false,
  loadOlderError = false,
  messages: rawMessages,
  onLoadOlder,
  onAnswerEdited,
  answerRewriteAvailability = "unknown",
  threadAnonymization,
  scrollContainerRef,
  onResend,
  onSendWithoutAnonymization,
  onAskUserSubmit,
  onAskUserEditAndRerun,
  onAskUserEditingChange,
  onContinuePausedTurn,
  onCreateDocumentResolve,
  onOpenCreateDocumentDraft,
  onOpenCreatedDocument,
  onOpenPlaybook,
  readOnly = false,
  authorship = OWNER_AUTHORSHIP,
  viewer,
  showToolCallDetails,
  showToolCalls,
  stickyUserMessages = false,
  computerWait = null,
  turnSentAt,
  queue,
  streamdownComponents,
  threadRef,
  userMessageEdit,
  workspaceId,
}: ChatThreadMessagesProps) => {
  const { activeOrganizationId } = useChatApproval();
  // The transcript can briefly hold both the optimistic streamed copy and the
  // persisted copy of one message during the per-turn refetch handoff; both
  // carry the same id, so React would render it twice. Collapse by id before
  // any downstream read.
  const messages = useMemo(() => dedupeById(rawMessages), [rawMessages]);
  // A reader of a shared chat answers and approves nothing: no card waits on
  // them, so each shows its settled face.
  const authorOf = viewerMessageAuthors(authorship, viewer);
  const turnActionFor = turnActionsBy({ authorOf, viewer });
  const rewrites = transcriptRewrites({
    authorOf,
    authorship,
    messages,
    threadRef,
    viewer,
  });
  const rewriteAction = rewrites.action;
  const awaitedAssistantMessageId = useAwaitedAnswerId(
    messages,
    readOnly,
    turnActionFor,
  );
  const generationActive = error === undefined && isGenerating;
  const { lastAnswerId, retryableAssistantMessageId } =
    useAnswerTargets(messages);
  const continuePaused = generationActive ? undefined : onContinuePausedTurn;
  const turns = buildMessageTurns(messages);
  const startedVersions = versionStarts(messages);
  const activeTurnMessageIds = activeTurnMessageIdsOf(turns, generationActive);
  // Null when this list renders outside a `Conversation` (the file-chat
  // overlay uses its own scroll container and never wires load-older).
  const stick = useMaybeStickToBottomContext();
  const scrollRef = scrollContainerRef ?? stick?.scrollElementRef ?? null;
  const { sentinelRef, triggerLoadOlder } = useOlderMessagePaging({
    firstMessageId: messages.at(0)?.id ?? null,
    hasOlderMessages,
    isLoadingOlder,
    loadOlderError,
    onLoadOlder,
    scrollRef,
  });
  const canLoadOlder = hasOlderMessages && onLoadOlder !== undefined;

  // Rendered per message in both the flat and sticky layouts, so the message
  // body markup stays identical across surfaces; only the surrounding turn
  // grouping differs when `stickyUserMessages` is on.
  const renderMessageNode = (
    message: ChatUIMessage,
    index: number,
    turnConsult?: ChatActivityPartProps["part"],
  ) => {
    if (showsNothing(message, index === messages.length - 1)) {
      return null;
    }
    const canFork = answerCanFork({ generationActive, message, messages });
    const author = authorOf(message);
    const turnAction = turnActionFor(message);
    const attribution =
      CHAT_MESSAGE_RENDER_POLICY[message.role] === "assistant"
        ? rewrites.attributionOf(author, index)
        : null;
    const isTextMessage = CHAT_MESSAGE_RENDER_POLICY[message.role] === "text";
    return (
      <ChatMessageNode
        turnConsult={turnConsult}
        activeFileName={activeFileName}
        activeOrganizationId={activeOrganizationId}
        askUserEditAndRerun={turnAction(onAskUserEditAndRerun)}
        textDensity={textDensity}
        attributionOfEdit={attribution?.ofEdit ?? false}
        attributionPerson={attribution?.person ?? null}
        author={author}
        authorName={isTextMessage ? rewrites.othersName(author) : undefined}
        canFork={canFork}
        canRetry={
          CHAT_MESSAGE_RENDER_POLICY[message.role] === "assistant" &&
          canRetryAssistantMessage({
            error,
            isGenerating: generationActive,
            messageId: message.id,
            messages,
          })
        }
        contextMatterIds={branchSource?.contextMatterIds}
        continuePaused={turnAction(continuePaused)}
        disabled={generationActive || !!awaitedAssistantMessageId}
        exportArtifact={
          canFork ? findCreateDocumentArtifactForMessage(messages, index) : null
        }
        followUps={followUps}
        isAwaitingUser={awaitedAssistantMessageId === message.id}
        isGenerating={generationActive}
        isLastAnswer={message.id === lastAnswerId}
        isLatestAssistantMessage={message.id === retryableAssistantMessageId}
        key={chatMessageRowKey(activitySession, message.id)}
        message={message}
        onAnswerEdited={turnAction(onAnswerEdited)}
        onAskUserEditingChange={onAskUserEditingChange}
        onAskUserSubmit={onAskUserSubmit}
        onCreateDocumentResolve={onCreateDocumentResolve}
        onOpenCreateDocumentDraft={onOpenCreateDocumentDraft}
        onOpenCreatedDocument={onOpenCreatedDocument}
        onOpenPlaybook={onOpenPlaybook}
        onResend={rewriteAction(onResend)}
        readOnly={readOnly}
        restorationPairs={
          isTextMessage
            ? getFollowingAssistantRestorations(messages, index)
            : EMPTY_RESTORATION_PAIRS
        }
        revisionThreadId={turnAction(threadRef?.threadId)}
        rewriteNote={isTextMessage ? rewrites.noteOf(message) : null}
        shouldShowToolCalls={showToolCallDetails ?? showToolCalls ?? false}
        streamdownComponents={streamdownComponents}
        threadAnonymization={threadAnonymization}
        threadRef={threadRef}
        turnRunning={activeTurnMessageIds.has(message.id)}
        userMessageEdit={rewriteAction(userMessageEdit)}
        workspaceId={workspaceId}
      />
    );
  };

  return (
    // Sent messages persist a same-matter mention without its matter; the
    // scope gives every reference chip below the thread's matter.
    <ChatActivitySessionContext value={activitySession}>
      <ChatViewHeightScope messages={messages} running={generationActive}>
        <ReferenceRenderScope workspaceId={workspaceId}>
          {scrollRef !== null && <ChatTranscriptCopy rootRef={scrollRef} />}
          {branchSource !== undefined && scrollRef !== null && (
            <ChatSelectionToolbar
              key={branchSource.threadRef.threadId}
              rootRef={scrollRef}
              source={branchSource}
              messages={messages}
              isGenerating={generationActive}
              onAnswerEdited={ownChatOnly(viewer, onAnswerEdited)}
              answerRewriteAvailability={answerRewriteAvailability}
            />
          )}
          {canLoadOlder && (
            <LoadOlderSentinel
              isLoadingOlder={isLoadingOlder}
              onLoadOlder={triggerLoadOlder}
              ref={sentinelRef}
            />
          )}
          {turns.map((turn, turnIndex) => {
            const live = placeLiveTurnStatus({
              turnBody: turn.body,
              isActive:
                generationActive &&
                turnIndex === turns.length - 1 &&
                computerWait === null,
              latestAssistantId: retryableAssistantMessageId,
              sentAt: turnSentAt,
            });
            const first = turn.body.at(0)?.message;
            const turnConsult = openingConsult(first);
            const body = live.body(
              <TurnSkills
                activeSkillId={activeSkill?.skillId}
                header={turn.type === "user" ? turn.header : undefined}
                body={turn.body}
              >
                {turn.type === "user" && (
                  <EarlierVersionComments afterMessageId={turn.header.id} />
                )}
                {turnConsult && first && (
                  <ChatRenderErrorBoundary
                    fallback={<MessageRenderFallback message={first} />}
                    resetOn={turnConsult}
                    surface="chat-message"
                  >
                    <Message from="activity" data-chat-message-id={first.id}>
                      <MessageContent className="w-full">
                        <ChatActivityPart part={turnConsult} />
                      </MessageContent>
                    </Message>
                  </ChatRenderErrorBoundary>
                )}
                {turn.body.map(({ message, index }) => {
                  const shownAsConsult =
                    turnConsult !== undefined &&
                    message === first &&
                    message.role === "activity";
                  return (
                    <Fragment
                      key={chatMessageRowKey(activitySession, message.id)}
                    >
                      {!shownAsConsult &&
                        renderMessageNode(
                          message,
                          index,
                          message === first ? turnConsult : undefined,
                        )}
                      <EarlierVersionComments afterMessageId={message.id} />
                    </Fragment>
                  );
                })}
              </TurnSkills>,
            );
            if (turn.type === "orphan") {
              return (
                <ConsultDisclosureScope
                  key={first && chatMessageRowKey(activitySession, first.id)}
                >
                  {body}
                  {live.afterTurn}
                </ConsultDisclosureScope>
              );
            }
            const headerAuthor = authorOf(turn.header);
            return (
              <ConsultDisclosureScope key={turn.header.id}>
                <VersionStartLine
                  openFileFieldId={activeFileFieldId}
                  version={startedVersions.get(turn.header.id)}
                  workspaceId={workspaceId}
                />
                {stickyUserMessages ? (
                  <StickyUserTurn
                    textDensity={textDensity}
                    authorName={rewrites.othersName(headerAuthor)}
                    headerMessage={turn.header}
                    isGenerating={generationActive}
                    restorationPairs={getFollowingAssistantRestorations(
                      messages,
                      turn.index,
                    )}
                    rewriteNote={rewrites.noteOf(turn.header)}
                    scrollRef={scrollRef}
                    sender={headerAuthor}
                    threadRef={threadRef}
                    userMessageEdit={rewriteAction(userMessageEdit)}
                  >
                    {body}
                    {live.afterTurn}
                  </StickyUserTurn>
                ) : (
                  <>
                    {renderMessageNode(turn.header, turn.index)}
                    {body}
                    {live.afterTurn}
                  </>
                )}
              </ConsultDisclosureScope>
            );
          })}
          {showThreadError(error) && (
            <ChatErrorMessage
              answer={messages.at(-1)}
              error={error}
              isGenerating={generationActive}
              onResend={onResend}
              onSendWithoutAnonymization={onSendWithoutAnonymization}
              threadRef={threadRef}
            />
          )}
          {generationActive && computerWait !== null && (
            <ComputerWaitIndicator wait={computerWait} />
          )}
          {queue !== undefined && queue.items.length > 0 && (
            <QueuedUserMessages queue={queue} viewer={viewer} />
          )}
        </ReferenceRenderScope>
      </ChatViewHeightScope>
    </ChatActivitySessionContext>
  );
};

const COMPACT_QUESTION_CLASS = "group-[.is-user]:text-[0.8125rem]/5";

type StickyUserTurnProps = {
  textDensity: NonNullable<ChatThreadMessagesProps["textDensity"]>;
  authorName: string | null | undefined;
  headerMessage: PersistedChatMessage;
  isGenerating: boolean;
  restorationPairs: readonly ChatAnonRestoration[];
  rewriteNote: ChatMessageRewriteMark | null;
  scrollRef: RefObject<HTMLDivElement | null> | null;
  userMessageEdit: UserMessageEditActions | undefined;
  /** Who sent the message in a shared thread; null in a private one. */
  sender: ChatThreadPerson | null;
  threadRef: ChatThreadRef | undefined;
  children: ReactNode;
};

const STICKY_USER_HEADER_NATURAL_HEIGHT_VAR =
  "--sticky-user-header-natural-height";
const STICKY_USER_HEADER_STICK_AT_VAR = "--sticky-user-header-stick-at";

/** Publishes a header's measured height and where it pins (see
 *  `stickyUserHeaderLayout`) on its turn, for the header and its sentinel. */
const publishStickyUserHeaderLayout = (
  turn: HTMLElement,
  naturalHeight: number,
) => {
  const { stickAt } = stickyUserHeaderLayout(naturalHeight);
  turn.style.setProperty(
    STICKY_USER_HEADER_NATURAL_HEIGHT_VAR,
    `${String(naturalHeight)}px`,
  );
  turn.style.setProperty(
    STICKY_USER_HEADER_STICK_AT_VAR,
    `${String(stickAt)}px`,
  );
};

/**
 * One turn in the sticky layout: a user header pinned to the top of the
 * scroll container while its answer scrolls beneath. The header only sticks
 * within this `section`, so once the answer is fully scrolled past the next
 * turn's header takes over.
 */
const StickyUserTurn = ({
  textDensity,
  authorName,
  headerMessage,
  isGenerating,
  restorationPairs,
  rewriteNote,
  scrollRef,
  sender,
  threadRef,
  userMessageEdit,
  children,
}: StickyUserTurnProps) => {
  const t = useTranslations();
  const messageEdit = useUserMessageEdit({
    actions: userMessageEdit,
    authorName,
    isGenerating,
    message: headerMessage,
  });
  const turnRef = useRef<HTMLElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const stickSentinelRef = useRef<HTMLDivElement>(null);
  const stickyHeaderRef = useRef<HTMLDivElement>(null);
  const holdAt = useMaybeStickToBottomContext()?.holdAt;
  const [expanded, setExpanded] = useState(false);
  const questionRef = useRef<HTMLDivElement>(null);
  const [longQuestion, setLongQuestion] = useState(false);
  // Expanding a letter grows the transcript just like a streamed answer.
  // Hold its opening in view before the follow-to-bottom observer runs.
  useLayoutSyncEffect(() => {
    const start = sentinelRef.current;
    const viewport = scrollRef?.current;
    if (
      expanded &&
      start &&
      viewport &&
      viewport.scrollHeight > viewport.clientHeight
    ) {
      holdAt?.(start, "start");
    }
  }, [expanded, holdAt, scrollRef]);
  useExternalSyncEffect(() => {
    const question = questionRef.current;
    if (!question || expanded || textDensity !== "default") {
      return undefined;
    }
    const measure = () => {
      setLongQuestion(question.scrollHeight > question.clientHeight + 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(question);
    return () => observer.disconnect();
  }, [expanded, headerMessage.parts, messageEdit.editing, textDensity]);
  const [isStuck, setIsStuck] = useState(false);
  // An open edit stays in flow at full size: pinned, the editor would cover
  // the answer it is being edited above.
  const isPinned = isStuck && !messageEdit.editing;
  const fileParts = userAttachmentParts(headerMessage.parts);
  // A file-only turn (attachments, no visible text) would pin as an empty
  // bubble once stuck, because the full attachments row hides while stuck and
  // there is no text clamp to fall back on. Keep a compact count chip in that
  // case so the pinned context is never blank; turns that have text keep the
  // current behavior (attachments hidden, text clamped).
  const hasVisibleText = headerMessage.parts.some(
    (part) =>
      part.type === "text" &&
      !isChatPastedTextPart(part) &&
      part.content.trim().length > 0,
  );

  // A clamped paragraph would hide a focusable pencil. Put it beside
  // Show more until the last word is actually visible.
  const pencil = messageEdit.editing ? null : messageEdit.editor;
  const inlinePencil =
    textDensity === "default" && hasVisibleText && (!longQuestion || expanded);

  // The compact pinned header must be a visual change only. If collapsing
  // its text also changes this turn's in-flow height, Chrome's scroll
  // anchoring moves the sentinel back below the sticky boundary; that
  // immediately expands the header again and creates a render/scroll loop.
  // Capture the natural height before paint, then keep that outer layout box
  // stable while the inner pinned chrome becomes compact. The box pins only
  // once all of it but the pinned slice has scrolled away, so the bubble
  // sits flush on the answer instead of over an empty band.
  // Also re-measured when an edit opens or closes: an edit can end while the
  // turn is scrolled past its header, which pins in the same commit, and the
  // pinned box only reports the height it was given. Its in-flow height is
  // read with the pinned styling lifted for that synchronous read, before
  // paint, so nothing flickers.
  useLayoutSyncEffect(() => {
    const turn = turnRef.current;
    const header = stickyHeaderRef.current;
    if (!turn || !header) {
      return;
    }
    const stuck = header.dataset["stuck"];
    header.dataset["stuck"] = "false";
    const naturalHeight = header.offsetHeight;
    if (stuck !== undefined) {
      header.dataset["stuck"] = stuck;
    }
    publishStickyUserHeaderLayout(turn, naturalHeight);
  }, [headerMessage.id, messageEdit.editing]);

  useExternalSyncEffect(() => {
    const turn = turnRef.current;
    const header = stickyHeaderRef.current;
    if (!turn || !header) {
      return undefined;
    }
    const observer = new ResizeObserver(() => {
      if (header.dataset["stuck"] !== "false") {
        return;
      }
      publishStickyUserHeaderLayout(turn, header.offsetHeight);
    });
    observer.observe(header);
    return () => observer.disconnect();
  }, [headerMessage.id]);

  // Stuck-detection: an out-of-flow 1px sentinel marks where the header pins
  // (`stickAt` below its natural top). Once it scrolls above the container's
  // top edge the header is pinned.
  // Re-armed on `headerMessage.id` so a thread switch or paginated prepend
  // rebinds the observer to this turn's live sentinel and container.
  useExternalSyncEffect(() => {
    const root = scrollRef?.current;
    const target = stickSentinelRef.current;
    if (!root || !target) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const stuck = sentinelIsAboveRoot(entries);
        if (stuck !== undefined) {
          setIsStuck(stuck);
        }
      },
      { root, rootMargin: "0px", threshold: [0] },
    );
    observer.observe(target);
    return () => observer.disconnect();
    // scrollRef/stickSentinelRef are stable refs; headerMessage.id re-arms on
    // thread switch or prepend.
  }, [scrollRef, headerMessage.id]);

  // Scroll the header back to its natural position. The header itself is
  // pinned at the top when stuck, so scrolling it into view is a no-op;
  // aligning the always-in-flow sentinel to the container top is what
  // reveals the start of this turn.
  const handleScrollBack = () => {
    const container = scrollRef?.current;
    const sentinel = sentinelRef.current;
    if (!container || !sentinel) {
      return;
    }
    // oxlint-disable-next-line react/immutability -- imperative scroll of the container DOM node (reached through the forwarded scrollRef prop) inside a click handler; a legitimate event-handler DOM mutation, not render state
    container.scrollTop +=
      sentinel.getBoundingClientRect().top -
      container.getBoundingClientRect().top;
  };

  return (
    <section
      className="group/question relative flex flex-col gap-4"
      data-chat-turn-id={headerMessage.id}
      ref={turnRef}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px"
        ref={sentinelRef}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-(--sticky-user-header-stick-at,0px) h-px"
        data-sticky-user-header-pin=""
        ref={stickSentinelRef}
      />
      <div
        className={cn(
          // Only needs to cover in-flow transcript content scrolling beneath
          // it (z-auto). The page-level stacking order (see chat-thread-page)
          // keeps the floating composer above the whole transcript, so this
          // must NOT climb high enough to overlay it. `z-10` is the ceiling.
          "group/sticky z-10",
          // Scrolls in flow until only the pinned slice is left in view. An
          // open edit scrolls away whole instead of leaving its last slice
          // stuck over the answer.
          !messageEdit.editing &&
            "top-[calc(var(--sticky-user-header-stick-at,0px)*-1)] group-last-of-type/question:sticky group-has-[[role=log]>[data-overflow-y-end]]/chat-surface:sticky",
          // Preserve the natural in-flow height while pinned. The compact
          // chrome below owns its own paint, so the transparent remainder
          // neither hides nor intercepts the answer scrolling underneath.
          "data-[stuck=true]:pointer-events-none data-[stuck=true]:h-(--sticky-user-header-natural-height)",
        )}
        data-heading={textDensity === "default"}
        data-stuck={isPinned ? "true" : "false"}
        ref={stickyHeaderRef}
      >
        <div
          className={cn(
            "bg-background pointer-events-auto relative",
            // Stuck: the pinned bubble starts at the top of the slice left in
            // view. Its height is the compact bubble's own, never a clip, so
            // the bubble keeps its rounded shape whatever the type metrics.
            "group-data-[stuck=true]/sticky:absolute group-data-[stuck=true]/sticky:inset-x-0 group-data-[stuck=true]/sticky:top-(--sticky-user-header-stick-at)",
            "group-data-[stuck=true]/sticky:pt-2",
            // The answer fades out as it scrolls under the pinned question.
            "after:from-background after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:hidden after:h-6 after:bg-linear-to-b after:to-transparent group-data-[stuck=true]/sticky:after:block",
          )}
        >
          {/* Behind the bubble: while stuck the bubble goes
              pointer-events-none so plain text falls through to this jump
              target, and only its interactive children re-enable clicks. */}
          {isPinned && (
            // An invisible hit area: a plain button paints nothing, so no
            // fill shows over the pinned header.
            <Button
              aria-label={t("chat.jumpToMessage")}
              className="absolute inset-0 z-0"
              onClick={handleScrollBack}
              variant="plain"
            />
          )}
          <ChatMessageSender
            className="mt-3 justify-start group-data-[stuck=true]/sticky:hidden"
            person={sender}
          />
          <TranscriptRewriteNote
            className="mt-3 justify-start group-data-[stuck=true]/sticky:hidden"
            messageId={headerMessage.id}
            note={rewriteNote}
            threadRef={threadRef}
          />
          <Message
            className={cn(
              "relative z-10",
              "group-data-[stuck=true]/sticky:pointer-events-none",
              "group-data-[stuck=true]/sticky:[&_a]:pointer-events-auto",
              "group-data-[stuck=true]/sticky:[&_button]:pointer-events-auto",
            )}
            from="user"
            data-chat-message-id={headerMessage.id}
          >
            <MessageContent
              className={cn(
                textDensity === "compact" && COMPACT_QUESTION_CLASS,
                messageEdit.editing && "hidden",
                textDensity === "default" && THREAD_QUESTION_CLASS,
              )}
            >
              {/* Only a turn with files draws the row: an empty one would
                  still take the bubble's gap above the text. */}
              {fileParts.length > 0 && (
                <div className="group-data-[stuck=true]/sticky:hidden">
                  <MessageAttachments parts={fileParts} />
                </div>
              )}
              {!hasVisibleText && fileParts.length > 0 && (
                <span className="text-muted-foreground hidden items-center gap-1 text-xs group-data-[stuck=true]/sticky:flex">
                  <PaperclipIcon aria-hidden="true" className="size-3" />
                  {t("chat.queuedAttachmentCount", { count: fileParts.length })}
                </span>
              )}
              <div
                className={cn(
                  // Two of the bubble's 24px lines.
                  "group-data-[stuck=true]/sticky:max-h-12 group-data-[stuck=true]/sticky:overflow-hidden",
                  // Fade the clipped overflow so a long pinned message dissolves
                  // instead of ending in a hard mid-glyph cut. The absolute-length
                  // stop (one line-height) keeps a single-line message wholly
                  // inside the opaque zone so it stays fully visible; the fade only
                  // bites once a second line overflows.
                  "group-data-[stuck=true]/sticky:[mask-image:linear-gradient(to_bottom,black_1.5rem,transparent)]",
                )}
              >
                <TruncatedText
                  hint={false}
                  render={<div ref={questionRef} />}
                  lines={textDensity === "default" && !expanded ? 3 : "none"}
                  className={cn(
                    expanded && "text-base/6 font-normal",
                    // Reserve the pencil even when clamped, so measuring the
                    // overflow never changes the line breaks. Follow the last
                    // Streamdown block's direction even in a different UI language.
                    pencil !== null &&
                      textDensity === "default" && [
                        "pe-8 [&>span]:-me-7",
                        "[&>[data-chat-prose]:last-of-type>div]:inline [&>[data-chat-prose]:last-of-type>div>div[dir]:last-child]:inline",
                        "[&>[data-chat-prose]:last-of-type>div>div[dir]:last-child>p:last-child]:inline [&>[data-chat-prose]:last-of-type>div>p:last-child]:inline",
                        "has-[>[data-chat-prose]:last-of-type>div>div[dir=ltr]:last-child]:[direction:ltr] has-[>[data-chat-prose]:last-of-type>div>div[dir=rtl]:last-child]:[direction:rtl]",
                      ],
                  )}
                >
                  {headerMessage.parts.map((part, partIndex) =>
                    part.type === "text" && !isChatPastedTextPart(part) ? (
                      <UserMessageText
                        // oxlint-disable-next-line react/no-array-index-key -- message.parts is append-only during streaming (never reordered/removed); index only disambiguates parts within this single message.
                        key={`${headerMessage.id}-user-text-${partIndex}`}
                        sent
                        restorationPairs={restorationPairs}
                        text={normalizeUserMessageTextForDisplay(part.content)}
                      />
                    ) : null,
                  )}
                  {inlinePencil && pencil}
                </TruncatedText>
                {longQuestion && (
                  <Button
                    aria-expanded={expanded}
                    className="group-data-[stuck=true]/sticky:hidden"
                    onClick={() => setExpanded(!expanded)}
                    size="sm"
                    variant="ghost"
                  >
                    {expanded ? t("common.showLess") : t("common.showMore")}
                  </Button>
                )}
                {!inlinePencil && pencil}
              </div>
            </MessageContent>
            {messageEdit.editing && messageEdit.editor}
          </Message>
        </div>
      </div>
      {children}
    </section>
  );
};

type LoadOlderSentinelProps = {
  isLoadingOlder: boolean;
  onLoadOlder: () => void;
  ref: React.Ref<HTMLDivElement>;
};

/**
 * Top-of-list paging affordance. The `div` is the IntersectionObserver
 * target that auto-loads when scrolled near; the button is the manual,
 * keyboard-accessible fallback. While a page is in flight it shows a
 * loader instead so the observer (re-armed only when idle) cannot
 * stack requests.
 */
const LoadOlderSentinel = ({
  isLoadingOlder,
  onLoadOlder,
  ref,
}: LoadOlderSentinelProps) => {
  const t = useTranslations();

  return (
    <div className="flex justify-center py-1" ref={ref}>
      {isLoadingOlder ? (
        <span
          aria-busy="true"
          className="text-muted-foreground text-xs"
          role="status"
        >
          {t("chat.loadingEarlierMessages")}
        </span>
      ) : (
        <Button onClick={onLoadOlder} size="sm" variant="ghost">
          {t("chat.loadEarlierMessages")}
        </Button>
      )}
    </div>
  );
};

// A just-sent message still holds the composer's `<entity-mention>` tags; show
// each as the link the server will persist for it, so the chip does not
// change when the server's copy replaces this one.
const replaceMentionTag = (rawAttrs: string) => {
  const attrs = mentionTagAttrs((name) => getMentionTagAttr(rawAttrs, name));
  const href = mentionAttrsToHref(attrs);
  const label = attrs.label;

  if (href === null || !label) {
    return "";
  }

  return `<a href="${href}">${label}</a>`;
};

const normalizeUserMessageTextForDisplay = (text: string) => {
  const openTag = "<entity-mention";
  const closeTag = "</entity-mention>";
  let cursor = 0;
  let result = "";

  while (cursor < text.length) {
    const start = text.indexOf(openTag, cursor);
    if (start === -1) {
      result += text.slice(cursor);
      break;
    }

    const tagEnd = text.indexOf(">", start + openTag.length);
    if (tagEnd === -1) {
      result += text.slice(cursor);
      break;
    }

    const isSelfClosing = text.slice(tagEnd - 1, tagEnd + 1) === "/>";
    const closedTagEnd = tagEnd + 1 + closeTag.length;
    const isClosed = text.slice(tagEnd + 1, closedTagEnd) === closeTag;
    if (!isSelfClosing && !isClosed) {
      result += text.slice(cursor, tagEnd + 1);
      cursor = tagEnd + 1;
      continue;
    }

    result += text.slice(cursor, start);
    result += replaceMentionTag(text.slice(start + openTag.length, tagEnd));
    cursor = isSelfClosing ? tagEnd + 1 : closedTagEnd;
  }

  return result;
};

/** Rendered apps that lay out across the whole message column. */
const FULL_WIDTH_RENDERERS: ReadonlySet<ReturnType<typeof uiResourceRenderer>> =
  new Set(["generated-visual", "stella-app"]);

const showsFullWidthResource = (message: ChatUIMessage) =>
  message.parts.some(
    (part) =>
      part.type === "ui-resource" &&
      FULL_WIDTH_RENDERERS.has(uiResourceRenderer(part.resource.mimeType)),
  );

const IMAGE_MEDIA_TYPES = Object.freeze([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** A part of a transcript message, or of an original a rewrite kept. */
type DrawnPart = ChatPart | KeptMessage["parts"][number];

const isChatAttachmentPart = (part: DrawnPart): part is ChatAttachmentPart =>
  part.type === "image" || part.type === "document";

const getAttachmentUrl = (part: ChatAttachmentPart): string =>
  part.source.value;

const getAttachmentMimeType = (part: ChatAttachmentPart): string =>
  "mimeType" in part.source && typeof part.source.mimeType === "string"
    ? part.source.mimeType
    : "application/octet-stream";

const getAttachmentFilename = (part: ChatAttachmentPart): string | undefined =>
  part.metadata?.filename;

const getAttachmentPlaceholder = (
  part: ChatAttachmentPart,
): string | undefined =>
  thumbnailPlaceholderOf(part.metadata?.placeholder) ?? undefined;

const getAttachmentUnscannedContent = (part: ChatAttachmentPart) =>
  knownUnscannedContentReasons(part.metadata?.unscannedContent);

type DownloadDataAttachmentOptions = {
  errorTitle: string;
  fileName: string;
  mimeType: string;
  url: string;
};

const downloadDataAttachment = ({
  errorTitle,
  fileName,
  mimeType,
  url,
}: DownloadDataAttachmentOptions): void => {
  const decoded = decodeBase64DataUrl(url);
  if (decoded.isErr()) {
    getAnalytics().captureError(decoded.error, {
      fingerprintKey: "downloadDataAttachment:failure",
      scope: { type: "handler", handlerId: "downloadDataAttachment:failure" },
    });
    notifyUserError(decoded.error, errorTitle);
    return;
  }

  downloadFile(
    new Blob([decoded.value], { type: mimeType }),
    fileName,
    "user-attachment",
  );
};

type UserAttachmentPart = ChatAttachmentPart | ChatPastedTextPart;

/** What the transcript draws above a member's text: files and pasted texts. */
const userAttachmentParts = (
  parts: readonly DrawnPart[],
): UserAttachmentPart[] =>
  parts.filter(
    (part): part is UserAttachmentPart =>
      isChatAttachmentPart(part) || isChatPastedTextPart(part),
  );

const MessageAttachments = ({
  parts,
}: {
  parts: readonly UserAttachmentPart[];
}) => {
  const t = useTranslations();

  if (parts.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap gap-1.5">
      {parts.map((part, index) => {
        if (isChatPastedTextPart(part)) {
          const pastedTextKey = `pasted-text-${index}`;
          return (
            <ChatAttachmentChip
              behavior={{ type: "sent" }}
              item={{
                type: "pasted_text",
                id: pastedTextKey,
                text: part.content,
              }}
              key={pastedTextKey}
            />
          );
        }
        const url = getAttachmentUrl(part);
        const filename = getAttachmentFilename(part);
        const mimeType = getAttachmentMimeType(part);
        const key = `${filename ?? "attachment"}-${index}`;
        const content = userFileOf(url, USER_FILE_RENDITION.content);
        const contentUrl = content === null ? null : apiFileUrl(content);
        const fallbackLabel = t("chat.attachment");
        if (IMAGE_MEDIA_TYPES.includes(mimeType) && content !== null) {
          // The backend sets `placeholder` (a blur data URL) only when a
          // thumbnail was generated, so its presence doubles as "serve the
          // smaller thumbnail instead of the full original."
          const placeholder = getAttachmentPlaceholder(part);
          const thumbnail = placeholder
            ? userFileOf(url, USER_FILE_RENDITION.thumbnail)
            : null;
          return (
            <ChatImageAttachment
              alt={filename ?? t("chat.attachedImage")}
              full={{ type: "api_file", file: content }}
              key={key}
              mimeType={mimeType}
              thumbnail={{ type: "api_file", file: thumbnail ?? content }}
              thumbnailStyle={
                placeholder
                  ? {
                      backgroundImage: `url("${placeholder}")`,
                      backgroundSize: "cover",
                      backgroundPosition: "center",
                    }
                  : undefined
              }
            />
          );
        }

        const title = filename ?? fallbackLabel;
        let open: AttachmentChipOpen = { type: "none" };
        if (contentUrl?.startsWith(DATA_URL_PREFIX)) {
          open = {
            type: "action",
            onClick: () =>
              downloadDataAttachment({
                errorTitle: t("errors.actionFailed"),
                fileName: title,
                mimeType,
                url: contentUrl,
              }),
          };
        } else if (contentUrl !== null) {
          open = { type: "link", href: contentUrl };
        }
        const notice = (
          <UnscannedContentMark reasons={getAttachmentUnscannedContent(part)} />
        );
        // As for images, `placeholder` marks a generated thumbnail (a
        // document's first page); a file without one keeps its chip.
        const placeholder = getAttachmentPlaceholder(part);
        const thumbnail = userFileOf(url, USER_FILE_RENDITION.thumbnail);
        if (placeholder !== undefined && thumbnail !== null) {
          return (
            <ChatThumbnailCard
              filename={title}
              key={key}
              mimeType={mimeType}
              notice={notice}
              open={open}
              placeholder={placeholder}
              thumbnail={{ type: "api_file", file: thumbnail }}
            />
          );
        }
        return (
          <AttachmentChip
            icon={({ className }) => (
              <DocumentIcon className={className} mimeType={mimeType} />
            )}
            key={key}
            kind="file"
            notice={notice}
            open={open}
            title={title}
          />
        );
      })}
    </div>
  );
};

// Runs a message body's render inside its own component, so a throw while
// building that body reaches the enclosing per-message error boundary
// instead of the thread's render.
const MessageBodyRender = ({ render }: { render: () => Awaited<ReactNode> }) =>
  render();

// Shown in place of one message whose content failed to render, so the
// rest of the thread and the composer stay usable.
const MessageRenderFallback = ({ message }: { message: ChatUIMessage }) => {
  const t = useTranslations();
  return (
    <Message from={message.role} data-chat-message-id={message.id}>
      <MessageContent>
        <p className="text-muted-foreground text-sm">
          {t("chat.messageUnavailable")}
        </p>
      </MessageContent>
    </Message>
  );
};

/**
 * The turn waits on its computer: for stella desktop to open before it is
 * sent, for the computer to pick the run up, with the time since the turn
 * was sent, or to come back after it went away mid-turn.
 */
const ComputerWaitIndicator = ({ wait }: { wait: ChatComputerWait }) => {
  const t = useTranslations();
  const label = (() => {
    switch (wait.status) {
      case "opening_desktop":
        return t("settings.account.desktopCardOpeningTitle");
      case "delivering":
        return t("chat.localRun.waitingForPickup");
      case "waiting":
        return t("chat.localRun.waitingForComputer");
      default:
        wait satisfies never;
        return panic("Unknown computer wait");
    }
  })();

  return (
    <Message from="assistant">
      <MessageContent>
        <div className="text-muted-foreground flex items-center gap-2 text-xs tabular-nums">
          {/* Only the wait is announced: the count would be read out every
              second, so it is shown but hidden from assistive technology,
              which reads when the turn was sent instead. */}
          <span className="flex items-center gap-2" role="status">
            <StatusMark status="pending" />
            {label}
          </span>
          {wait.status === "delivering" ? (
            <ElapsedSince since={wait.since} />
          ) : null}
        </div>
      </MessageContent>
    </Message>
  );
};

/** Whole seconds since `since`, counted live, and when that was. */
const ElapsedSince = ({ since }: { since: string }) => {
  const t = useTranslations();
  const format = useFormatter();
  const sinceMs = Temporal.Instant.from(since).epochMilliseconds;
  const [nowMs, setNowMs] = useState(
    () => Temporal.Now.instant().epochMilliseconds,
  );
  useExternalSyncEffect(() => {
    const interval = setInterval(
      () => setNowMs(Temporal.Now.instant().epochMilliseconds),
      1000,
    );
    return () => clearInterval(interval);
  }, [sinceMs]);
  return (
    <>
      <span aria-hidden="true">
        {format.number(Math.max(0, Math.floor((nowMs - sinceMs) / 1000)), {
          style: "unit",
          unit: "second",
          unitDisplay: "narrow",
        })}
      </span>
      <span className="sr-only">
        {t("chat.localRun.waitingSentAt", {
          time: format.dateTime(new Date(sinceMs), { timeStyle: "medium" }),
        })}
      </span>
    </>
  );
};

/**
 * A local run's usage limit with the time the harness said it resets, in the
 * member's own locale and time zone.
 */
const LocalRunLimitResetMessage = ({ resetsAt }: { resetsAt: string }) => {
  const t = useTranslations();
  const format = useFormatter();
  return t("chat.localRun.errorLimitResetsAt", {
    time: format.dateTime(new Date(resetsAt), MEDIUM_DATE_SHORT_TIME_FORMAT),
  });
};

/**
 * For a turn that failed because none of the member's computers was
 * connected: opens stella desktop on this click, waits for a computer to
 * connect, and then sends the turn again by itself, unless something
 * superseded this failure meanwhile (`holdResend`'s signal). One click
 * opens the desktop once; while it opens the button says so and takes no
 * other click.
 */
const OpenDesktopAndResendButton = ({
  disabled,
  holdResend,
  onResend,
}: {
  disabled: boolean;
  /** Starts this click's resend; its signal aborts once it is superseded. */
  holdResend: () => AbortSignal;
  onResend: (options?: ChatResendOptions) => void | PromiseLike<void>;
}) => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  const desktop = useDesktopLaunch(activeOrganizationId);
  const opening = desktop.state.type === "opening";
  return (
    <>
      <Button
        disabled={disabled || opening}
        disabledReason={
          opening
            ? t("settings.account.desktopCardOpeningTitle")
            : t("chat.answerEdit.waitForAnswer")
        }
        onClick={() => {
          const superseded = holdResend();
          detached(
            (async () => {
              const outcome = await desktop.launch();
              if (outcome === "connected" && !superseded.aborted) {
                await onResend();
              }
            })(),
            "chat-thread-messages.open-desktop-and-resend",
          );
        }}
        size="sm"
        variant="destructive-outline"
      >
        {opening
          ? t("settings.account.desktopCardOpeningTitle")
          : t("settings.account.desktopOpenApp")}
      </Button>
      {/* A button's label is not announced as it changes, so the launch's
          progress has its own status region, mounted before it changes. */}
      <span className="sr-only" role="status">
        {opening ? t("settings.account.desktopCardOpeningTitle") : ""}
      </span>
    </>
  );
};

/**
 * A co-worker's send refused because it would bring in matters someone in
 * the chat cannot open: beside the sentence that names them and says to ask
 * the owner, the one way out they can take themselves.
 */
const ScopeLockedWayOut = ({
  error,
  threadRef,
}: {
  error: Error;
  threadRef: ChatThreadRef | undefined;
}) =>
  threadRef !== undefined &&
  hasChatErrorCode(error, CHAT_THREAD_SHARE_REFUSAL_CODE.scopeLocked) ? (
    <ContinueInOwnChatButton
      threadRef={threadRef}
      variant="destructive-outline"
    />
  ) : null;

type ChatErrorMessageProps = {
  /** The answer that failed, for what its turn did before it ended. */
  answer?: ChatUIMessage | undefined;
  error: Error;
  isGenerating: boolean;
  /** The chat the error belongs to; offers the limit reminder when set. */
  threadRef?: ChatThreadRef | undefined;
  onResend?:
    ((options?: ChatResendOptions) => void | PromiseLike<void>) | undefined;
  onSendWithoutAnonymization?: (() => void | PromiseLike<void>) | undefined;
};

const errorActions = (props: ChatErrorMessageProps) => {
  // These actions regenerate the last stored answer, which belongs to a
  // different question when the new message is back in the composer.
  const draft = findDraftSendFailure(props.error);
  return {
    onResend: draft ? undefined : props.onResend,
    onSendWithoutAnonymization:
      !draft && offersSendWithoutAnonymization(props.error)
        ? props.onSendWithoutAnonymization
        : undefined,
    unconfirmed: draft?.delivery === "unknown",
  };
};

export const ChatErrorMessage = (props: ChatErrorMessageProps) => {
  const { answer, error, isGenerating, threadRef } = props;
  const t = useTranslations();
  const errorText = useChatErrorText();
  const { onResend, onSendWithoutAnonymization, unconfirmed } =
    errorActions(props);
  const providerDiagnostic = providerDiagnosticFromThrown(error);
  const settingsFailure = aiSettingsFailureKind(error);
  const settingsStep = useAISettingsStep({
    kind: settingsFailure,
    provider: providerDiagnostic?.provider,
  });
  const refusal = chatRefusal(error);
  const refusalKey = settledChatErrorKey(error);
  // A provider refusal shows its typed message and, for a known setup
  // problem, the fix; the provider's own wording is never shown.
  const setupCode = providerDiagnostic?.code ?? null;
  const rejectedInput =
    refusal !== null &&
    (refusal.status === 400 || refusal.status === 422) &&
    !isDisplayableAPIError(refusal);
  let errorMessage =
    settingsStep ?? refusal?.message ?? errorText({ answer, error });
  if (isChatMessageEditRefusal(error)) {
    errorMessage = t("chat.editMessageRefused");
  } else if (refusalKey !== undefined) {
    errorMessage = t(refusalKey);
  } else if (isChatChangedRefusal(error)) {
    errorMessage = t("chat.sendDraftRefused");
  } else if (rejectedInput) {
    errorMessage = t("errors.api.validation");
  }
  const failureKind = aiErrorKindFromMessage(error.message);
  const limitResetsAt =
    failureKind === "local_runner_limit_reached"
      ? localRunLimitResetsAtFromThrown(error)
      : null;
  // The turn was stored and failed because none of the member's computers
  // was connected: opening stella desktop is the fix, then a resend.
  const noComputerConnected = failureKind === "local_runner_no_computer";
  // The agent on the member's computer needs signing in or installing, which
  // happens in stella desktop's Settings: the card says where, and opens it
  // when stella desktop is on this computer.
  const desktopSettingsFix =
    failureKind !== undefined && isFixedInDesktopSettings(failureKind);
  // The resend an "Open stella desktop" click holds until a computer
  // connects belongs to this refusal: Resend, another refusal in its place,
  // or the card leaving the page (a new send, another thread) drops it. A
  // read of the thread derives the same refusal again as a new error object,
  // so the hold is keyed on what the refusal says, not on that object.
  const desktopResend = useRef<AbortController | null>(null);
  const refusalIdentity = `${error.name}:${error.message}`;
  useExternalSyncEffect(
    () => () => {
      desktopResend.current?.abort();
    },
    [refusalIdentity],
  );
  const holdDesktopResend = () => {
    desktopResend.current?.abort();
    const held = new AbortController();
    desktopResend.current = held;
    return held.signal;
  };

  if (actionAdmissionOutcome(error)) {
    return (
      <Message from="assistant">
        <MessageContent>
          <ActionAdmissionOutcome
            disabled={isGenerating}
            error={error}
            onRetry={
              onResend
                ? () => {
                    detached(onResend(), "chat-thread-messages.resend");
                  }
                : undefined
            }
          />
        </MessageContent>
      </Message>
    );
  }

  return (
    <Message from="assistant">
      <MessageContent className="bg-destructive/10 border-destructive/20 text-destructive max-w-md rounded-lg border px-3 py-2">
        <p className="text-sm">
          {limitResetsAt === null ? (
            errorMessage
          ) : (
            <LocalRunLimitResetMessage resetsAt={limitResetsAt} />
          )}
        </p>
        {unconfirmed && (
          <p className="text-sm">{t("chat.replyKept.messageUnconfirmed")}</p>
        )}
        {desktopSettingsFix && (
          <p className="text-sm">{t("chat.localRun.desktopSettingsSteps")}</p>
        )}
        <ProviderSetupGuidanceNotice code={setupCode} />
        <div className="flex flex-wrap gap-2">
          {onSendWithoutAnonymization && (
            <Button
              disabled={isGenerating}
              disabledReason={t("chat.answerEdit.waitForAnswer")}
              onClick={() => {
                detached(
                  onSendWithoutAnonymization(),
                  "chat-thread-messages.send-without-anonymization",
                );
              }}
              size="sm"
              variant="destructive-outline"
            >
              {t("chat.sendWithoutAnonymization")}
            </Button>
          )}
          {limitResetsAt !== null && threadRef !== undefined && (
            <LocalRunLimitReminder
              disabled={isGenerating}
              threadRef={threadRef}
            />
          )}
          {desktopSettingsFix && (
            <Button
              onClick={() => {
                openDesktopUrl(desktopAgentSettingsUrl());
              }}
              size="sm"
              variant="destructive-outline"
            >
              {t("settings.account.desktopOpenApp")}
            </Button>
          )}
          {onResend && noComputerConnected && (
            <OpenDesktopAndResendButton
              disabled={isGenerating}
              holdResend={holdDesktopResend}
              onResend={onResend}
            />
          )}
          <ScopeLockedWayOut error={error} threadRef={threadRef} />
          {settingsFailure !== null && (
            <AISettingsButton variant="destructive-outline" />
          )}
          {onResend && canRetryChatRequest(error) && (
            <Button
              disabled={isGenerating}
              disabledReason={t("chat.answerEdit.waitForAnswer")}
              onClick={() => {
                desktopResend.current?.abort();
                detached(onResend(), "chat-thread-messages.resend");
              }}
              size="sm"
              variant="destructive-outline"
            >
              {t("chat.resend")}
            </Button>
          )}
        </div>
      </MessageContent>
    </Message>
  );
};

const getMessageText = (message: PersistedChatMessage) => {
  const textParts: string[] = [];
  for (const part of message.parts) {
    if (part.type === "text" && part.content.trim()) {
      textParts.push(part.content);
    }
  }

  return textParts.join("\n\n").trim();
};

/**
 * A turn that reached its budget says so where it stopped, live and after a
 * reload alike (both read the stored outcome), and offers Continue on the
 * latest answer: nothing runs until the user sends it.
 */
/** The messages of the turn being generated, none while nothing runs. */
const activeTurnMessageIdsOf = (
  turns: ReturnType<typeof buildMessageTurns>,
  generationActive: boolean,
) =>
  new Set(
    generationActive ? turns.at(-1)?.body.map(({ message }) => message.id) : [],
  );

type PausedTurnNoticeProps = {
  message: PersistedChatMessage;
  /** The answer Continue is offered on: the latest one only. */
  latestMessageId: string | null | undefined;
  /** Absent while a turn generates. */
  onContinue: (() => void | PromiseLike<void>) | undefined;
};

/**
 * The row under an answer (where a paused turn stopped, then `children`),
 * then what to ask next when the suggestions follow this answer, both at the
 * transcript's density. The `ActionRow` sizes every item in the row.
 */
const AnswerFooter = ({
  children,
  density,
  followUps,
  ...notice
}: PausedTurnNoticeProps & {
  children: ReactNode;
  density: ActionRowDensity;
  followUps: SuggestedFollowupsProps | undefined;
}) => (
  <>
    <ActionRow
      data-chat-answer-footer
      data-chat-turn-finished={
        notice.message.metadata?.turnTiming?.status === "finished"
          ? ""
          : undefined
      }
      data-chat-copy-exclude
      density={density}
    >
      <PausedTurnNotice {...notice} />
      {children}
    </ActionRow>
    <MessageComments messageId={notice.message.id} />
    {followUps?.messageId === notice.message.id && (
      <SuggestedFollowups {...followUps} density={density} />
    )}
  </>
);

/** Where a paused answer stopped, with Continue on the latest answer. */
const PausedTurnNotice = ({
  message,
  latestMessageId,
  onContinue: continueTurn,
}: PausedTurnNoticeProps) => {
  const t = useTranslations();
  const paused = getPausedChatTurn(message);
  if (paused === null) {
    return null;
  }
  const onContinue = message.id === latestMessageId ? continueTurn : undefined;

  return (
    <ActionRowGroup data-chat-turn-paused>
      <ActionRowMeta role="status">
        {t("chat.turnPaused.status", { count: paused.toolCalls })}
      </ActionRowMeta>
      {onContinue !== undefined && (
        <ActionRowButton
          onClick={() => {
            detached(onContinue(), "chat-thread-messages.continue-paused-turn");
          }}
          variant="outline"
        >
          {t("chat.turnPaused.continue")}
        </ActionRowButton>
      )}
    </ActionRowGroup>
  );
};

const answerRetryLabelKey = (
  outcome: ResolvedChatAssistantTurnOutcome,
  endedUnfinished: boolean,
) =>
  !endedUnfinished &&
  (outcome.type === "completed" || outcome.type === "legacy-completed")
    ? "common.regenerate"
    : "common.retry";

const AssistantMessageActions = ({
  latest,
  turnRunning,
  canFork: forkOffered,
  canRetry: retryOffered,
  endedUnfinished,
  message,
  onResend,
  threadRef,
}: {
  latest: boolean;
  turnRunning: boolean;
  /** `canForkAssistantMessage`: also whether the answer may be exported. */
  canFork: boolean;
  /** `canRetryAssistantMessage`. */
  canRetry: boolean;
  /** The turn settled at a failed step without an answer. */
  endedUnfinished: boolean;
  message: PersistedChatMessage;
  onResend?:
    ((options?: ChatResendOptions) => void | PromiseLike<void>) | undefined;
  /** Present on the main chat surface; enables the export action. Omitted on
   *  embedded surfaces (file-chat overlay, template studio) that don't export. */
  threadRef?: ChatThreadRef | undefined;
}) => {
  const t = useTranslations();
  const text = useMemo(
    () =>
      turnRunning && !hasAssistantAnswerContent(message.parts)
        ? ""
        : getMessageText(message),
    [message, turnRunning],
  );
  const comments = useMessageCommentCount(message.id);
  const canRetry = Boolean(onResend) && retryOffered;
  const canFork = Boolean(threadRef) && forkOffered;
  const outcome = resolveChatAssistantTurnOutcome(message);
  const retryLabel = t(answerRetryLabelKey(outcome, endedUnfinished));
  const stoppedByUser =
    outcome.type === "cancelled" && outcome.reason === "user-stop";

  const unfinished = endedUnfinished && !stoppedByUser;

  if (!text && !canRetry && !canFork && !stoppedByUser && !unfinished) {
    return null;
  }

  return (
    <ActionRowGroup data-chat-answer-actions>
      {stoppedByUser && (
        <ActionRowMeta role="status">{t("chat.stopped")}</ActionRowMeta>
      )}
      {/* The one place a turn that ended at a failed step says so: its
          steps stay calm, and Retry sits beside this line. */}
      {unfinished && (
        <ActionRowMeta role="status">
          {t("chat.answerNotFinished")}
        </ActionRowMeta>
      )}
      <div
        className={cn(
          "flex min-w-0 items-center gap-1",
          !unfinished && !stoppedByUser && "-ms-2",
        )}
      >
        {!turnRunning && comments > 0 && (
          <MessageCommentButton messageId={message.id} />
        )}
        <div
          data-chat-answer-controls
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-1",
            !latest &&
              !unfinished &&
              !stoppedByUser &&
              "group-focus-within/answer:opacity-100 group-hover/answer:opacity-100 has-[[aria-expanded=true]]:opacity-100 pointer-fine:opacity-0",
          )}
        >
          {text && <ActionRowCopyControl text={text} />}
          {canRetry && (
            <ActionRowButton
              aria-label={retryLabel}
              onClick={() => {
                detached(
                  onResend?.({ messageId: message.id }),
                  "chat-thread-messages.resend",
                );
              }}
            >
              <RotateCcwIcon />
              {retryLabel}
            </ActionRowButton>
          )}
          {!turnRunning && comments === 0 && (
            <MessageCommentButton messageId={message.id} />
          )}
          {text && !turnRunning && !unfinished && !stoppedByUser && (
            <TurnSkillActions />
          )}
          {canFork && <ChatMessageActionsButton />}
        </div>
      </div>
    </ActionRowGroup>
  );
};

// A new question can already be on screen before its answer arrives.
// Its predecessor still shows its controls, without enabling Retry.
const useAnswerTargets = (messages: readonly ChatUIMessage[]) =>
  useMemo(() => {
    const final = messages.at(-1);
    const retryableAssistantMessageId =
      final?.role === "assistant" ? final.id : null;
    const lastAnswerId =
      retryableAssistantMessageId ??
      messages.findLast(
        (item) => item.role === "assistant" && hasNonBlankTextPart(item),
      )?.id;
    return { lastAnswerId, retryableAssistantMessageId };
  }, [messages]);

type ChatThreadMessagesProps = {
  activeSkill?: { skillId?: string | undefined } | undefined;
  activitySession: ChatActivitySession;
  /**
   * The active file's display name, when one is open (the DOCX/PDF file
   * overlay). Threaded down to `ToolApprovalCard` so a `suggest_changes`
   * approval can show which document the edits target; surfaces with no
   * active file (main chat, Template Studio,
   * inspector) omit it and the card falls back to a generic summary.
   */
  activeFileName?: string | undefined;
  /** The active file's own id: which version of its document is open. */
  activeFileFieldId?: string | undefined;
  /** Compact prose is reserved for constrained overlays over a document. */
  textDensity?: "compact" | "default" | undefined;
  /**
   * What to ask next, drawn at the end of the answer it follows
   * (`followUps.messageId`), after that answer's actions. The one place
   * suggestions appear: never over the answer, never in the composer.
   */
  followUps?: SuggestedFollowupsProps | undefined;
  /**
   * The chat this transcript is, for branching from a selection: when
   * present, words selected in a message can be asked about in a new
   * inspector chat or quoted into this chat's composer. Surfaces with their
   * own composer flow (file-chat overlay, Template Studio) omit it.
   */
  branchSource?: ChatBranchSource | undefined;
  error?: Error | undefined;
  /** Whether an older page exists to load above the current top. */
  hasOlderMessages?: boolean | undefined;
  isGenerating?: boolean | undefined;
  /** True while an older page is being fetched + prepended. */
  isLoadingOlder?: boolean | undefined;
  /** True after an older-page fetch failed; pauses the auto-trigger so the
   *  sentinel cannot loop the request (the manual button still retries). */
  loadOlderError?: boolean | undefined;
  messages: ChatUIMessage[];
  onAnswerEdited?: ((messageId: string) => Promise<void>) | undefined;
  answerRewriteAvailability?:
    "available" | "anonymized" | "unknown" | undefined;
  /** Whether what the transcript shows may hold values withheld from a model
   *  (`useChatThreadAnonymization`), which hands every surface the thread a
   *  citation check names. */
  threadAnonymization: ChatThreadAnonymization;
  /** Explicit scroll container for surfaces that render outside a
   *  `Conversation`/StickToBottom provider (e.g. the file-chat overlay);
   *  falls back to the StickToBottom context when omitted. */
  scrollContainerRef?: RefObject<HTMLDivElement | null> | undefined;
  /** Fetch + prepend the page immediately older than the current top. */
  onLoadOlder?: (() => void | PromiseLike<void>) | undefined;
  onResend?:
    ((options?: ChatResendOptions) => void | PromiseLike<void>) | undefined;
  onSendWithoutAnonymization?: (() => void | PromiseLike<void>) | undefined;
  /**
   * Sends the message that continues a turn paused on its budget. Surfaces
   * that omit it show the pause without the Continue action.
   */
  onContinuePausedTurn?: (() => void | PromiseLike<void>) | undefined;
  /** Resolves with whether the answers went out; a surface that sends
   *  nothing anywhere returns nothing. */
  onAskUserSubmit: (
    toolCallId: string,
    output: AskUserOutput,
  ) => PromiseLike<ChatAnswerDelivery> | undefined;
  /**
   * Re-run callback for answered ask-user cards. When omitted,
   * the edit affordance stays hidden — useful for surfaces that
   * shouldn't allow branching the conversation (read-only views,
   * mid-stream, etc.).
   */
  onAskUserEditAndRerun?:
    | ((
        toolCallId: string,
        output: AskUserOutput,
      ) => PromiseLike<ChatAnswerDelivery> | undefined)
    | undefined;
  /** Mirrors an ask-user card's local edit-mode up to the page so it can
   *  keep treating a reopened answered card as a live clarification. */
  onAskUserEditingChange?:
    ((toolCallId: string, isEditing: boolean) => void) | undefined;
  onCreateDocumentResolve: (
    toolCallId: string,
    destination: CreateDocumentDestination,
    input: ChatUITools["create-document"]["input"],
  ) => Promise<void> | void;
  onOpenCreateDocumentDraft?: ((toolCallId: string) => void) | undefined;
  /** Opens the thread's playbook pane on the playbook a save wrote. */
  onOpenPlaybook?: ((playbookId: string) => void) | undefined;
  onOpenCreatedDocument: (
    output: Extract<
      ChatUITools["create-document"]["output"],
      { entityId: string }
    >,
  ) => Promise<void> | void;
  /** The turn runs on the member's computer and waits on it (to pick the
   *  run up, or to come back); the turn shows the wait in place of its live
   *  status. */
  computerWait?: ChatComputerWait | null | undefined;
  /** When this page sent the running turn's message (`performance.now()`);
   *  its live status counts from it. `null` for a turn the page joined. */
  turnSentAt?: number | null | undefined;
  showToolCallDetails?: boolean | undefined;
  showToolCalls?: boolean | undefined;
  /**
   * Opt-in Cursor-style transcript: each user message pins to the top of
   * the scroll container while its turn's answer scrolls beneath it, the
   * next turn's message pushing it away. Only the main chat surface enables
   * this; every other embedder keeps the flat, non-sticky list.
   */
  stickyUserMessages?: boolean | undefined;
  /**
   * The messages the member queued in this chat, which the server sends in
   * order once the turn has ended. Rendered as dimmed bubbles below the
   * transcript, with what holds them; omitted on surfaces with no queue.
   */
  queue?: ChatQueueView | undefined;
  streamdownComponents: {
    a: (props: ComponentProps<"a">) => React.ReactNode;
    "stll-anon"?: (
      props: ComponentProps<"button"> & { ph?: string },
    ) => React.ReactNode;
  };
  /** The thread being rendered. Enables the per-message export action; omitted
   *  on embedded surfaces that don't offer export. */
  threadRef?: ChatThreadRef | undefined;
  /**
   * The reader can only read this chat (it was shared with them): no card
   * waits on them, no answer offers restoring a revision, and a draft shows
   * without its filing choices. Continuing from an answer stays: it copies
   * the chat into one of the reader's own. The caller also leaves out
   * every callback that would change the thread (resend, edit, follow-ups,
   * queue, continue).
   */
  readOnly?: boolean | undefined;
  /**
   * Who wrote each loaded message, from the pages' reads: a member's message
   * names its sender and an answer whom it answered. A thread its owner
   * alone wrote names no one and renders as it always has.
   */
  authorship?: ChatThreadAuthorship | undefined;
  /**
   * Who looks at a chat others read or wrote in, for what is theirs in it:
   * the prompts of an answer they asked for, and the queued messages they may
   * change. Omitted where the chat is the member's alone.
   */
  viewer?: ChatThreadViewer | undefined;
  /** Editing the user's sent messages; omitted, no message offers it. */
  userMessageEdit?: UserMessageEditActions | undefined;
  workspaceId?: string | undefined;
};

type ChatResendOptions = {
  messageId?: string | undefined;
};

/**
 * The messages waiting in the chat's queue, below the live transcript as
 * dimmed bubbles, each with its actions (the same list on its "…" button and
 * on right-click), and the line that says what holds them.
 */
/**
 * The answer whose cards wait on the member, or null. A viewer answers
 * nothing, and in a shared chat an answer waits only on whoever asked for it.
 */
const useAwaitedAnswerId = (
  messages: Parameters<typeof getAwaitedAssistantMessageId>[0],
  readOnly: boolean,
  turnActionFor: TurnActionsFor,
): string | null => {
  const awaited = useMemo(
    () => (readOnly ? null : getAwaitedAssistantMessageId(messages)),
    [messages, readOnly],
  );
  // An answer's prompts are a per-turn action like any other.
  return awaited === null
    ? null
    : (turnActionFor({ id: awaited, role: "assistant" })(awaited) ?? null);
};

/** A turn's per-turn actions for the member, from any message of the turn. */
type TurnActionsFor = (message: {
  id: string;
  role: string;
}) => <T>(action: T) => T | undefined;

const turnActionsBy =
  ({
    authorOf,
    viewer,
  }: {
    authorOf: (message: {
      id: string;
      role: string;
    }) => ChatThreadPerson | null;
    viewer: ChatThreadViewer | undefined;
  }): TurnActionsFor =>
  (message) =>
    turnActionOf({ author: authorOf(message), viewer });

/**
 * A turn's per-turn actions (continue, an answer's edit and revision
 * restore, a prompt's edit and rerun) for the member looking at it: each
 * kept on a turn of their own, and left out on anyone else's. Rewriting a
 * message is any writer's (`rewriteActionOf`).
 */
const turnActionOf =
  ({
    author,
    viewer,
  }: {
    author: ChatThreadPerson | null;
    viewer: ChatThreadViewer | undefined;
  }) =>
  <T,>(action: T): T | undefined =>
    viewer === undefined ||
    viewerActsOnTurn({
      authorOf: author,
      viewerUserId: viewer.userId,
    })
      ? action
      : undefined;

/**
 * A rewrite action (editing or resending a message, answering it again) for
 * the member: in a shared chat any writer's, on anyone's message; never a
 * viewer's.
 */
const rewriteActionOf =
  (viewer: ChatThreadViewer | undefined) =>
  <T,>(action: T): T | undefined =>
    viewer === undefined || viewerRewritesMessages(viewer.seat)
      ? action
      : undefined;

/** Each message's author, the member's own unsaved messages naming them. */
const viewerMessageAuthors = (
  authorship: ChatThreadAuthorship,
  viewer: ChatThreadViewer | undefined,
) => messageAuthors(authorship, viewer === undefined ? null : viewer.self);

/**
 * A selection spans anyone's answers, so only a chat of the member's own
 * offers rewriting an answer from it.
 */
const ownChatOnly = <T,>(
  viewer: ChatThreadViewer | undefined,
  action: T,
): T | undefined => (viewer === undefined ? action : undefined);

/** The member looking at a shared chat, and how its queue names a sender. */
export type ChatThreadViewer = {
  userId: string;
  /** The member as a shared thread names them, for their own unsaved messages. */
  self: ChatThreadPerson;
  seat: ChatThreadSeat;
  senderOf: (userId: string) => ChatThreadPerson;
};

const QueuedUserMessages = ({
  queue,
  viewer,
}: {
  queue: ChatQueueView;
  viewer: ChatThreadViewer | undefined;
}) => {
  const t = useTranslations();
  const { actions, hold, items } = queue;
  // Send now over a turn that waits on the member ends what it waits on:
  // the member confirms it first.
  const [confirming, setConfirming] = useState<string | null>(null);
  const rightsOf = (senderUserId: string) =>
    viewer === undefined
      ? { sendNow: true, edit: true, move: true, remove: true }
      : queuedMessageRights({
          seat: viewer.seat,
          senderUserId,
          viewerUserId: viewer.userId,
        });
  const sendNow = (id: string) => {
    if (actions.sendNow(id) === "confirm") {
      setConfirming(id);
    }
  };
  return (
    <div className="flex flex-col gap-2">
      <AlertDialog
        onOpenChange={(open) => {
          if (!open) {
            setConfirming(null);
          }
        }}
        open={confirming !== null}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("chat.queue.replaceTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("chat.queue.replaceDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
                <Button
                  onClick={() => {
                    if (confirming !== null) {
                      actions.replaceWith(confirming);
                    }
                    setConfirming(null);
                  }}
                >
                  {t("chat.sendQueuedMessageNow")}
                </Button>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
      <div className="text-muted-foreground flex items-center gap-1 text-xs">
        <ClockIcon aria-hidden="true" className="size-3 shrink-0" />
        <p className="min-w-0 flex-1" role="status">
          {hold === null
            ? t("chat.queuedNotice")
            : t(
                chatQueueHoldNoticeKey({
                  hold,
                  items,
                  maySend: (senderUserId) => rightsOf(senderUserId).sendNow,
                }),
              )}
        </p>
        <Button
          className="shrink-0"
          onClick={hold === null ? actions.pause : actions.resume}
          size="xs"
          variant="ghost"
        >
          {hold === null ? t("chat.queue.pause") : t("chat.queue.resume")}
        </Button>
      </div>
      {items.map((queued) => {
        const text = queued.preview.trim()
          ? normalizeUserMessageTextForDisplay(queued.preview)
          : "";
        const up = queueMoveTarget({ direction: "up", id: queued.id, items });
        const down = queueMoveTarget({
          direction: "down",
          id: queued.id,
          items,
        });
        // In a shared chat each waiting message shows who queued it, and
        // only what the API lets this member do with it is offered.
        const rights = rightsOf(queued.senderUserId);
        const notice = queuedMessageNoticeKey({
          hold,
          item: queued,
          maySend: rights.sendNow,
        });
        const sender =
          viewer === undefined ? null : viewer.senderOf(queued.senderUserId);
        const itemActions: EntityAction[] = [
          ...(rights.sendNow
            ? [
                {
                  label: t("chat.sendQueuedMessageNow"),
                  onClick: () => {
                    sendNow(queued.id);
                  },
                },
              ]
            : []),
          ...(rights.edit
            ? [
                {
                  label: t("common.edit"),
                  onClick: () => {
                    actions.edit(queued.id);
                  },
                },
              ]
            : []),
          ...(!rights.move || up === undefined
            ? []
            : [
                {
                  label: t("common.moveUp"),
                  onClick: () => {
                    actions.move(queued.id, "up");
                  },
                },
              ]),
          ...(!rights.move || down === undefined
            ? []
            : [
                {
                  label: t("common.moveDown"),
                  onClick: () => {
                    actions.move(queued.id, "down");
                  },
                },
              ]),
          ...(rights.remove
            ? [
                {
                  label: t("chat.cancelQueuedMessage"),
                  onClick: () => {
                    actions.remove(queued.id);
                  },
                  separatorBefore: true,
                  variant: "destructive" as const,
                },
              ]
            : []),
        ];
        return (
          <EntityActions
            actions={itemActions}
            key={queued.id}
            label={t("chat.queue.actions")}
          >
            <Message from="user">
              <div className="flex w-full items-start gap-1">
                {sender === null ? null : <ChatMessageSender person={sender} />}
                <MessageContent className="min-w-0 flex-1 opacity-60">
                  {text.length > 0 && (
                    <UserMessageText
                      restorationPairs={EMPTY_RESTORATION_PAIRS}
                      text={text}
                    />
                  )}
                  {queued.attachmentCount > 0 && (
                    <span className="text-muted-foreground flex items-center gap-1 text-xs">
                      <PaperclipIcon aria-hidden="true" className="size-3" />
                      {t("chat.queuedAttachmentCount", {
                        count: queued.attachmentCount,
                      })}
                    </span>
                  )}
                  {notice !== null && (
                    <span className="text-destructive text-xs">
                      {t(notice)}
                    </span>
                  )}
                </MessageContent>
                {rights.sendNow ? (
                  <Button
                    aria-label={t("chat.sendQueuedMessageNow")}
                    className="mt-0.5 shrink-0"
                    onClick={() => {
                      sendNow(queued.id);
                    }}
                    size="icon-xs"
                    title={t("chat.sendQueuedMessageNow")}
                    variant="ghost"
                  >
                    <ArrowUpIcon className="size-3.5" />
                  </Button>
                ) : null}
                {itemActions.length > 0 ? <EntityActionsButton /> : null}
              </div>
            </Message>
          </EntityActions>
        );
      })}
    </div>
  );
};

type AssistantMessagePartsProps = Pick<
  ChatThreadMessagesProps,
  | "activeFileName"
  | "onAskUserEditAndRerun"
  | "onAskUserEditingChange"
  | "onAskUserSubmit"
  | "onCreateDocumentResolve"
  | "onOpenCreateDocumentDraft"
  | "onOpenCreatedDocument"
  | "onOpenPlaybook"
  | "streamdownComponents"
  | "threadRef"
  | "workspaceId"
> & {
  activeOrganizationId: string;
  turnConsult?: ChatActivityPartProps["part"] | undefined;
  /** See `ChatThreadMessagesProps.readOnly`. */
  readOnly: boolean;
  textDensity: "compact" | "default";
  /** Whether the conversation still waits on this message's cards; see
   *  `getAwaitedAssistantMessageId`. */
  isAwaitingUser: boolean;
  isGenerating: boolean;
  isLatestAssistantMessage: boolean;
  message: ChatUIMessage;
  shouldShowToolCalls: boolean;
  turnStatus: "running" | "finished";
};

type AssistantPartRenderEntry =
  | { type: "rich"; key: string; part: RichChatPart }
  | {
      type: "standard";
      part: Exclude<ChatUIPart, RichChatPart>;
    }
  /** A sub-agent run, with the call that started it when the message holds
   *  that call. */
  | {
      type: "subagent";
      call: Extract<ChatUIPart, { type: "tool-call" }> | null;
      part: SubagentChatPart;
    }
  /** The call that started a sub-agent run: its run shows it. */
  | {
      type: "subagent-call";
      part: Extract<ChatUIPart, { type: "tool-call" }>;
    };

type TextMessagePartsProps = {
  message: ChatUIMessage;
  restorationPairs: readonly ChatAnonRestoration[];
};

/**
 * A member's message: its sender above it in a shared thread (nothing in a
 * private one), then the message, editable where the page allows it.
 */
const UserMessageBody = ({
  actions,
  author,
  authorName,
  isGenerating,
  rewriteNote,
  threadRef,
  ...parts
}: TextMessagePartsProps & {
  actions: UserMessageEditActions | undefined;
  author: ChatThreadPerson | null;
  authorName: string | null | undefined;
  isGenerating: boolean;
  rewriteNote: ChatMessageRewriteMark | null;
  threadRef: ChatThreadRef | undefined;
}) => (
  <>
    <ChatMessageSender className="mb-1 self-end" person={author} />
    <TranscriptRewriteNote
      className="mb-1 self-end"
      messageId={parts.message.id}
      note={rewriteNote}
      threadRef={threadRef}
    />
    <EditableUserMessage
      actions={actions}
      authorName={authorName}
      isGenerating={isGenerating}
      message={parts.message}
    >
      <TextMessageParts {...parts} />
    </EditableUserMessage>
  </>
);

/**
 * A kept message as it stood before a rewrite, as the transcript draws it:
 * a member's with its attachments and pasted texts above its text (mentions
 * as chips), an answer as written with the files it carried.
 */
const keptMessageRenderer = (message: KeptMessage): ReactNode => {
  const texts = message.parts.flatMap((part) =>
    part.type === "text" &&
    !isChatPastedTextPart(part) &&
    part.content.trim() !== ""
      ? [part.content]
      : [],
  );
  const text = texts.join("\n\n");
  return message.role === "user" ? (
    <div className="flex flex-col gap-1.5">
      <MessageAttachments parts={userAttachmentParts(message.parts)} />
      {text !== "" && (
        <UserMessageText
          restorationPairs={[]}
          text={normalizeUserMessageTextForDisplay(text)}
        />
      )}
    </div>
  ) : (
    <div className="flex flex-col gap-1.5">
      {text !== "" && <p className="text-sm whitespace-pre-wrap">{text}</p>}
      <MessageAttachments parts={message.parts.filter(isChatAttachmentPart)} />
    </div>
  );
};

/**
 * Under an answer: its actions, how long it ran and on which model, whom it
 * answers, and its own edits and sources.
 */
const AnswerFooterMeta = ({
  latest,
  attribution,
  canFork,
  canRetry,
  disabled,
  message,
  onAnswerEdited,
  onResend,
  revisionThreadId,
  threadRef,
  turnRunning,
  workspaceId,
}: {
  latest: boolean;
  attribution: { person: ChatThreadPerson; ofEdit: boolean } | null;
  canFork: boolean;
  canRetry: boolean;
  disabled: boolean;
  message: ChatUIMessage;
  onAnswerEdited: ((messageId: string) => Promise<void>) | undefined;
  onResend: ComponentProps<typeof AssistantMessageActions>["onResend"];
  /** The thread whose revisions the answer's history reads, when offered. */
  revisionThreadId: string | undefined;
  threadRef: ChatThreadRef | undefined;
  turnRunning: boolean;
  workspaceId: string | undefined;
}) => (
  <>
    <AssistantMessageActions
      latest={latest}
      turnRunning={turnRunning}
      canFork={canFork}
      canRetry={canRetry}
      endedUnfinished={!turnRunning && endedAtFailedStep(message.parts)}
      message={message}
      onResend={onResend}
      threadRef={threadRef}
    />
    <ChatRanOnModel metadata={message.metadata} />
    <ChatAnswerAttribution attribution={attribution} />
    {!turnRunning && <ChatMemoryAttribution message={message} />}
    <AssistantAnswerMetadata
      message={message}
      workspaceId={workspaceId}
      threadId={revisionThreadId}
      disabled={disabled}
      onAnswerEdited={onAnswerEdited}
    />
  </>
);

/**
 * How the transcript shows and offers rewrites: each message's note of a
 * rewrite by someone other than its author, the rewrite actions any writer
 * may take, whom an answer answers, and whose message an edit changes.
 */
const transcriptRewrites = ({
  authorOf,
  authorship,
  messages,
  threadRef,
  viewer,
}: {
  authorOf: (message: { id: string; role: string }) => ChatThreadPerson | null;
  authorship: ChatThreadAuthorship;
  messages: readonly PersistedChatMessage[];
  threadRef: ChatThreadRef | undefined;
  viewer: ChatThreadViewer | undefined;
}) => {
  const rewriteOf = messageRewrites(authorship);
  const noteOf = (message: { id: string; role: string }) =>
    rewriteNoteOf({ author: authorOf(message), rewrite: rewriteOf(message) });
  return {
    action: rewriteActionOf(viewer),
    noteOf,
    threadRef,
    attributionOf: (author: ChatThreadPerson | null, index: number) =>
      answerAttributionOf({
        answerAuthor: author,
        questionNote: questionNoteOf(messages, index, noteOf),
      }),
    /**
     * The name of a message's author when they are not the member looking
     * at it, so an edit says whose message it changes; undefined for one's
     * own.
     */
    othersName: (author: ChatThreadPerson | null): string | null | undefined =>
      author === null || viewer === undefined || author.id === viewer.userId
        ? undefined
        : threadPersonName(author),
  };
};

/** A message's note of a rewrite by someone other than its author. */
const TranscriptRewriteNote = ({
  className,
  messageId,
  note,
  threadRef,
}: {
  className: string;
  messageId: string;
  note: ChatMessageRewriteMark | null;
  threadRef: ChatThreadRef | undefined;
}) =>
  note === null || threadRef === undefined ? null : (
    <MessageRewriteNote
      className={className}
      messageId={messageId}
      note={note}
      renderMessage={keptMessageRenderer}
      threadRef={threadRef}
    />
  );

/**
 * The rewrite note of the member's message an answer follows: the nearest
 * user message before it.
 */
const questionNoteOf = (
  messages: readonly PersistedChatMessage[],
  index: number,
  noteOf: (message: {
    id: string;
    role: string;
  }) => ChatMessageRewriteMark | null,
): ChatMessageRewriteMark | null => {
  for (let at = index - 1; at >= 0; at -= 1) {
    const message = messages.at(at);
    if (message?.role === "user") {
      return noteOf(message);
    }
  }
  return null;
};

const TextMessageParts = ({
  message,
  restorationPairs,
}: TextMessagePartsProps) => (
  <>
    <MessageAttachments parts={userAttachmentParts(message.parts)} />
    {message.parts.map((part, partIndex) =>
      part.type === "text" && !isChatPastedTextPart(part) ? (
        <UserMessageText
          // oxlint-disable-next-line react/no-array-index-key -- message.parts is append-only during streaming (never reordered/removed); index only disambiguates parts within this single message.
          key={`${message.id}-user-text-${partIndex}`}
          sent
          restorationPairs={restorationPairs}
          text={normalizeUserMessageTextForDisplay(part.content)}
        />
      ) : null,
    )}
  </>
);

const ChatActivitySessionContext = createContext<ChatActivitySession | null>(
  null,
);

const UnknownChatActivity = ({ activityType }: { activityType: string }) => {
  const analytics = useAnalytics();
  const activitySession =
    use(ChatActivitySessionContext) ??
    panic("Chat activities require a session owner");
  useExternalSyncEffect(() => {
    const reportedTypes = activitySession.reportedUnknownActivityTypes;
    if (reportedTypes.has(activityType)) {
      return;
    }
    reportedTypes.add(activityType);
    analytics.captureError(
      new ClientTelemetryError({
        area: "chat-unknown-activity",
        message: "A chat activity has no registered renderer",
      }),
      {
        fingerprintKey: "UnknownChatActivity:ClientTelemetryError",
        scope: {
          type: "handler",
          handlerId: "UnknownChatActivity:ClientTelemetryError",
        },
      },
    );
  }, [activitySession, activityType, analytics]);
  return null;
};

type ChatActivityPartProps = {
  part: Extract<ChatUIPart, { type: "activity" }>;
};

const ChatActivityPart = ({ part }: ChatActivityPartProps) => {
  const t = useTranslations();
  let labelKey: TranslationKey;
  switch (part.activityType) {
    case "progress":
      labelKey = "chat.thinking";
      break;
    case "review":
      labelKey = "chat.activity.review";
      break;
    case CHAT_CONSULT_ACTIVITY_TYPE: {
      const consult = parseChatConsultActivityContent(part.content);
      if (consult === null) {
        return (
          <UnknownChatActivity
            key={part.activityType}
            activityType={part.activityType}
          />
        );
      }
      return <ChatConsultCard consult={consult} />;
    }
    // A part a newer release stored: named, never read or rendered here.
    case UNSUPPORTED_CHAT_PART_ACTIVITY_TYPE:
      labelKey = "chat.activity.newerVersion";
      break;
    default:
      return (
        <UnknownChatActivity
          key={part.activityType}
          activityType={part.activityType}
        />
      );
  }

  return (
    <figure className="border-border bg-muted-subtle rounded-md border p-3">
      <figcaption className="text-muted-foreground text-sm">
        {t(labelKey)}
      </figcaption>
    </figure>
  );
};

const renderActivityMessage = (parts: readonly ChatUIPart[]) => {
  const part = parts.at(0);
  if (parts.length !== 1 || part?.type !== "activity") {
    return null;
  }
  return <ChatActivityPart part={part} />;
};

type RequestSecretToolCallPart = Extract<
  RegisteredChatUIToolCallPart,
  { name: "request_secret" }
>;

const isRequestSecretToolCallPart = (
  part: ChatPart,
): part is RequestSecretToolCallPart =>
  part.type === "tool-call" && part.name === "request_secret";

type ConnectConnectorToolCallPart = Extract<
  RegisteredChatUIToolCallPart,
  { name: "connect_connector" }
>;

const isConnectConnectorToolCallPart = (
  part: ChatPart,
): part is ConnectConnectorToolCallPart =>
  part.type === "tool-call" && part.name === "connect_connector";

const richPartRenderIdentity = (part: RichChatPart): string => {
  if (part.type === "ui-resource") {
    return `ui-resource:${part.toolCallId}`;
  }

  const { source } = part;
  const edgeChars = 32;
  return [
    part.type,
    source.type,
    source.mimeType ?? "",
    source.value.length,
    source.value.slice(0, edgeChars),
    source.value.slice(-edgeChars),
  ].join(":");
};

const toAssistantPartRenderEntries = (
  parts: readonly ChatUIPart[],
): AssistantPartRenderEntry[] => {
  const entries: AssistantPartRenderEntry[] = [];
  const richPartOccurrences = new Map<string, number>();
  const subagentRuns = pairSubagentRuns(parts);

  for (const part of parts) {
    if (part.type === "subagent") {
      entries.push({
        type: "subagent",
        call: subagentRuns.callFor(part),
        part,
      });
      continue;
    }
    if (
      part.type === "tool-call" &&
      subagentRuns.startingCallIds.has(part.id)
    ) {
      entries.push({ type: "subagent-call", part });
      continue;
    }
    if (!isRichChatPart(part)) {
      entries.push({ type: "standard", part });
      continue;
    }

    const identity = richPartRenderIdentity(part);
    const occurrence = (richPartOccurrences.get(identity) ?? 0) + 1;
    richPartOccurrences.set(identity, occurrence);
    entries.push({
      type: "rich",
      key: `${identity}:${occurrence}`,
      part,
    });
  }

  return entries;
};

type AnsweredLocalRunCalls = ReadonlyMap<
  string,
  readonly LocalRunAnsweredQuestion[]
>;

/**
 * What the member answered the questions a coding agent asked in `message`,
 * by the question's call. A subagent's question stays among its steps.
 */
const answeredLocalRunCallsOf = (
  message: ChatUIMessage,
): AnsweredLocalRunCalls => {
  const requests = chatLocalRunRequestsOf(message.metadata);
  return new Map(
    message.parts.flatMap((part) => {
      if (
        part.type !== "tool-call" ||
        !isLocalRunQuestionToolName(part.name) ||
        chatLocalRunParentCallId(
          "metadata" in part ? part.metadata : undefined,
        ) !== null
      ) {
        return [];
      }
      const answered = answeredLocalRunQuestions(requests, {
        result: part.output,
        toolCallId: part.id,
      });
      return answered === null ? [] : [[part.id, answered] as const];
    }),
  );
};

// A decision on an agent's own step belongs with that step. Questions
// and cards still waiting for a decision stay outside the disclosure.
const answeredAgentApproval = (part: ChatUIPart): boolean =>
  part.type === "tool-call" &&
  isChatLocalRunToolName(part.name) &&
  isApprovalPart(part) &&
  (part.state === "complete" ||
    part.state === "error" ||
    (part.state === "approval-responded" &&
      typeof part.approval.approved === "boolean"));

const needsOwnCard = (part: ChatUIPart) =>
  (isApprovalPart(part) && !answeredAgentApproval(part)) ||
  isPendingApprovalPart(part);

const runSummary = (
  parts: ChatUIPart[],
  stepCount: number,
): readonly ProcessSummaryPiece[] =>
  parts.some(answeredAgentApproval)
    ? [{ phrase: "steps", count: stepCount }]
    : summarizeProcessRun(parts, { stepCount });

const isProcessRenderEntry = (
  entry: AssistantPartRenderEntry,
  answeredCalls: AnsweredLocalRunCalls,
): boolean => {
  if (entry.type !== "standard") {
    return false;
  }
  const { part } = entry;
  return (
    isProcessPart(part) &&
    !(part.type === "tool-call" && answeredCalls.has(part.id)) &&
    !needsOwnCard(part)
  );
};

// Share visibility with the renderer so hidden skill misses and searches
// folded into the sources row cannot produce an empty process disclosure.
/**
 * Whether any part of an assistant message draws something: a step, card or
 * answer text, or a finished web search or fetch, which shows in the sources
 * tray instead of as a step.
 */
/** A message without metadata carries no notice of its own. */
const carriesAnswerNotice = (message: ChatUIMessage): boolean =>
  message.metadata?.contextNotice !== undefined ||
  (message.metadata?.skillLawNotices?.length ?? 0) > 0 ||
  message.metadata?.localRunFilesNotShared !== undefined ||
  // Only an earlier answer is asked, whose turn no longer runs.
  shownLocalRunNotices(message.metadata, false).length > 0;

const hasNonBlankTextPart = (message: ChatUIMessage): boolean =>
  message.parts.some(
    (part) => part.type === "text" && part.content.trim().length > 0,
  );

const visibleAssistantPartsCache = new WeakMap<
  readonly ChatUIPart[],
  boolean
>();

const hasVisibleAssistantParts = (parts: readonly ChatUIPart[]): boolean => {
  const cached = visibleAssistantPartsCache.get(parts);
  if (cached !== undefined) {
    return cached;
  }
  const visible = toAssistantPartRenderEntries(parts).some((entry) => {
    if (entry.type !== "standard") {
      return isVisibleProcessEntry(entry);
    }
    const { part } = entry;
    if (part.type === "text") {
      return part.content.trim().length > 0;
    }
    if (
      part.type === "tool-call" &&
      (part.name === "web_search" || part.name === "fetch_url")
    ) {
      return true;
    }
    return isVisibleProcessEntry(entry);
  });
  visibleAssistantPartsCache.set(parts, visible);
  return visible;
};

const isVisibleProcessEntry = (entry: AssistantPartRenderEntry): boolean => {
  switch (entry.type) {
    case "rich":
    case "subagent":
      return true;
    case "subagent-call":
      return false;
    case "standard":
      // Finished searches and fetches show in the sources tray instead.
      return isVisibleProcessStep(entry.part, { searchesShownApart: true });
    default:
      return panic("Unhandled assistant part render entry", {
        entry: entry satisfies never,
      });
  }
};

type ProcessStepTitle = ToolCallTitle | { type: "key"; key: "chat.reasoning" };

const REASONING_STEP_TITLE = {
  type: "key",
  key: "chat.reasoning",
} as const satisfies ProcessStepTitle;

const getProcessStepTitle = (
  entry: AssistantPartRenderEntry,
): ProcessStepTitle | null => {
  if (entry.type !== "standard") {
    return null;
  }
  const { part } = entry;
  if (part.type === "thinking") {
    return REASONING_STEP_TITLE;
  }
  if (part.type === "tool-call") {
    return getToolCallTitle({
      input: "input" in part ? part.input : undefined,
      name: part.name,
      output: part.output,
    });
  }
  return null;
};

type ToolCallRenderEntry = {
  entry: AssistantPartRenderEntry;
  index: number;
  part: Extract<ChatUIPart, { type: "tool-call" }>;
};

/** A turn's tool calls that show as steps or cards, with their place in it. */
const toToolCallRenderEntries = (
  entries: readonly AssistantPartRenderEntry[],
): ToolCallRenderEntry[] =>
  entries.flatMap((entry, index) =>
    entry.type === "standard" &&
    entry.part.type === "tool-call" &&
    isVisibleProcessEntry(entry)
      ? [{ entry, index, part: entry.part }]
      : [],
  );

/**
 * Which steps of a coding agent's turn show under a subagent's step. A call
 * with an approval card is a card of its own; every other one is a row.
 */
const toLocalRunSubagentGroups = (toolCalls: readonly ToolCallRenderEntry[]) =>
  localRunSubagentGroups(
    toolCalls.map(({ part }) => ({
      id: part.id,
      name: part.name,
      input: "input" in part ? part.input : undefined,
      parentCallId: chatLocalRunParentCallId(
        "metadata" in part ? part.metadata : undefined,
      ),
      shownAs: needsOwnCard(part) ? "card" : "row",
    })),
  );

/** Only fold a plain opening into its steps once there is answer text.
 * While the run is live it can name the single status line. Leave questions,
 * formatted text and restored names to the normal prose renderer. */
const drawnIntentIndex = (
  message: ChatUIMessage,
  entries: readonly AssistantPartRenderEntry[],
  answeredCalls: AnsweredLocalRunCalls,
  hasLiveLine: boolean,
): number | null => {
  const { parts } = message;
  const index = narratedIntentIndex(parts);
  if (index === null) {
    return null;
  }
  const plan = parts[index];
  if (
    plan?.type !== "text" ||
    /[?؟？*_~`<>[\]]/u.test(plan.content) ||
    collectAnonRestorations(message).some(({ placeholder }) =>
      plan.content.includes(placeholder),
    )
  ) {
    return null;
  }
  // Until an answer follows, the opening can leave the prose only for
  // a live line in this very run. A separate card ends the run.
  const later = entries.slice(index + 1);
  if (
    !later.some(
      (entry) =>
        entry.type === "standard" &&
        entry.part.type === "text" &&
        entry.part.content.trim().length > 0,
    ) &&
    (!hasLiveLine ||
      !later.every((entry) => isProcessRenderEntry(entry, answeredCalls)))
  ) {
    return null;
  }
  const next = later.find(
    (entry) =>
      entry.type !== "standard" ||
      (entry.part.type !== "thinking" &&
        entry.part.type !== "tool-result" &&
        !(entry.part.type === "text" && entry.part.content.trim() === "")),
  );
  return next !== undefined && isProcessRenderEntry(next, answeredCalls)
    ? index
    : null;
};

const toAssistantPartRenderGroups = (
  entries: readonly AssistantPartRenderEntry[],
  intentIndex: number | null,
  answeredCalls: AnsweredLocalRunCalls,
) => {
  const intent = intentIndex === null ? undefined : entries[intentIndex];
  return groupProcessParts(
    entries,
    (entry) => entry === intent || isProcessRenderEntry(entry, answeredCalls),
  );
};

/**
 * Renders the body of an assistant message. Splitting this out of
 * the parent `messages.map` lets React Compiler memoize the
 * `restorationPairs` snapshot per-message — without the split,
 * `collectAnonRestorations` re-runs on every render in the parent
 * and the resulting array identity churns, forcing Streamdown to
 * remount on every streaming text delta.
 */
type OpenPlaybookActionArgs = {
  part: Parameters<typeof savedPlaybookId>[0];
  onOpenPlaybook: ((playbookId: string) => void) | undefined;
  label: string;
};

/** The "Open playbook" action of a `save_playbook` card, when a pane can take it. */
const openPlaybookAction = ({
  part,
  onOpenPlaybook,
  label,
}: OpenPlaybookActionArgs) => {
  const playbookId = savedPlaybookId(part);
  if (playbookId === null || onOpenPlaybook === undefined) {
    return undefined;
  }
  return { label, onClick: () => onOpenPlaybook(playbookId) };
};

/** The ask-user card of a thread, whose composer keeps its unsent words. */
const ThreadAskUserCard = (
  props: Omit<ComponentProps<typeof AskUserCard>, "answer" | "onUnsentWords">,
) => {
  const { questionAnswers, threadRef, buildPicks } = useChatApproval();
  const { appendParagraphToThread } = useChatEditorManager();
  return (
    <AskUserCard
      {...props}
      initialDrafts={
        buildPicks?.toolCallId === props.part.id ? buildPicks.picks : undefined
      }
      answer={questionAnswers.get(props.part.id)}
      onUnsentWords={(words) => appendParagraphToThread(threadRef, words)}
    />
  );
};

const ThreadLocalRunQuestionCard = (
  props: Omit<ComponentProps<typeof LocalRunQuestionCard>, "answer">,
) => {
  const { questionAnswers } = useChatApproval();
  return (
    <LocalRunQuestionCard
      {...props}
      answer={questionAnswers.get(props.pause.interruptId)}
    />
  );
};

/**
 * The paused question shows in place of its call while the turn waits on it,
 * live and after a reload alike: both read the pause from the turn's pending
 * interrupts.
 */
const useLocalRunQuestionPause = (
  isAwaitingUser: boolean,
  message: ChatUIMessage,
) => {
  const localRunQuestion = use(ChatLocalRunQuestionContext);
  const localRunQuestionPause =
    isAwaitingUser && localRunQuestion !== null ? localRunQuestion.pause : null;
  const localRunQuestionCall =
    localRunQuestionPause === null
      ? null
      : localRunQuestionCallId(message.parts);
  return { localRunQuestion, localRunQuestionPause, localRunQuestionCall };
};

/**
 * A coding agent's own calls the member answers or wrote: its question while
 * the turn waits on it and once answered, and a message the member steered it
 * with. `null` for any other call.
 */
const renderLocalRunCall = (
  part: Extract<ChatPart, { type: "tool-call" }>,
  {
    localRunQuestion,
    localRunQuestionPause,
    localRunQuestionCall,
  }: ReturnType<typeof useLocalRunQuestionPause>,
  answeredCalls: AnsweredLocalRunCalls,
) => {
  if (
    part.id === localRunQuestionCall &&
    localRunQuestion !== null &&
    localRunQuestionPause !== null
  ) {
    return (
      <ThreadLocalRunQuestionCard
        threadRef={localRunQuestion.threadRef}
        key={localRunQuestionPause.interruptId}
        onAnswer={localRunQuestion.answer}
        pause={localRunQuestionPause}
      />
    );
  }
  const answered = answeredCalls.get(part.id);
  if (answered !== undefined) {
    return <LocalRunAnsweredQuestions answered={answered} key={part.id} />;
  }
  return isSteerToolName(part.name) ? (
    <ChatSteeredMessage arguments={part.arguments} key={part.id} />
  ) : null;
};

/**
 * What an opened step of `message` reads its finds against: what the
 * settled answer cites, so it can say which finds the answer used (a
 * streaming answer has not settled what it cites), and where the documents
 * and matters it found open, from the stored message's ref bindings.
 */
const stepFindsContext = ({
  isTurnActive,
  message,
}: {
  isTurnActive: boolean;
  message: AssistantMessagePartsProps["message"];
}) => ({
  answerCitations: isTurnActive
    ? undefined
    : collectSourceChipEntries({
        appOrigins: chatAppOrigins(),
        parts: message.parts,
      }).citations,
  stepRefTargets: readChatStepRefTargets(message.metadata?.refContext),
});

/**
 * A tool call's card. A step a run on the member's computer asked about
 * waits beside the running turn, so its card asks while the turn runs, and
 * says neutrally when the run went on without it (`localRunRequestOfCall`).
 */
const renderToolCallPart = (
  part: Extract<ChatUIPart, { type: "tool-call" }>,
  {
    action,
    activeFileName,
    activeOrganizationId,
    answerCitations,
    failureOutcome,
    isAwaitingUser,
    isGenerating,
    isTurnActive,
    message,
    readOnly,
    shouldShowToolCalls,
    stepRefTargets,
    streamdownComponents,
    threadRef,
    turnStatus,
  }: AssistantMessagePartsProps & {
    action: ReturnType<typeof openPlaybookAction>;
    answerCitations: ReturnType<typeof stepFindsContext>["answerCitations"];
    failureOutcome: "recovered" | "terminal";
    isTurnActive: boolean;
    stepRefTargets: ReturnType<typeof stepFindsContext>["stepRefTargets"];
  },
): ReactElement => {
  if (part.name === "spawn_subagents") {
    return (
      <SpawnSubagentsCard
        key={part.id}
        part={part}
        streamdownComponents={streamdownComponents}
        turnStatus={turnStatus}
      />
    );
  }
  // A reader of a shared chat answers no step a run on someone else's
  // computer asks about.
  const request = readOnly
    ? null
    : localRunRequestOfCall(message.metadata, part.id);
  const { part: askedPart, asked } = askedLocalRunCall(part, request);
  const approvalCard = (shown: ApprovalToolPart, awaiting: boolean) => (
    <ToolApprovalCard
      action={action}
      activeFileName={activeFileName}
      isAwaitingUser={awaiting}
      isTurnActive={isTurnActive}
      key={part.id}
      asked={asked}
      part={shown}
    />
  );
  const toolCallCard = (
    <ToolCallCard
      action={action}
      activeOrganizationId={activeOrganizationId}
      answerCitations={answerCitations}
      key={part.id}
      failureOutcome={failureOutcome}
      part={part}
      showDetails={shouldShowToolCalls}
      stepRefTargets={stepRefTargets}
      threadId={threadRef?.threadId}
    />
  );
  const awaited = awaitedLocalRunApproval(part, request, isGenerating);
  if (awaited !== null) {
    return approvalCard(awaited, true);
  }
  const unanswered = unansweredLocalRunRequest(request, isGenerating);
  if (unanswered !== null) {
    return (
      <LocalRunRequestNotice
        card={toolCallCard}
        key={part.id}
        reason={unanswered}
      />
    );
  }
  if (answeredAgentApproval(part)) {
    return toolCallCard;
  }
  if (isApprovalPart(askedPart)) {
    return approvalCard(askedPart, isAwaitingUser);
  }
  if (isPendingApprovalPart(part)) {
    return <PendingToolApprovalCard key={part.id} part={part} />;
  }
  return toolCallCard;
};

const AssistantMessageParts = (props: AssistantMessagePartsProps) => {
  const {
    threadRef,
    activeOrganizationId,
    textDensity,
    isAwaitingUser,
    isGenerating,
    isLatestAssistantMessage,
    message,
    onAskUserEditAndRerun,
    onAskUserEditingChange,
    onAskUserSubmit,
    onCreateDocumentResolve,
    onOpenCreateDocumentDraft,
    onOpenPlaybook,
    readOnly,
    shouldShowToolCalls,
    streamdownComponents,
    turnStatus,
    workspaceId,
  } = props;
  const label = useTranslations()("knowledge.playbooks.openInPane");
  const [runDisclosures, setRunDisclosures] = useState<RunDisclosures>(
    () => new Map(),
  );
  const questionPause = useLocalRunQuestionPause(isAwaitingUser, message);
  const restorationPairs = collectAnonRestorations(message);
  const firstThinkingPartIndex = getFirstThinkingPartIndex(message.parts);
  const reasoningTokenCount = getReasoningTokenCount(message);
  const hasAnswerContent = hasAssistantAnswerContent(message.parts);
  const renderEntries = toAssistantPartRenderEntries(message.parts);
  const isTurnActive = isGenerating && isLatestAssistantMessage;
  // A failed step the turn went on past is part of the work; only a turn
  // that settled without an answer makes the failure its result.
  const failureOutcome =
    isTurnActive || isAwaitingUser || hasAnswerContent
      ? "recovered"
      : "terminal";
  const answeredCalls = answeredLocalRunCallsOf(message);
  const liveLine = use(LiveTurnStatusContext);
  const intentIndex = drawnIntentIndex(
    message,
    renderEntries,
    answeredCalls,
    isTurnActive && liveLine !== null,
  );
  const intentEntry =
    intentIndex === null ? undefined : renderEntries[intentIndex];
  const renderGroups = toAssistantPartRenderGroups(
    renderEntries,
    intentIndex,
    answeredCalls,
  );
  // Start open while this message is actively streaming its reasoning (no
  // answer text yet), but always render the same disclosure so the user can
  // collapse it immediately. Once the stream settles it folds unless the user
  // already did so.
  const thinkingDisplayState =
    !hasAnswerContent && isTurnActive ? "expanded" : "folded";
  const streamingEntryIndex = isTurnActive ? renderEntries.length - 1 : -1;
  const { answerCitations, stepRefTargets } = stepFindsContext({
    isTurnActive,
    message,
  });
  // A coding agent's subagent shows as one group holding the steps it took.
  const toolCallEntries = toToolCallRenderEntries(renderEntries);
  const subagentGroups = toLocalRunSubagentGroups(toolCallEntries);
  const { toolCallByEntry, stepsByParentId } = indexSubagentToolCalls(
    toolCallEntries,
    subagentGroups,
  );
  const isShownInSubagent = (entry: AssistantPartRenderEntry) =>
    entry.type === "standard" &&
    entry.part.type === "tool-call" &&
    subagentGroups.rowIn.has(entry.part.id);
  const renderEntry = (entry: AssistantPartRenderEntry, index: number) => {
    if (isSubagentRenderEntry(entry)) {
      return renderSubagentEntry(entry, props);
    }
    if (entry.type === "rich") {
      return (
        <ChatRichMessagePart
          key={`${message.id}-${entry.key}`}
          part={entry.part}
          organizationId={activeOrganizationId}
          threadRef={threadRef}
        />
      );
    }

    const { part } = entry;
    if (part.type === "activity") {
      return part === props.turnConsult ? null : (
        <ChatActivityPart key={`${message.id}-activity-${index}`} part={part} />
      );
    }

    if (part.type === "thinking") {
      return (
        <AssistantThinkingPart
          components={streamdownComponents}
          displayState={thinkingDisplayState}
          isStreaming={index === streamingEntryIndex}
          key={`${message.id}-thinking-${index}`}
          reasoningTokenCount={
            index === firstThinkingPartIndex ? reasoningTokenCount : null
          }
          restorationPairs={restorationPairs}
          text={part.content}
        />
      );
    }

    if (part.type === "text") {
      if (!part.content.trim()) {
        return null;
      }
      return (
        <ChatProse key={`${message.id}-text-${index}`}>
          <AssistantTextPart
            blockMeasure="wide"
            className={cn(
              // An answer is read, not scanned: body text one step up from the
              // UI's, with the line height a paragraph of prose needs.
              textDensity === "default" && "text-base/6.5",
              textDensity === "compact" &&
                "text-desc [&_h4]:text-desc [&_h5]:text-desc [&_h6]:text-desc leading-5 [&_h1]:my-2 [&_h1]:text-base [&_h1]:leading-5 [&_h2]:my-2 [&_h2]:text-sm [&_h2]:leading-5 [&_h3]:my-1.5 [&_h3]:text-sm [&_h3]:leading-5 [&_h4]:my-1.5 [&_h4]:leading-5 [&_h5]:my-1.5 [&_h5]:leading-5 [&_h6]:my-1.5 [&_h6]:leading-5",
            )}
            components={streamdownComponents}
            isStreaming={index === streamingEntryIndex}
            restorationPairs={restorationPairs}
            partIndex={index}
            sourceOffsets={!isTurnActive}
            text={part.content}
          />
        </ChatProse>
      );
    }

    const localRunCall =
      part.type === "tool-call"
        ? renderLocalRunCall(part, questionPause, answeredCalls)
        : null;
    if (localRunCall !== null) {
      return localRunCall;
    }

    if (part.type === "tool-call" && isOpaquePersistedChatToolCallPart(part)) {
      return (
        <ToolCallCard
          activeOrganizationId={activeOrganizationId}
          answerCitations={answerCitations}
          key={part.id}
          failureOutcome={failureOutcome}
          part={part}
          showDetails={shouldShowToolCalls}
          stepRefTargets={stepRefTargets}
          threadId={threadRef?.threadId}
        />
      );
    }

    if (part.type === "tool-call" && part.name === "ask-user") {
      const submitAnswers: ComponentProps<
        typeof ThreadAskUserCard
      >["onSubmit"] = async (toolCallId, output) =>
        (await onAskUserSubmit(toolCallId, output)) ?? "sent";
      return (
        <ThreadAskUserCard
          discardsDownstream={!isLatestAssistantMessage}
          isAwaitingUser={isAwaitingUser}
          key={part.id}
          {...(onAskUserEditAndRerun && {
            onEditAndRerun: async (toolCallId, output) =>
              (await onAskUserEditAndRerun(toolCallId, output)) ?? "sent",
          })}
          onEditingChange={onAskUserEditingChange}
          onSubmit={submitAnswers}
          part={part}
          restorationPairs={restorationPairs}
          workspaceId={workspaceId}
        />
      );
    }

    if (isRequestSecretToolCallPart(part)) {
      return (
        <RequestSecretCard
          isAwaitingUser={isAwaitingUser}
          key={part.id}
          part={part}
        />
      );
    }

    if (isConnectConnectorToolCallPart(part)) {
      return (
        <ConnectConnectorCard
          isAwaitingUser={isAwaitingUser}
          key={part.id}
          part={part}
        />
      );
    }

    if (part.type === "tool-call" && part.name === "create-document") {
      return (
        <NeedsMatterCard
          key={part.id}
          onOpenCreated={props.onOpenCreatedDocument}
          onOpenDraft={readOnly ? undefined : onOpenCreateDocumentDraft}
          onResolve={readOnly ? undefined : onCreateDocumentResolve}
          part={part}
        />
      );
    }

    if (part.type === "tool-call" && !isVisibleProcessEntry(entry)) {
      return null;
    }

    if (part.type === "tool-call") {
      return renderToolCallPart(part, {
        ...props,
        action: openPlaybookAction({ part, onOpenPlaybook, label }),
        answerCitations,
        failureOutcome,
        isTurnActive,
        stepRefTargets,
      });
    }

    return null;
  };
  return (
    <StepDisclosures runs={runDisclosures}>
      <ContextNotice metadata={message.metadata} />
      <SkillLawNotices notices={message.metadata?.skillLawNotices} />
      {renderGroups.map((group) => {
        if (group.kind === "standard") {
          return renderEntry(group.item, group.index);
        }
        // The opening sentence does not count as a step.
        const stepEntries = group.items.filter((item) => item !== intentEntry);
        const visibleEntries = stepEntries.filter(
          (entry) => isVisibleProcessEntry(entry) && !isShownInSubagent(entry),
        );
        // A run whose steps all show inside a subagent's group draws nothing
        // of its own.
        if (visibleEntries.length === 0) {
          return null;
        }
        const renderStep = (entry: AssistantPartRenderEntry, index: number) =>
          isShownInSubagent(entry) || entry === intentEntry
            ? null
            : renderRunStep({
                activeOrganizationId,
                entry,
                index,
                renderEntry,
                stepsByParentId,
                subagentGroups,
                threadId: threadRef?.threadId,
                toolCallByEntry,
                turnStatus,
              });
        // A run that is still receiving parts at the end of a streaming
        // message relays its current step in the collapsed summary.
        const isLiveGroup =
          isGenerating &&
          isLatestAssistantMessage &&
          group.startIndex + group.items.length === renderEntries.length;
        const lastVisibleEntry = visibleEntries.at(-1);
        const disclosureIds = runDisclosureIds(group, intentEntry);
        const isOpen = runIsOpen({
          visibleEntries,
          toolCallByEntry,
          stepsByParentId,
          runDisclosures,
          disclosureIds,
          shouldShowToolCalls,
        });
        return (
          <AssistantProcessGroup
            intent={
              intentEntry?.type === "standard" &&
              intentEntry.part.type === "text" &&
              group.items.includes(intentEntry)
                ? intentEntry.part.content
                : null
            }
            isLive={isLiveGroup}
            isOpen={isOpen}
            onOpenChange={(open) => {
              setRunDisclosures((chosen) =>
                withRunDisclosure(chosen, disclosureIds, open),
              );
            }}
            // Keyed by its place (`runDisclosureIds`), so a run its intent
            // joins keeps its state.
            key={`process-${String(
              disclosureIds.find((id) => id.startsWith("at:")),
            )}`}
            liveStep={
              isLiveGroup && lastVisibleEntry
                ? getProcessStepTitle(lastVisibleEntry)
                : null
            }
            // Read over every entry: completed web searches and fetches
            // render in the sources tray, not as steps, but are still work.
            summary={runSummary(
              stepEntries.map((entry) => entry.part),
              visibleEntries.length,
            )}
          >
            {group.items.map((entry, offset) =>
              renderStep(entry, group.startIndex + offset),
            )}
          </AssistantProcessGroup>
        );
      })}
      <AssistantMessageTrailingParts
        activeOrganizationId={activeOrganizationId}
        isTurnActive={isTurnActive}
        message={message}
        threadRef={threadRef}
      />
    </StepDisclosures>
  );
};

const AssistantMessageTrailingParts = ({
  activeOrganizationId,
  isTurnActive,
  message,
  threadRef,
}: {
  activeOrganizationId: string;
  isTurnActive: boolean;
  message: ChatUIMessage;
  threadRef: ChatThreadRef | undefined;
}) => (
  <>
    <AnsweredFromVersionNotice metadata={message.metadata} />
    <LocalRunNotices isTurnActive={isTurnActive} metadata={message.metadata} />
    <GeneratedFilesCard
      chat={
        threadRef === undefined
          ? undefined
          : { activeOrganizationId, threadRef }
      }
      messageId={message.id}
      parts={message.parts.filter(isChatAttachmentPart)}
    />
    <LocalRunFilesNotSharedNotice metadata={message.metadata} />
    <WebSearchSources parts={message.parts} />
  </>
);

/**
 * A step of a run, or a coding agent's subagent with the steps it took. A
 * step renders synchronously: `Awaited` keeps React 19's promise member out
 * of the type, so the functions that render steps stay plain ones.
 */
const indexSubagentToolCalls = (
  toolCallEntries: readonly ToolCallRenderEntry[],
  subagentGroups: ReturnType<typeof toLocalRunSubagentGroups>,
) => {
  const toolCallByEntry = new Map<
    AssistantPartRenderEntry,
    ToolCallRenderEntry
  >();
  for (const call of toolCallEntries) {
    if (!toolCallByEntry.has(call.entry)) {
      toolCallByEntry.set(call.entry, call);
    }
  }
  const stepsByParentId = new Map<string, ToolCallRenderEntry[]>();
  if (subagentGroups.stepsOf.size > 0) {
    const parentIdsByStepId = new Map<string, string[]>();
    for (const [parentId, stepIds] of subagentGroups.stepsOf) {
      stepsByParentId.set(parentId, []);
      for (const stepId of stepIds) {
        const parents = parentIdsByStepId.get(stepId);
        if (parents === undefined) {
          parentIdsByStepId.set(stepId, [parentId]);
        } else {
          parents.push(parentId);
        }
      }
    }
    for (const call of toolCallEntries) {
      const parents = parentIdsByStepId.get(call.part.id);
      if (parents === undefined) {
        continue;
      }
      for (const parentId of parents) {
        stepsByParentId.get(parentId)?.push(call);
      }
    }
  }
  return { toolCallByEntry, stepsByParentId };
};

const renderRunStep = ({
  activeOrganizationId,
  entry,
  index,
  renderEntry,
  stepsByParentId,
  subagentGroups,
  threadId,
  toolCallByEntry,
  turnStatus,
}: {
  activeOrganizationId: string;
  entry: AssistantPartRenderEntry;
  index: number;
  renderEntry: (
    entry: AssistantPartRenderEntry,
    index: number,
  ) => Awaited<ReactNode>;
  stepsByParentId: ReadonlyMap<string, readonly ToolCallRenderEntry[]>;
  subagentGroups: ReturnType<typeof toLocalRunSubagentGroups>;
  threadId: string | undefined;
  toolCallByEntry: ReadonlyMap<AssistantPartRenderEntry, ToolCallRenderEntry>;
  turnStatus: AssistantMessagePartsProps["turnStatus"];
}): Awaited<ReactNode> => {
  const subagent = toolCallByEntry.get(entry);
  const steps =
    subagent === undefined ? undefined : stepsByParentId.get(subagent.part.id);
  if (subagent === undefined || steps === undefined) {
    return renderEntry(entry, index);
  }
  return (
    <LocalRunSubagentGroup
      conversation={localRunSubagentConversation({
        activeOrganizationId,
        part: subagent.part,
        threadId,
      })}
      key={subagent.part.id}
      part={subagent.part}
      rows={steps
        .filter((step) => subagentGroups.rowIn.has(step.part.id))
        .map((step) => renderEntry(step.entry, step.index))}
      steps={steps.map(({ part }) => part)}
      turnStatus={turnStatus}
    />
  );
};

/**
 * The member's open or closed choice for runs of steps, by the ids of the
 * calls each run held when they chose, and by the run's place. A run's place
 * moves when the parts around it change (a stored answer replacing the
 * streamed one draws a step as a card of its own); its calls stay, so they
 * decide first. The place decides for a run with no call its choice was kept
 * under: one that was reasoning alone when the member chose, until its first
 * call streams in.
 */
type RunDisclosures = ReadonlyMap<string, boolean>;

/** The ids a run's disclosure is read and kept under, its calls first. A
 *  run holds plain parts only (`isProcessRenderEntry`). A tool result is not
 *  one: it can sit in another run than its call. The places are where the
 *  runs it is made of began, the first one first: a text becomes the
 *  narrated intent only once a call follows it, and then joins the run
 *  before it and the run after it, each keeping the place it had. */
const runDisclosureIds = (
  group: Extract<
    ReturnType<typeof toAssistantPartRenderGroups>[number],
    { kind: "process" }
  >,
  intent: AssistantPartRenderEntry | undefined,
): readonly string[] => {
  const places = group.items.flatMap((entry, index) =>
    entry !== intent && (index === 0 || group.items[index - 1] === intent)
      ? [`at:${String(group.startIndex + index)}`]
      : [],
  );
  return [
    ...group.items.flatMap((entry) =>
      entry.type === "standard" && entry.part.type === "tool-call"
        ? [`call:${entry.part.id}`]
        : [],
    ),
    ...(places.length > 0 ? places : [`at:${String(group.startIndex)}`]),
  ];
};

// When a pending card joins two runs, the reader's choice for a warning
// belongs to its own call. A choice for the other run cannot override it.
const runIsOpen = ({
  visibleEntries: entries,
  toolCallByEntry: calls,
  stepsByParentId: children,
  runDisclosures: choices,
  disclosureIds: ids,
  shouldShowToolCalls: showTools,
}: {
  visibleEntries: readonly AssistantPartRenderEntry[];
  toolCallByEntry: ReadonlyMap<AssistantPartRenderEntry, ToolCallRenderEntry>;
  stepsByParentId: ReadonlyMap<string, readonly ToolCallRenderEntry[]>;
  runDisclosures: RunDisclosures;
  disclosureIds: readonly string[];
  shouldShowToolCalls: boolean;
}) => {
  let hasWarning = false;
  for (const entry of entries) {
    const part = calls.get(entry)?.part;
    if (
      part &&
      (mayHaveChangedSomething(part) ||
        children
          .get(part.id)
          ?.some((child) => mayHaveChangedSomething(child.part)))
    ) {
      hasWarning = true;
      if (choices.get(`call:${part.id}`) !== false) {
        return true;
      }
    }
  }
  if (hasWarning) {
    return false;
  }
  return chosenRunDisclosure(choices, ids) ?? showTools;
};

const chosenRunDisclosure = (
  chosen: RunDisclosures,
  ids: readonly string[],
): boolean | undefined =>
  ids.map((id) => chosen.get(id)).find((open) => open !== undefined);

const withRunDisclosure = (
  chosen: RunDisclosures,
  ids: readonly string[],
  open: boolean,
): RunDisclosures =>
  new Map([...chosen, ...ids.map((id) => [id, open] as const)]);

type AssistantProcessGroupProps = {
  children: ReactNode;
  /** The opening sentence, read once in the live line or inside the finished run. */
  intent: string | null;
  /** The run is still receiving parts at the end of a streaming message. */
  isLive: boolean;
  /** The member's choice for the run's steps (`RunDisclosures`), else open
   *  on development surfaces. */
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /** Title of the run's current step while it is still streaming. */
  liveStep: ProcessStepTitle | null;
  /** What the run accomplished, in its settled summary's phrases. */
  summary: readonly ProcessSummaryPiece[];
};

const LIVE_STEP_MIN_DWELL_MS = 1500;

const AssistantProcessGroup = ({
  children,
  intent,
  isLive,
  isOpen,
  liveStep,
  onOpenChange,
  summary,
}: AssistantProcessGroupProps) => {
  const t = useTranslations();
  const turnLiveStatus = use(LiveTurnStatusContext);
  // A run that appears mid-stream fades in where the thinking indicator was;
  // one that renders settled (a reload) simply is there.
  const [appearedLive] = useState(isLive);
  // Translated first: the steady value compares labels, not title objects.
  const liveStepLabel =
    liveStep === null ? null : toolCallTitleText(liveStep, (key) => t(key));
  // Quick steps would otherwise swap the label several times a second.
  const steadyLabel = useSteadyValue(liveStepLabel, LIVE_STEP_MIN_DWELL_MS);
  const shownStepLabel = isLive ? steadyLabel : null;
  // Live, the run's line is the turn's status line: the current step and
  // the clock, once. Settled, it says what the run did, in plain words
  // ("Searched legislation and case law · 5 lookups").
  const liveLine = isLive ? turnLiveStatus?.(intent) : null;
  const label = shownStepLabel ?? processSummaryText(summary, t);
  return (
    <div
      data-slot="chat-step-list"
      className={cn(
        "mb-2 last:mb-0",
        appearedLive && "motion-safe:animate-text-fade",
      )}
    >
      <Collapsible
        className="flex flex-col"
        onOpenChange={onOpenChange}
        open={isOpen}
      >
        <CollapsibleTrigger
          render={<Button className="max-w-full self-start" variant="plain" />}
        >
          <span
            className={cn(
              "flex min-h-6 max-w-full min-w-0 items-center gap-1 text-sm",
              "text-muted-foreground hover:text-foreground",
            )}
          >
            {liveLine ?? (
              <ProcessSummaryLabel
                label={label}
                pending={shownStepLabel !== null}
              />
            )}
            <DirectionalIcon
              className={cn(
                "size-3.5 shrink-0 transition-transform duration-150",
                isOpen && "rotate-90",
              )}
              flip={!isOpen}
              icon={ChevronRightIcon}
            />
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="flex flex-col gap-1 pt-1 pb-1">
            {intent && !isLive && (
              <p
                data-chat-narrated-intent
                dir="auto"
                className="px-3 text-sm wrap-anywhere"
              >
                {intent}
              </p>
            )}
            {children}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};

const ProcessSummaryLabel = ({
  label,
  pending,
}: {
  label: string;
  pending: boolean;
}) => (
  <span className="flex min-w-0 items-center gap-1 tabular-nums">
    <TruncatedText hint={false} render={<span />}>
      <SwapText
        className={cn(pending && CHAT_PENDING_TEXT_CLASS)}
        text={label}
      />
    </TruncatedText>
  </span>
);

type SubagentRenderEntry = Extract<
  AssistantPartRenderEntry,
  { type: "subagent" | "subagent-call" }
>;

const isSubagentRenderEntry = (
  entry: AssistantPartRenderEntry,
): entry is SubagentRenderEntry =>
  entry.type === "subagent" || entry.type === "subagent-call";

/** A sub-agent run as its parent message draws it. The call that started it
 *  draws nothing: its run shows it. */
const renderSubagentEntry = (
  entry: SubagentRenderEntry,
  { message, ...partsProps }: AssistantMessagePartsProps,
) =>
  entry.type === "subagent-call" ? null : (
    <SubagentRunCard
      key={`${message.id}-subagent-${entry.part.subagent.id}`}
      {...partsProps}
      call={entry.call}
      part={entry.part}
    />
  );

type SubagentRunCardProps = Omit<AssistantMessagePartsProps, "message"> & {
  call: Extract<ChatUIPart, { type: "tool-call" }> | null;
  part: SubagentChatPart;
};

/**
 * A sub-agent run inside its parent's answer: its title, the task its call
 * gave it, and its own messages drawn by the same parts renderer as a
 * top-level message, so its approval cards, client calls and nested runs
 * behave exactly as top-level ones. A finished run's last text is what it
 * found. Folded when it renders settled; a card the user must answer keeps it
 * open.
 */
const SubagentRunCard = ({
  call,
  part,
  ...partsProps
}: SubagentRunCardProps) => {
  const t = useTranslations();
  const { name, status } = part.subagent;
  const isRunActive = status === "running" || status === "suspended";
  const [isOpen, setIsOpen] = useState(isRunActive);
  const awaitsUser = partsProps.isAwaitingUser && hasUserAnswerablePart([part]);
  const open = isOpen || awaitsUser;
  const task = subagentRunTask(call);
  const messages = subagentRunMessages(part);
  return (
    <div
      data-slot="chat-subagent-run"
      className="border-border bg-muted-subtle my-1 max-w-[min(44rem,100%)] rounded-lg border text-sm"
    >
      <Collapsible onOpenChange={setIsOpen} open={open}>
        <CollapsibleTrigger
          render={
            <Button
              className="w-full justify-start"
              size="sm"
              variant="muted"
            />
          }
        >
          <span className="inline-flex items-center gap-1.5">
            <DirectionalIcon
              className={cn(
                "text-muted-foreground size-3.5 shrink-0 transition-transform",
                open && "rotate-90",
              )}
              flip={!open}
              icon={ChevronRightIcon}
            />
            <span className="font-medium">{t(subagentRunTitleKey(name))}</span>
            <SubagentRunStatus status={status} />
          </span>
        </CollapsibleTrigger>
        {task !== null && (
          <TruncatedText
            className="text-muted-foreground px-3 pb-2 text-xs"
            dir="auto"
            lines={2}
            render={<p />}
          >
            {task}
          </TruncatedText>
        )}
        <CollapsiblePanel>
          <div className="border-border-subtle flex flex-col gap-2 border-t px-3 py-2">
            {messages.map((entry, index) => {
              if (entry.type === "unavailable") {
                return (
                  <p className="text-muted-foreground text-sm" key={entry.id}>
                    {t("chat.messageUnavailable")}
                  </p>
                );
              }
              return (
                <AssistantMessageParts
                  key={entry.message.id}
                  {...partsProps}
                  isLatestAssistantMessage={
                    partsProps.isLatestAssistantMessage &&
                    isRunActive &&
                    index === messages.length - 1
                  }
                  message={entry.message}
                />
              );
            })}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};

const SubagentRunStatus = ({
  status,
}: {
  status: SubagentChatPart["subagent"]["status"];
}) => {
  const t = useTranslations();
  switch (status) {
    // The turn's own live line says the run is working
    // (`chat-turn-status.tsx` owns every live indicator).
    case "running":
      return null;
    // Paused on a card the user answers; the card itself says what it needs.
    case "suspended":
      return (
        <CircleDashedIcon
          aria-hidden="true"
          className="text-muted-foreground size-3.5 shrink-0"
        />
      );
    case "error":
      return (
        <span className="text-destructive text-xs">{t("common.failed")}</span>
      );
    case "finished":
      return null;
    default:
      return panic("Unhandled sub-agent run status", {
        status: status satisfies never,
      });
  }
};

const getFirstThinkingPartIndex = (parts: readonly ChatPart[]): number =>
  parts.findIndex(
    (part) => part.type === "thinking" && part.content.trim().length > 0,
  );

const getReasoningTokenCount = (
  message: PersistedChatMessage,
): number | null => {
  const count =
    message.metadata?.usage?.completionTokensDetails?.reasoningTokens;
  return count !== undefined && count > 0 ? count : null;
};

/**
 * Whether a settled turn ended at a failed step: it holds a step that failed
 * and no answer. The steps stay calm; the answer's footer says it once.
 */
const endedAtFailedStep = (parts: readonly ChatPart[]): boolean =>
  !hasAssistantAnswerContent(parts) &&
  parts.some((part) => {
    if (part.type !== "tool-call") {
      return false;
    }
    const failure = toolFailureLabelKey({
      name: part.name,
      output: part.output,
      state: part.state,
    });
    return (
      failure !== undefined && TOOL_FAILURE_TREATMENT[failure] === "failed"
    );
  });

const hasAssistantAnswerContent = (parts: readonly ChatPart[]): boolean => {
  // The plan written before the steps is not the answer.
  const intentIndex = narratedIntentIndex(parts);
  for (const [index, part] of parts.entries()) {
    if (part.type === "text" && part.content.trim() && index !== intentIndex) {
      return true;
    }
    if (isRichChatPart(part) || isChatAttachmentPart(part)) {
      return true;
    }
  }
  return false;
};

const ReasoningTokenCount = ({ count }: { count: number }) => {
  const t = useTranslations();
  return (
    <span className="text-foreground-ghost shrink-0 text-xs font-normal tabular-nums">
      {t("chat.reasoningTokens", { count })}
    </span>
  );
};

type AssistantThinkingDisplayState = "expanded" | "folded";

const AssistantThinkingPart = ({
  components,
  displayState,
  isStreaming,
  reasoningTokenCount,
  restorationPairs,
  text,
}: {
  components: ChatThreadMessagesProps["streamdownComponents"];
  displayState: AssistantThinkingDisplayState;
  /** This trace is the part the model is writing right now. */
  isStreaming: boolean;
  reasoningTokenCount: number | null;
  restorationPairs: readonly ChatAnonRestoration[];
  text: string;
}) => {
  // The reader's toggle holds until the trace's display state changes.
  const [isOpen, setIsOpen] = useKeyedState(
    displayState,
    () => displayState === "expanded",
  );

  if (!text.trim()) {
    return null;
  }

  // The same row anatomy as `ToolCallCard`: a rail segment, label,
  // and a trailing chevron that shows on hover, so every step in a
  // run lines up and reads at one size.
  return (
    <div className="group/reasoning border-border-subtle border-s text-sm leading-5">
      <Collapsible onOpenChange={setIsOpen} open={isOpen}>
        <CollapsibleTrigger
          render={<Button className="flex w-full" variant="plain" />}
        >
          <span className="text-foreground-label hover:bg-muted-subtle hover:text-foreground flex min-h-8 w-full items-center gap-2 rounded-md ps-3 font-normal pointer-coarse:min-h-11">
            <AssistantThinkingHeader
              isExpanded={isOpen}
              isStreaming={isStreaming}
              reasoningTokenCount={reasoningTokenCount}
            />
          </span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <AssistantThinkingBody
            components={components}
            isStreaming={isStreaming}
            restorationPairs={restorationPairs}
            text={text}
          />
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
};

const AssistantThinkingHeader = ({
  isExpanded,
  isStreaming,
  reasoningTokenCount,
}: {
  isExpanded: boolean;
  isStreaming: boolean;
  reasoningTokenCount: number | null;
}) => {
  const t = useTranslations();
  return (
    <>
      <TruncatedText
        render={<span className={cn(isStreaming && CHAT_PENDING_TEXT_CLASS)} />}
      >
        {t("chat.reasoning")}
      </TruncatedText>
      {reasoningTokenCount !== null && (
        <ReasoningTokenCount count={reasoningTokenCount} />
      )}
      <span
        aria-hidden="true"
        className={cn(
          "ms-auto flex size-8 shrink-0 items-center justify-center opacity-0 transition-opacity duration-150 group-hover/reasoning:opacity-100",
          isExpanded && "opacity-100",
        )}
      >
        <DirectionalIcon
          className={cn(
            "size-3.5 transition-transform duration-150",
            isExpanded && "rotate-90",
          )}
          flip={!isExpanded}
          icon={ChevronRightIcon}
        />
      </span>
    </>
  );
};

const AssistantThinkingBody = ({
  components,
  isStreaming,
  restorationPairs,
  text,
}: {
  components: ChatThreadMessagesProps["streamdownComponents"];
  isStreaming: boolean;
  restorationPairs: readonly ChatAnonRestoration[];
  text: string;
}) => (
  // Indented to the label's edge, so the trace hangs off the step's rail
  // under the step it belongs to.
  <div className="ps-3 pe-2 pb-2">
    <AssistantTextPart
      blockMeasure="column"
      className={cn(
        "text-muted-foreground text-xs leading-relaxed",
        "[&_h1]:my-1 [&_h1]:text-xs [&_h2]:my-1 [&_h2]:text-xs",
        "[&_h3]:my-1 [&_h3]:text-xs [&_h4]:my-1 [&_h4]:text-xs",
        "[&_h5]:my-1 [&_h5]:text-xs [&_h6]:my-1 [&_h6]:text-xs",
        "[&_code]:text-2xs",
      )}
      components={components}
      isStreaming={isStreaming}
      restorationPairs={restorationPairs}
      text={text}
    />
  </div>
);

const AssistantTextPart = ({
  blockMeasure,
  className,
  components,
  isStreaming,
  restorationPairs,
  partIndex,
  sourceOffsets = false,
  text,
}: {
  /** Whether the text's tables, diagrams and code may outgrow its column. */
  blockMeasure: AnswerBlockMeasure;
  className?: string | undefined;
  components: ChatThreadMessagesProps["streamdownComponents"];
  /** The model is still writing this turn: the last block may be incomplete. */
  isStreaming: boolean;
  restorationPairs: readonly ChatAnonRestoration[];
  partIndex?: number;
  sourceOffsets?: boolean;
  text: string;
}) => {
  // Stable identity so MessageResponse memo can short-circuit when
  // nothing actually changed; recomputes only when the pairs array
  // identity changes (i.e. a fresh stream emitted new restorations).
  const rehypePlugins = useMemo(() => {
    const plugins: PluggableList = [];
    if (restorationPairs.length > 0) {
      plugins.push([rehypeAnonSpans, restorationPairs]);
    }
    if (blockMeasure === "wide") {
      plugins.push(rehypeWideAnswerBlocks);
    }
    return plugins.length > 0 ? plugins : undefined;
  }, [blockMeasure, restorationPairs]);
  const blocksClassName =
    blockMeasure === "wide" ? WIDE_ANSWER_BLOCKS_CLASS_NAME : undefined;
  const classNamePatch =
    className === undefined && blocksClassName === undefined
      ? {}
      : { className: cn(blocksClassName, className) };
  if (rehypePlugins === undefined) {
    return (
      <MessageResponse
        components={components}
        data-text-part-index={partIndex}
        isAnimating={isStreaming}
        sourceOffsets={sourceOffsets}
        {...classNamePatch}
      >
        {text}
      </MessageResponse>
    );
  }
  return (
    <MessageResponse
      components={components}
      data-text-part-index={partIndex}
      isAnimating={isStreaming}
      sourceOffsets={sourceOffsets}
      rehypePlugins={rehypePlugins}
      {...classNamePatch}
    >
      {text}
    </MessageResponse>
  );
};

const userTextComponents = (interactive: boolean) => {
  const UserMessageLink = (props: ComponentProps<"a">) => (
    <StreamdownMentionLink
      workspaceId={useReferenceRenderWorkspaceId()}
      externalLinks="written"
      interactive={interactive}
      {...props}
    />
  );
  return {
    a: UserMessageLink,
    "stll-anon": (props: ComponentProps<"button"> & { ph?: string }) => (
      <AnonymizedSpan {...props} />
    ),
  };
};

const sentTextComponents = userTextComponents(true);
const previewTextComponents = userTextComponents(false);

const UserMessageText = ({
  sent = false,
  text,
  restorationPairs,
}: {
  sent?: boolean;
  text: string;
  /**
   * Server-side placeholder → original pairs from the *following*
   * assistant message's metadata sidecar.
   * Using those guarantees the pill rendering matches what
   * actually crossed the boundary on this turn: any pair listed
   * here was minted by the server's shared `PipelineContext`, so
   * the placeholder id is accurate. Reading the live store and
   * rerunning the client-side wasm pipeline used to produce both
   * the wrong id (fresh counter) and false positives/negatives
   * after toggling anonymized mode post-send.
   */
  restorationPairs: readonly ChatAnonRestoration[];
}) => {
  const rehypePlugins = useMemo<PluggableList | undefined>(
    () =>
      restorationPairs.length > 0
        ? [[rehypeAnonSpans, restorationPairs]]
        : undefined,
    [restorationPairs],
  );
  return (
    <ChatProse>
      {rehypePlugins === undefined ? (
        <MessageResponse
          components={sent ? sentTextComponents : previewTextComponents}
        >
          {text}
        </MessageResponse>
      ) : (
        <MessageResponse
          components={sent ? sentTextComponents : previewTextComponents}
          rehypePlugins={rehypePlugins}
        >
          {text}
        </MessageResponse>
      )}
    </ChatProse>
  );
};
