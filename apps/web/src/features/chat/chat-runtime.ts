import type { InterruptSubmissionError, ModelMessage } from "@tanstack/ai";
import { ChatClient } from "@tanstack/ai-client";
import type {
  ChatClientState,
  ChatInterruptState,
  ConnectConnectionAdapter,
  MultimodalContent,
  RunAgentInputContext,
  UIMessage,
} from "@tanstack/ai-client";
import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { CHAT_SEND_MODE, isChatSendMode } from "@stll/anonymize-chat";
import type { ChatSendMode } from "@stll/anonymize-chat";
import {
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_TURN_NOT_OWNED_ERROR_CODE,
} from "@stll/api-contract";
import type { ChatSendRequest } from "@stll/api-contract";
import { askUserOutputSchema } from "@stll/api-contract/chat-ask-user";
import type { AskUserOutput } from "@stll/api-contract/chat-ask-user";
import { CHAT_COMMAND_MAX_RETRIES } from "@stll/api-contract/chat-command";
import type { ChatUndelivered } from "@stll/api-contract/chat-command";
import { shownInChatThread } from "@stll/api-contract/chat-command-ledger";
import { CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT } from "@stll/api-contract/chat-local-run-document-call";
import {
  isSameLocalRunQuestionPause,
  type LocalRunQuestionPause,
  shownLocalRunAnswers,
} from "@stll/api-contract/chat-local-run-question";
import {
  type ChatLocalRunRequestAnswer,
  type ChatLocalRunRequestAnswerOutcome,
  chatLocalRunRequestsOf,
  isChatLocalRunRequestAnswerable,
  pendingLocalRunApprovalOf,
  pendingLocalRunQuestionOf,
} from "@stll/api-contract/chat-local-run-request";
import {
  CHAT_RESPONSE_HEADER,
  parseTurnLevelHeader,
} from "@stll/api-contract/chat-response-headers";
import {
  answerRunTarget,
  approvalModeWithin,
  CHAT_CLOUD_RUN_TARGET,
  CHAT_LOCAL_RUN_COMPUTER_EVENT,
  CHAT_LOCAL_RUN_REFUSAL,
  CHAT_LOCAL_RUN_STEER_EVENT,
  CHAT_LOWEST_APPROVAL_CEILING,
  CHAT_RUN_TARGET_KIND,
  chatCloudRunTarget,
  chatLocalRunComputerEventSchema,
  type ChatLocalRunHarness,
  type ChatLocalRunQuestionReply,
  type ChatLocalRunSteerEvent,
  chatLocalRunSteerEventSchema,
  type ChatLocalRunSteerOutcome,
  type ChatLocalRunSteerRefusal,
  type ChatLocalRunSteerSource,
  type ChatRunTarget,
  chatRunTargetSchema,
  cloudRunTargetWithinThread,
  threadRunTargetToStore,
} from "@stll/api-contract/chat-run-target";
import {
  CHAT_TURN_STEERING,
  CHAT_TURN_STEERING_EVENT,
  type ChatTurnSteering,
  chatTurnSteeringEventSchema,
} from "@stll/api-contract/chat-send-intent";
import { createChatTurnTimingObserver } from "@stll/api-contract/chat-turn-duration";
import { CHAT_TURN_INTENT } from "@stll/api-contract/chat-turn-request";
import type { ChatTurnIntent } from "@stll/api-contract/chat-turn-request";
import {
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";
import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract/error";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";
import {
  ChatReconnectError,
  createDurableChatTransport,
  finishedChatRunResponse,
} from "@stll/chat/durable-transport";
import {
  chatResumeSnapshotSchema,
  chatTurnResumeProbeSchema,
} from "@stll/chat/resume-contract";
import { pushEach } from "@stll/collections";
import { sleep } from "@stll/concurrency/sleep";
import { declareFingerprintFields } from "@stll/errors/fingerprint-fields";
import { readBodyJsonWithIdleDeadline } from "@stll/fetch/body-reader";

import { withSubagentRunParts } from "@/components/chat/chat-subagent-parts.logic";
import type {
  ChatClientTools,
  PersistedChatMessage,
} from "@/components/chat/chat-ui-tools";
import {
  awaitsApprovalAnswer,
  awaitsCardAnswer,
  getAwaitedAssistantMessageId,
  hasRunningToolCallInLatestAssistantMessage,
  isApprovalPart,
  isChatClientRequestActive,
  isTurnParkedForMember,
  openMemberWaitKeys,
} from "@/components/chat/chat-ui-tools";
import { withoutLocalRunSilence } from "@/components/chat/local-run-notices.logic";
import {
  browserTurnLevel,
  forgetBrowserTurnLevels,
  recordBrowserTurnLevel,
} from "@/features/chat/browser-control/browser-approval-state";
import { createBrowserExtensionTool } from "@/features/chat/browser-control/browser-client-tool";
import {
  BrowserBridgeUnmountedError,
  getBrowserExtensionState,
  isBrowserExtensionBridgeMounted,
} from "@/features/chat/browser-control/browser-extension-bridge";
import { browserTurnId } from "@/features/chat/browser-control/browser-turn";
import { takeChatConsult } from "@/features/chat/chat-consult-store";
import {
  type ShownChatMessage,
  toPersistedChatMessages,
  withCurrentChatMessages,
} from "@/features/chat/chat-persisted-messages";
import { getChatRuntimeContextKind } from "@/features/chat/chat-query-contract";
import {
  type ChatAnswerDelivery,
  type ChatGivenAnswer,
  type ChatQuestionAnswers,
  createQuestionAnswers,
  NO_QUESTION_ANSWERS,
  type UntakenAnswerDelivery,
} from "@/features/chat/chat-question-answers";
import { keepShownRejoinMessages } from "@/features/chat/chat-rejoin-messages";
import { createRunFailures } from "@/features/chat/chat-run-failure";
import { createChatSendTiming } from "@/features/chat/chat-send-timing";
import { keepPostedMessagesInSnapshots } from "@/features/chat/chat-snapshot-history";
import { chatAcceptedByServer } from "@/features/chat/chat-started-here";
import { getDesktopLaunch } from "@/features/chat/desktop-launch";
import {
  type ChatComputerWait,
  heldForDesktop,
  OPENING_DESKTOP_WAIT,
} from "@/features/chat/desktop-launch.logic";
import {
  resetShownCallInputsForTests,
  shownCallInputsOf,
} from "@/features/chat/shown-call-inputs";
import { sessionFetch } from "@/lib/account/session-fetch";
import { storageOwner } from "@/lib/account/user-scoped-storage";
import { getAnalytics } from "@/lib/analytics/provider";
import type { ChatTimingSurface } from "@/lib/analytics/types";
import { api } from "@/lib/api";
import { apiUrl } from "@/lib/api-url";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import {
  CHAT_EDIT_APPLY_MODE,
  DOCX_EDIT_REPRESENTATION,
} from "@/lib/chat-edit-mode";
import type {
  ChatEditApplyMode,
  DocxEditRepresentation,
} from "@/lib/chat-edit-mode";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import {
  APIError,
  chatRefusal,
  isPageRefusal,
  toAPIError,
} from "@/lib/errors/api";
import { ClientOperationError } from "@/lib/errors/client";
import {
  providerDiagnosticFromThrown,
  withProviderDiagnostic,
} from "@/lib/errors/provider-diagnostic";
import { readQueryResult } from "@/lib/errors/query-result";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";
import { LifecycleRegistry } from "@/stores/lifecycle-registry";

import { chatCommandOf } from "./chat-command-content";
import {
  chatResponseError,
  getChatCommandClient,
  postChatRequest,
  resetChatCommandsForTests,
  toError,
} from "./chat-fetch";
import type {
  ChatCommand,
  ChatCommandClient,
  ChatPostAnswer,
} from "./chat-fetch";
import {
  localRunHarnessFromThrown,
  withLocalRunHarness,
} from "./chat-local-run-harness";
import {
  localRunLimitResetsAtFromThrown,
  withLocalRunLimitResetsAt,
} from "./chat-local-run-limit";
import {
  isClassifiedRunError,
  observeChatProviderDiagnostic,
} from "./chat-provider-diagnostic";
import { SUGGEST_TEMPLATE_FIELDS_TOOL_SCOPE } from "./chat-query-contract";
import type {
  ActiveFileContext,
  ChatSurfaceContext,
  ChatThreadKey,
  ChatThreadOptionsContext,
} from "./chat-query-contract";
import {
  ChatRequestError,
  DraftSendFailure,
  findChatRequestError,
  findDraftSendFailure,
  normalizeChatStreamError,
} from "./chat-request-error";
import {
  expectedChatThread,
  resetChatThreadPresenceForTests,
} from "./chat-thread-presence";
import { announceRunDocumentCall } from "./local-run-document-calls";

type ChatToolScope = typeof SUGGEST_TEMPLATE_FIELDS_TOOL_SCOPE;

export type ChatUserMessageInput = MultimodalContent & {
  id: SafeId<"chatMessage">;
};
export type ChatRouteHandoffMessage = ChatUserMessageInput;
export type ChatContinuationRequestBody = {
  answerAgain?: ChatSendRequest["answerAgain"];
  docxEditRepresentation?: DocxEditRepresentation | undefined;
  editApplyMode?: ChatEditApplyMode | undefined;
  /** The target a composer snapshots for a new message on a reused runtime. */
  runTarget?: ChatRunTarget | undefined;
  sendMode?: ChatSendMode | undefined;
  toolScope?: ChatToolScope | undefined;
  truncateAfterMessageId?: SafeId<"chatMessage"> | undefined;
  turnIntent?: ChatTurnIntent | undefined;
};
export type ChatSendMessageOptions = {
  body?: ChatContinuationRequestBody | undefined;
  /** Where the message was sent from; a send without it is not timed. */
  timingSurface?: ChatTimingSurface | undefined;
};
/** A new chat's first message, sent before the page moved to the chat. */
export type ChatRouteHandoff = {
  /** Whether the server took the message's turn, once it answered. */
  accepted: Promise<ChatSendAcceptance>;
  /** The matters the message was sent with, where the surface has a choice. */
  contextMatterIds: readonly string[] | undefined;
  message: ChatRouteHandoffMessage;
};

type ChatRouteHandoffStart = {
  messageId: SafeId<"chatMessage">;
  status: "started";
  stream: Promise<void>;
};

/**
 * The composer's Stop, as the server hears it: nothing asked, a stop the
 * server has not settled yet, or one it did not accept (the request stays
 * open, so Stop stays available). A stop the server accepted never fails:
 * the page reloads the turn as the server stores it.
 */
export type ChatStopState =
  | { status: "idle" }
  | { status: "pending"; turnId: SafeId<"chatTurn"> }
  | { error: Error; status: "failed"; turnId: SafeId<"chatTurn"> };

type ChatRuntimeSnapshot = {
  error: Error | undefined;
  isLoading: boolean;
  /**
   * The blocking question the run on the member's computer waits on, beside
   * its running turn: the latest answer's pending question request
   * (`pendingLocalRunQuestionOf`), live and reloaded alike.
   */
  localRunQuestion: LocalRunQuestionPause | null;
  /** Where each answer the member gave a question is; every card, and every
   *  other place a question is answered from, reads it here. */
  questionAnswers: ChatQuestionAnswers;
  reconnecting: boolean;
  /** The transcript as the page draws it, stored or streamed alike. */
  messages: ShownChatMessage[];
  sessionGenerating: boolean;
  status: ChatClientState;
  stop: ChatStopState;
  turnAbandoned: boolean;
  /** The turn runs on the member's computer and waits on it: for stella
   *  desktop to open before this page sends it, for it to pick the run up
   *  (counted from the send), or to come back after it went away mid-turn;
   *  `null` while it runs. A rejoin replays the run's events, so a reload
   *  reads the same. */
  computerWait: ChatComputerWait | null;
  /** Whether the turn running or waiting now takes a message mid-turn, as
   *  the server tells it (the turn's stream, else the thread's page). A new
   *  turn takes none until its stream says so; a cloud turn never does. */
  turnSteering: ChatTurnSteering;
  /** When this page sent the message its running request carries, on the
   *  `performance.now()` clock: the start every turn's live elapsed time
   *  counts from, on stella or on the member's computer alike. `null` once
   *  that request is over, and for a turn this page joined (a reload). */
  turnSentAt: number | null;
  /** How many turns this page has started on the thread: one for each new
   *  message and each retry, never for a continuation of a turn (an
   *  approval, a tool result) or a turn it joined. It tells an attempt from
   *  the one before it when both leave the thread on the same message, and
   *  never goes back while the page keeps a runtime for the thread. */
  turnsStarted: number;
};

type TanStackClientToolResult = Parameters<
  ChatClient<ChatClientTools>["addToolResult"]
>[0];

export type ChatToolResultInput = Omit<TanStackClientToolResult, "output"> & {
  output: unknown;
};

const CHAT_RUNTIME_BRAND: unique symbol = Symbol("StellaChatRuntime");

/**
 * One run of a turn as this page reads it: a new one with each request that
 * streams an answer, on any runtime, so two are never taken for each other.
 */
export type ChatRun = symbol;

/**
 * What became of a message handed to a turn running on the member's
 * computer: the turn took it (`steered`), the turn runs on and did not
 * (`refused`, with why), or nothing settled it before the turn ended
 * (`unsettled`).
 */
export type ChatSteerOutcome =
  | { type: "steered" }
  | { type: "refused"; reason: ChatLocalRunSteerRefusal }
  | { type: "unsettled" };

/** The steer route's answer to words it reads as nothing a turn can take. */
const STEER_TEXT_REFUSED_STATUS = 422;

const STEER_UNSETTLED = {
  type: "unsettled",
} as const satisfies ChatSteerOutcome;

/** What the turn's stream says became of a steer. */
const steerOutcomeOfEvent = ({
  status,
}: ChatLocalRunSteerEvent): ChatSteerOutcome => {
  switch (status) {
    case "steered":
      return { type: "steered" };
    case "refused":
      return { type: "refused", reason: "not_taken" };
    default:
      status satisfies never;
      return panic("Unhandled steer status");
  }
};

export type ChatActivitySession = {
  readonly reportedUnknownActivityTypes: Set<string>;
};

/**
 * An answer to a tool approval. `scope: "session"` approves a step a run on
 * the member's computer asks about for the rest of that run (for a browser
 * step: its website); an approval stella's own models ask for has no run to
 * keep it, and is answered once.
 */
/** The decision a run on the member's computer receives for `response`. */
const localRunDecisionOf = (response: ToolApprovalResponse) => {
  if (!response.approved) {
    return "deny";
  }
  return response.scope === "session" ? "approve_for_session" : "approve";
};

export type ToolApprovalResponse = {
  approved: boolean;
  id: string;
  scope?: "session";
};

/**
 * What a chat's browser steps are decided by besides what the extension
 * reported: the chat, and the permission level of the turn a tool call
 * belongs to (the one it was last sent with), so a later pick in the composer
 * applies to the next turn, or to this one from an answer that lowers it.
 * Never above the organization's ceiling as read now, nor, until it is read,
 * above what every organization allows.
 */
export type ChatBrowserGate = {
  threadId: string;
  levelFor: (toolCallId: string) => DesktopRunnerApprovalMode;
  /** Reads the ceiling and hears when it, and so a level, may have changed. */
  subscribe: (onChange: () => void) => () => void;
};

/** The organization's permission ceiling, as the page reads it. */
export type ApprovalCeilingSource = {
  /** `undefined` until it is read, and while its latest read failed. */
  read: () => DesktopRunnerApprovalMode | undefined;
  /** Keeps it read while subscribed. */
  subscribe: (onChange: () => void) => () => void;
};

/**
 * Where the thread's turns run as the server stores it: what a send that names
 * no target goes by. The page holds it once, with the thread it read, so a
 * pick and a send of this page are both in it before the thread is read again.
 */
export type ThreadRunTargetHolder = {
  read: () => ChatRunTarget;
  /** The server took a send that stores `target` on the thread. */
  keep: (target: ChatRunTarget) => void;
};

const heldRunTarget = (runTarget: ChatRunTarget): ThreadRunTargetHolder => {
  let held = runTarget;
  return {
    read: () => held,
    keep: (target) => {
      held = target;
    },
  };
};

export type ChatRuntime = ChatActivitySession & {
  readonly [CHAT_RUNTIME_BRAND]: true;
  browserGate: ChatBrowserGate;
  /**
   * Answer an approval. Where the answer is reads from `questionAnswers`,
   * under the approval's id: one that did not go out leaves it open. Resolves
   * with `sent` only for an answer that decided the step.
   */
  resolveToolApproval: (
    response: ToolApprovalResponse,
    options?: ChatSendMessageOptions,
  ) => Promise<ChatAnswerDelivery>;
  /** Hold the approval `id` while `work` its answer rests on runs. */
  holdToolApproval: (id: string, work: () => Promise<void>) => Promise<void>;
  addToolResult: (
    result: ChatToolResultInput,
    options?: ChatSendMessageOptions,
  ) => Promise<void>;
  /**
   * Answer the model's clarifying questions with `addToolResult`. A failure
   * is shown as the turn's error, and the delivery says whether the server
   * took the answers all the same. Answers that wait for the turn's other
   * steps settle once the request that carries them has gone out.
   */
  answerAskUser: (
    result: Pick<ChatToolResultInput, "toolCallId"> & { output: AskUserOutput },
    options?: ChatSendMessageOptions,
  ) => Promise<ChatAnswerDelivery>;
  /**
   * Why a new answer to an answered question would be held at `runTarget`, or
   * null when it may go. Asked before the page rewinds.
   */
  answerAgainHold: (runTarget: ChatRunTarget) => ChatRequestError | null;
  /**
   * Answer the question a local run waits on, or, with `null`, dismiss it:
   * the server then stops the run's turn. A question is answered once.
   */
  answerLocalRunQuestion: (
    interruptId: string,
    answers: ChatLocalRunQuestionReply["answers"] | null,
  ) => Promise<ChatAnswerDelivery>;
  /**
   * Hand message `inputId` to the turn running on the member's computer
   * without stopping it; idempotent on `inputId`. See `ChatSteerOutcome`. A
   * queued one (`source`, at the revision read) stays on screen until the
   * turn shows it as its own, and stays queued when the turn does not take
   * it; one from the composer is the sender's to keep until then. It goes
   * only to `run`: one that is over by then refuses it.
   */
  steerLocalTurn: (input: {
    inputId: string;
    run: ChatRun;
    source: ChatLocalRunSteerSource;
    text: string;
  }) => Promise<ChatSteerOutcome>;
  /** The run the page reads now, to send it a message later. */
  currentRun: () => ChatRun;
  getSnapshot: () => ChatRuntimeSnapshot;
  /** Answer the latest message again: a regeneration, which the server
   *  takes only for a message it stores. */
  reload: (options?: ChatSendMessageOptions) => Promise<void>;
  /** Resolves once the message is appended, without waiting for its stream,
   *  or with the error of a client still busy with another request. */
  startRouteHandoffMessage: (
    message: ChatRouteHandoffMessage,
    options?: ChatSendMessageOptions,
  ) => Promise<Result<ChatRouteHandoffStart, ChatMessageStartError>>;
  /**
   * The route handoff this runtime started that no page has taken yet, once:
   * the page the member lands on takes it, to hand the message back to its
   * composer if the server refuses it.
   */
  takeRouteHandoff: () => ChatRouteHandoff | null;
  /** The user's Stop: the server ends the turn as stopped. */
  stop: () => void;
  /** The page leaves the thread: it closes its own request and asks the
   *  server for nothing, so the turn carries on detached. */
  leave: () => void;
  subscribe: (listener: () => void) => () => void;
};

type ChatThreadSendMessage = (
  message: ChatUserMessageInput,
  options?: ChatSendMessageOptions,
) => Promise<void>;

const threadSendMessageByRuntime = new WeakMap<
  ChatRuntime,
  ChatThreadSendMessage
>();

export const sendThreadChatMessage = async (
  chat: ChatRuntime,
  message: ChatUserMessageInput,
  options?: ChatSendMessageOptions,
): Promise<void> => {
  const sendMessage = threadSendMessageByRuntime.get(chat);
  if (sendMessage === undefined) {
    panic("Missing thread send capability for chat runtime");
  }

  await sendMessage(message, options);
};

/**
 * How the page replaces a runtime's shown messages. Held by the chat runtime
 * registry alone (ownership row `chat-runtime-shown-messages`): it decides
 * what each replacement means for the thread reads that may still rebuild
 * the runtime, so the page reaches these only through the registry's
 * `show*ChatMessages` functions.
 */
type ChatRuntimeMessageWriter = {
  /** The answer already shown for the turn the server still names. */
  shownForTurn: (id: SafeId<"chatTurn">) => ShownChatMessage[] | undefined;
  /** Replace the shown messages. */
  show: (messages: PersistedChatMessage[]) => void;
  /** Show the thread as the server stores it, after a request the server did
   *  not accept: its messages replace the page's, and the request's error
   *  leaves with the turn it described. */
  showStored: (messages: PersistedChatMessage[]) => void;
};

const messageWriterByRuntime = new WeakMap<
  ChatRuntime,
  ChatRuntimeMessageWriter
>();

/** The message writer of `runtime`; only the registry may hold it. */
export const chatRuntimeMessageWriter = (
  runtime: ChatRuntime,
): ChatRuntimeMessageWriter =>
  messageWriterByRuntime.get(runtime) ??
  panic("Missing message writer for chat runtime");

/**
 * What the server answered a sent message, as soon as it answered: it
 * accepted the turn (whose answer then streams on), or the request failed
 * before it did, with the failure it reported.
 */
/** A send that failed, and whether the server may have the message all the
 *  same. */
export type ChatSendFailure = { error: Error; undelivered: ChatUndelivered };

export type ChatSendAcceptance =
  | { status: "accepted" }
  /** The server stored the message in the thread's queue (for example,
   *  waiting for an offline computer) and started no turn yet. */
  | { status: "queued" }
  | ({ status: "failed" } & ChatSendFailure)
  /** The page's client was still busy with another request: nothing was shown
   *  or posted, and the message can wait for its turn in the queue. */
  | { status: "not_started"; error: ChatMessageStartError };

type ChatThreadSendUntilAccepted = (
  message: ChatUserMessageInput,
  options?: ChatSendMessageOptions,
) => Promise<ChatSendAcceptance>;

const threadSendUntilAcceptedByRuntime = new WeakMap<
  ChatRuntime,
  ChatThreadSendUntilAccepted
>();

/** Send `message` and resolve once the server accepted or refused its turn,
 *  without waiting for the answer to stream. */
export const sendThreadChatMessageUntilAccepted = async (
  chat: ChatRuntime,
  message: ChatUserMessageInput,
  options?: ChatSendMessageOptions,
): Promise<ChatSendAcceptance> => {
  const send =
    threadSendUntilAcceptedByRuntime.get(chat) ??
    panic("Missing thread send capability for chat runtime");
  return await send(message, options);
};

/**
 * The send a message would make, as the chat's queue keeps it: everything the
 * page sends with it now (its mode, the open document, the run target), but
 * no run, which the queue's sender gives it when it sends it.
 */
export type QueuedChatSendBody = Omit<
  ChatSendRequestDraft,
  | "expectedThread"
  | "message"
  | "runId"
  | "threadId"
  | "truncateAfterMessageId"
  | "turnIntent"
> & {
  message: Omit<ChatSendRequestDraft["message"], "role"> & { role: "user" };
};

type ChatThreadQueuedSend = (
  message: ChatUserMessageInput,
  options?: ChatSendMessageOptions,
) => QueuedChatSendBody;

const threadQueuedSendByRuntime = new WeakMap<
  ChatRuntime,
  ChatThreadQueuedSend
>();

export const queuedChatSendOf = (
  chat: ChatRuntime,
  message: ChatUserMessageInput,
  options?: ChatSendMessageOptions,
): QueuedChatSendBody =>
  (
    threadQueuedSendByRuntime.get(chat) ??
    panic("Missing thread queued send capability for chat runtime")
  )(message, options);

const getChatApiPath = () => apiUrl("/chat");

/** Runs `callback` once, later; the returned function cancels it. */
export type ChatEmitScheduler = (callback: () => void) => () => void;

// Twenty emits a second: the rate the render-storm canary
// (lib/render-storm-canary.ts) is calibrated against. One emit can commit
// twice (the page, then a store it syncs, such as a streamed draft in the
// inspector).
const STREAM_EMIT_INTERVAL_MS = 50;

// A timer, not an animation frame: a hidden tab pauses frames, and its
// transcript must still advance.
const scheduleStreamEmit: ChatEmitScheduler = (callback) => {
  const timeout = setTimeout(callback, STREAM_EMIT_INTERVAL_MS);
  return () => {
    clearTimeout(timeout);
  };
};

/**
 * What a request built now is: the first of a `new-turn`, one that goes on
 * with the turn in flight or waiting (`continuation`), or a message `queued`
 * for a later turn.
 */
export type ChatContextUse = "continuation" | "new-turn" | "queued";

type CreateChatRuntimeProps = {
  /** The thread's turn not yet settled when the page loaded, which Stop
   *  cancels until a request names a newer one. */
  activeTurnId: SafeId<"chatTurn"> | null;
  /** Whether that turn takes a message mid-turn; absent where the thread's
   *  turns run on stella and take none. */
  activeTurnSteering?: ChatTurnSteering | undefined;
  /** The level that turn runs at, as the server placed it. */
  activeTurnApprovals?: DesktopRunnerApprovalMode | null | undefined;
  /** What the member said on this page; one over all runtimes of the page. */
  commands?: ChatCommandClient;
  /** A registry-owned runtime reads the attached surface at send time. */
  context: ChatSurfaceContext | ((use: ChatContextUse) => ChatSurfaceContext);
  initialMessages: PersistedChatMessage[];
  shownBeforeRejoin?: ShownChatMessage[] | undefined;
  key: ChatThreadKey;
  /** Hears each error the page shows; the runtime then reloads the thread. */
  onError: (error: Error) => void;
  onFinish: () => void;
  /** A turn wrote to the shown messages, or is about to. */
  onTurnActivity?: () => void;
  onMemberWait?: () => void;
  /** Reload the thread from what the server stored: once a stop has settled,
   *  once the page has left a turn that was still running, or once a request
   *  failed. */
  reloadThread: () => void;
  /** When subscribers hear about messages that changed while a response
   *  streams. Defaults to `STREAM_EMIT_INTERVAL_MS` later. */
  scheduleEmit?: ChatEmitScheduler | undefined;
  /** The turns the page started on the thread in the runtimes this one
   *  replaces: replacing a runtime is not a turn, so the count goes on. */
  turnsStarted?: number | undefined;
  /** Whether people co-work in the thread, as far as the page has read. */
  isCoworked?: (() => boolean) | undefined;
  /** Defaults to stella's models at the default level. */
  threadRunTarget?: ThreadRunTargetHolder | undefined;
  approvalCeiling: ApprovalCeilingSource;
};

type ActiveToolResultOperation = {
  /** The answers of a request the server did not accept, and whether it may
   *  have them, told once the messages shown are back as they were. */
  unaccepted: {
    answers: readonly HeldAnswer[];
    delivery: ChatUndelivered;
  };
  rejection: Error | undefined;
};

/**
 * An answer the page holds until a request takes it to the server. A turn
 * that waits on several cards sends their answers together, so the first one
 * is held while another card is open.
 */
type HeldAnswer = {
  /** The call the answer is the result of, or the approval it decides. */
  questionId: string;
  /** Whether a request that posts `message` takes the answer along. */
  isCarriedBy: (message: PersistedChatMessage) => boolean;
  /** Whether a request has taken it: that request alone says what became of
   *  it. */
  stage: "waiting" | "posted";
  /** The run whose interrupt the answer resolves; `null` when the turn is
   *  continued with its messages alone. */
  interruptedRunId: string | null;
  /** The messages shown before the answer was added to them. */
  messagesBefore: PersistedChatMessage[];
} & ToolResultCarrier;

/** Hears where a tool's result is until it went, or none will take it. */
type ToolResultCarrier = {
  progress: (status: "sending" | "held") => void;
  settle: (delivery: ChatAnswerDelivery) => void;
};

/** Whether `message` holds the result of call `toolCallId`. */
const holdsToolResult = (
  message: PersistedChatMessage,
  toolCallId: string,
): boolean =>
  withSubagentRunParts(message.parts).some(
    (part) =>
      (part.type === "tool-result" && part.toolCallId === toolCallId) ||
      (part.type === "tool-call" &&
        part.id === toolCallId &&
        part.output !== undefined),
  );

/** Whether `message` holds this decision on an approval. */
const holdsApprovalAnswer = (
  message: PersistedChatMessage,
  { approved, id }: ToolApprovalResponse,
): boolean =>
  withSubagentRunParts(message.parts).some(
    (part) =>
      isApprovalPart(part) &&
      part.approval.id === id &&
      part.approval.approved === approved,
  );

/** Whether the thread shows the question an answer is kept by: a call of its
 *  messages, the approval one asks for, or what a local run asks beside its
 *  turn. */
const asksQuestion = (
  {
    localRunQuestion,
    messages,
  }: Pick<ChatRuntimeSnapshot, "localRunQuestion" | "messages">,
  questionId: string,
): boolean =>
  localRunQuestion?.interruptId === questionId ||
  messages.some(
    (message) =>
      withSubagentRunParts(message.parts).some(
        (part) =>
          (part.type === "tool-call" && part.id === questionId) ||
          (isApprovalPart(part) && part.approval.id === questionId),
      ) ||
      chatLocalRunRequestsOf(message.metadata).some(
        (request) =>
          isChatLocalRunRequestAnswerable(request) &&
          request.requestId === questionId,
      ),
  );
/** What became of the answer to an approval, and the error its request, or
 *  the turn it continued, ended with. */
type ApprovalAnswerOutcome = {
  delivery: ChatAnswerDelivery;
  error?: Error | undefined;
};

/** What became of an answer to a local run's request: what the server said,
 *  or, when it said nothing, whether it may have it. */
type LocalRunRequestAnswerDelivery =
  ChatLocalRunRequestAnswerOutcome | { type: "not_sent" } | { type: "unknown" };

/** A request the server did not take, and whether it may have it. */
type FailedChatPost = Extract<ChatPostAnswer, { type: "failed" }>;

/** For a result nothing on the page waits to hear about. */
const UNHEARD_CARRIER: ToolResultCarrier = {
  progress: () => undefined,
  settle: () => undefined,
};

/** The run id a queued send is built under; the queue never sends it. */
const QUEUED_SEND_RUN_ID = "queued";

/** Whether `error`, or an error it was caused by, is the API's `code`. */
export const hasChatErrorCode = (error: unknown, code: string): boolean => {
  const visited = new Set<Error>();
  let current = error;

  while (current instanceof Error && !visited.has(current)) {
    if (APIError.is(current) && current.code === code) {
      return true;
    }
    visited.add(current);
    current = current.cause;
  }

  return false;
};

const isRejectedChatContinuation = (error: unknown): boolean =>
  hasChatErrorCode(error, CHAT_CONTINUATION_REJECTED_ERROR_CODE);

/** The server refused a request for a turn it already settled (failed,
 *  completed or superseded): its stored outcome is the answer. */
const isSettledTurnRefusal = (error: unknown): boolean =>
  hasChatErrorCode(error, CHAT_TURN_NOT_OWNED_ERROR_CODE);

/** Whether the server refused the request itself, by its fields. */
const isInvalidRequestRefusal = (error: Error): boolean =>
  chatRefusal(error)?.code === API_VALIDATION_ERROR_CODE;

/**
 * The SDK replays a transport failure as a generic error after its typed
 * cause reached the page (a refused rejoin ends its stream as a bare
 * `HTTP error! status: 502`). The typed error already shown stays: losing it
 * would report an ended session or an admission refusal as a failed send.
 */
const keepsShownChatError = (shown: Error | undefined, next: Error): boolean =>
  (findDraftSendFailure(shown) !== undefined &&
    findDraftSendFailure(next) === undefined) ||
  (actionAdmissionOutcome(shown) && !actionAdmissionOutcome(next)) ||
  (chatRefusal(shown) !== null && chatRefusal(next) === null) ||
  (findChatRequestError(shown) !== undefined &&
    findChatRequestError(next) === undefined) ||
  (providerDiagnosticFromThrown(shown) !== undefined &&
    providerDiagnosticFromThrown(next) === undefined) ||
  (localRunLimitResetsAtFromThrown(shown) !== null &&
    localRunLimitResetsAtFromThrown(next) === null) ||
  (localRunHarnessFromThrown(shown) !== null &&
    localRunHarnessFromThrown(next) === null) ||
  (shown !== undefined &&
    isClassifiedRunError(shown) &&
    !isClassifiedRunError(next));

const CHAT_RESUME_PROBE_TIMEOUT_MS = 10_000;

/** How often, and how many times, a Stop the server accepted but has not
 *  settled yet (its run lives on another instance) asks again. */
const STOP_SETTLE_POLL_MS = 500;
const STOP_SETTLE_POLL_ATTEMPTS = 20;
/** How long one stop request may take. Above the server's own wait for a run
 *  it produces to settle (10 s), so a stop it answers is never cut short. */
const STOP_REQUEST_TIMEOUT_MS = 20_000;

/** Whether the stopped turn still runs (its owner settles it soon) or is
 *  settled. */
type StopAnswer = "running" | "settled";

/**
 * Ask the server to stop `turnId`: its answer is the turn as it stands. An
 * answer that never arrived (the connection failed, or it timed out) is asked
 * for again up to `retries` times: a stop names its turn, so asking again can
 * stop only that turn, and the server answers each ask the same way.
 */
const requestChatTurnStop = async ({
  retries = 0,
  threadId,
  turnId,
}: {
  retries?: number | undefined;
  threadId: string;
  turnId: SafeId<"chatTurn">;
}): Promise<Result<StopAnswer, Error>> => {
  const ask = async () =>
    await Result.tryPromise(async (): Promise<Result<StopAnswer, APIError>> => {
      const { data, error } = await api.chat
        .threads({ threadId: toSafeId<"chatThread">(threadId) })
        .turns({ turnId })
        .cancel.post(undefined, {
          fetch: { timeoutMs: STOP_REQUEST_TIMEOUT_MS },
        });
      if (error) {
        return Result.err(toAPIError(error));
      }
      return Result.ok(data.turn.status === "running" ? "running" : "settled");
    });
  /** No answer arrived: the request failed before any status came back. */
  const lost = (asked: Awaited<ReturnType<typeof ask>>) =>
    Result.isError(asked) ||
    (Result.isError(asked.value) &&
      (asked.value.error.transportKind === "network" ||
        asked.value.error.transportKind === "timeout"));
  let sent = await ask();
  for (let retry = 0; retry < retries && lost(sent); retry += 1) {
    sent = await ask();
  }
  return Result.isError(sent)
    ? Result.err(toError(sent.error.cause))
    : sent.value;
};

export class ChatMessageStartError extends ChatRequestError {
  readonly messageId: SafeId<"chatMessage">;

  constructor(messageId: SafeId<"chatMessage">, cause?: unknown) {
    super({
      kind: "not_started",
      message:
        "Chat client did not start the message while another request was active",
      cause,
    });
    this.name = "ChatMessageStartError";
    this.messageId = messageId;
  }
}

export const isChatMessageStartError = (
  error: unknown,
): error is ChatMessageStartError => error instanceof ChatMessageStartError;

const INTERRUPT_SUBMISSION_ALREADY_ACTIVE = "already-active";

/** Telemetry drops error messages, so the TanStack code rides as `reason`. */
class ChatInterruptSubmissionError extends TaggedError(
  "ChatInterruptSubmissionError",
)<{
  message: string;
  reason:
    | InterruptSubmissionError["code"]
    | typeof INTERRUPT_SUBMISSION_ALREADY_ACTIVE;
  cause?: InterruptSubmissionError;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

const hasUserMessage = (
  messages: readonly PersistedChatMessage[],
  messageId: SafeId<"chatMessage">,
): boolean =>
  messages.some(
    (message) => message.role === "user" && message.id === messageId,
  );

/**
 * Why a turn that starts from an answer is held at `runTarget`, or null when
 * it may go: a computer's run starts from a message of the member's. Its
 * owner and its co-workers read of a co-worked chat that it runs on none, as
 * the server says for a new message.
 */
const answerAgainHoldAt = (
  runTarget: ChatRunTarget | undefined,
  coworked: boolean,
): ChatRequestError | null => {
  if (runTarget?.kind !== CHAT_RUN_TARGET_KIND.local) {
    return null;
  }
  return new ChatRequestError({
    kind: coworked ? "shared_chat_on_computer" : "computer_cannot_take",
    message: "A run on a computer cannot start from an answer",
  });
};

/** Whether a send answers a question of the thread again, which starts a turn;
 *  a first answer continues the turn that asked. */
const answersAgain = (options: ChatSendMessageOptions | undefined): boolean =>
  options?.body?.answerAgain !== undefined;

/**
 * The level of a turn no one told this page: its thread's, and Ask at most. A
 * queued message can run below the level its thread has by then.
 */
const unknownTurnLevel = (thread: ChatRunTarget): DesktopRunnerApprovalMode =>
  approvalModeWithin({
    mode: cloudRunTargetWithinThread(thread).approvals,
    ceiling: CHAT_LOWEST_APPROVAL_CEILING,
  });

/**
 * The target a loaded page's answers go by. For a turn that runs, it is the
 * level the server placed it at, else the one this tab sent it with.
 */
const loadedTurnTargetOf = ({
  activeTurnApprovals,
  activeTurnId,
  messageId,
  thread,
  threadId,
}: {
  activeTurnApprovals: DesktopRunnerApprovalMode | null;
  activeTurnId: SafeId<"chatTurn"> | null;
  messageId: string | null;
  thread: ChatRunTarget;
  threadId: string;
}): ChatRunTarget => {
  if (activeTurnId === null) {
    return thread;
  }
  const known =
    activeTurnApprovals ??
    (messageId === null ? null : browserTurnLevel(threadId, messageId));
  return chatCloudRunTarget(known ?? unknownTurnLevel(thread));
};

export const createChatRuntime = ({
  activeTurnId,
  activeTurnSteering = CHAT_TURN_STEERING.notSteerable,
  activeTurnApprovals = null,
  commands = getChatCommandClient(),
  context,
  initialMessages,
  shownBeforeRejoin,
  key,
  onError,
  onFinish,
  onTurnActivity,
  onMemberWait,
  reloadThread,
  scheduleEmit = scheduleStreamEmit,
  isCoworked = () => false,
  threadRunTarget = heldRunTarget(CHAT_CLOUD_RUN_TARGET),
  approvalCeiling,
  turnsStarted = 0,
}: CreateChatRuntimeProps): ChatRuntime => {
  const readContext = typeof context === "function" ? context : () => context;
  const observeTurnTimings = createChatTurnTimingObserver();
  observeTurnTimings(initialMessages, performance.now());
  const sendTiming = createChatSendTiming(getAnalytics);
  const listeners = new Set<() => void>();
  let subscriberCount = 0;
  // A stored transcript draws as the stream drew it: a rebuild from the
  // thread a finished turn stored keeps each run of steps where it was.
  const stored = toPersistedChatMessages(initialMessages);
  // Keep the display ahead of a short read, without seeding the SDK with
  // parts it will replay. A shorter stored prefix cannot lower that floor.
  const shownInitialMessages = shownBeforeRejoin
    ? keepShownRejoinMessages(shownBeforeRejoin, stored)
    : stored;
  /**
   * The transcript the page holds for TanStack's mount read: the server's
   * as loaded or shown (`showMessages`), else the latest drawn one the
   * client changed to. `snapshot.messages` is always drawn.
   */
  let heldMessages: PersistedChatMessage[] = initialMessages;
  let replayFloor = activeTurnId === null ? undefined : shownInitialMessages;
  let activeToolResultOperation: ActiveToolResultOperation | undefined;
  let toolResultQueue = Promise.resolve();
  let snapshot: ChatRuntimeSnapshot = {
    error: undefined,
    isLoading: false,
    localRunQuestion: pendingLocalRunQuestionOf(
      initialMessages.at(-1)?.metadata,
    ),
    questionAnswers: NO_QUESTION_ANSWERS,
    reconnecting: activeTurnId !== null,
    messages: shownInitialMessages,
    sessionGenerating: false,
    status: "ready",
    stop: { status: "idle" },
    turnAbandoned: false,
    computerWait: null,
    turnSteering:
      activeTurnId === null
        ? CHAT_TURN_STEERING.notSteerable
        : activeTurnSteering,
    turnSentAt: null,
    turnsStarted,
  };
  // Where the thread ran as the page loaded, which a later pick leaves.
  const loadedRunTarget = threadRunTarget.read();
  const loadedTurnTarget = loadedTurnTargetOf({
    activeTurnId,
    activeTurnApprovals,
    messageId: browserTurnId(shownInitialMessages),
    thread: loadedRunTarget,
    threadId: key.threadId,
  });
  /** The turn that ran as the page loaded, until a message of the member's
   *  own starts the next one. */
  let loadedTurn =
    activeTurnId === null
      ? null
      : {
          messageId: browserTurnId(shownInitialMessages),
          approvals: loadedTurnTarget.approvals,
        };
  const browserGate: ChatBrowserGate = {
    threadId: key.threadId,
    levelFor: (toolCallId) => {
      const turn = browserTurnId(snapshot.messages, toolCallId);
      const sent = turn === null ? null : browserTurnLevel(key.threadId, turn);
      const placed =
        loadedTurn !== null && loadedTurn.messageId === turn
          ? loadedTurn.approvals
          : null;
      const level = sent ?? placed ?? unknownTurnLevel(loadedRunTarget);
      return approvalModeWithin({
        mode: approvalModeWithin({ mode: level, ceiling: placed ?? level }),
        ceiling: approvalCeiling.read() ?? CHAT_LOWEST_APPROVAL_CEILING,
      });
    },
    subscribe: approvalCeiling.subscribe,
  };
  /** The server turn the latest request runs; null from a new message until
   *  the server names its turn. */
  let turnId = activeTurnId;
  /** Where the turn the page last sent, or loaded, was sent to, which its
   *  answers go by (`answerRunTarget`). */
  let turnRunTarget = loadedTurnTarget;
  /** The latest request's target: the one it names, and where its turn runs. */
  let postedRun: {
    requested: ChatRunTarget | undefined;
    runTarget: ChatRunTarget;
    /** The member's message of its turn; undefined before one is sent. */
    turnMessageId: string | undefined;
  } = {
    requested: undefined,
    runTarget: loadedRunTarget,
    turnMessageId: undefined,
  };
  /** The turn the user last stopped. Its continuations never leave the page:
   *  the server settles it, and a result for it would only be refused. */
  let stoppedTurnId: SafeId<"chatTurn"> | null = null;
  let stopBeforeHeaders: "none" | "requested" = "none";
  /** A send held while stella desktop opens, before anything is posted.
   *  Stop releases it at once and nothing is sent. */
  let desktopHold: AbortController | null = null;
  const isStoppedTurn = (): boolean =>
    stoppedTurnId !== null && stoppedTurnId === turnId;
  /** Settles once the request of the page's current loading has its
   *  answer's headers, or the loading ends: the server holds the turn by
   *  then, as one that runs again after a resumed wait. A new loading opens
   *  a new one, before its request is posted. */
  let requestAnswered = Promise.withResolvers<undefined>();
  requestAnswered.resolve(undefined);
  /** The route handoff no page has taken yet (`takeRouteHandoff`). */
  let routeHandoff: ChatRouteHandoff | null = null;
  /** Counts the page's loadings, so a steer stays with the one it was asked
   *  in. */
  let currentRun: ChatRun = Symbol("chat-run");
  /** Steers waiting to hear from the running turn, by input id. */
  const pendingSteers = new Map<string, (outcome: ChatSteerOutcome) => void>();
  const settleSteer = (inputId: string, outcome: ChatSteerOutcome) => {
    const settle = pendingSteers.get(inputId);
    pendingSteers.delete(inputId);
    settle?.(outcome);
  };
  /** The request ended: no steer still waiting can hear from its turn. */
  const settleOpenSteers = () => {
    for (const inputId of [...pendingSteers.keys()]) {
      settleSteer(inputId, STEER_UNSETTLED);
    }
  };
  /** The server refused the latest request for a turn it had already
   *  settled. Kept apart from `snapshot.error`, which stays empty for it, so
   *  a generic replay of the same failure stays quiet too; the next request
   *  clears it. */
  let settledTurnRefused = false;
  /** A send that waits to hear whether the server accepted its turn; the
   *  request the send posts answers it (see `turnObservingFetchClient`). */
  let awaitedSendAcceptance:
    PromiseWithResolvers<ChatSendAcceptance> | undefined;
  /** The member's command (a send, an answer) the next request posts, and the
   *  run it goes out in; an edit or a regeneration is no command. */
  let postedCommand: (ChatCommand & { runId: string }) | undefined;
  commands.stored(shownInChatThread(initialMessages));
  /** TanStack's delivery of the page's latest send, until it has finished. */
  let clientDelivery: Promise<void> | undefined;
  /** While `postAnswerAgain` takes the card out of the client's list to
   *  append it answered; the page keeps showing it. */
  let takesCardOut = false;
  /** A new message, or a question answered again, starts a new turn. Stop
   *  waits for its response headers to name the turn; a stop of the previous
   *  turn is over. */
  const startTurn = (): void => {
    turnId = null;
    stoppedTurnId = null;
    settledTurnRefused = false;
    stopBeforeHeaders = "none";
    setSnapshot({
      turnSentAt: performance.now(),
      turnSteering: CHAT_TURN_STEERING.notSteerable,
      turnsStarted: snapshot.turnsStarted + 1,
      ...(snapshot.stop.status === "idle" ? {} : { stop: { status: "idle" } }),
    });
  };

  let cancelScheduledEmit: (() => void) | undefined;

  const emit = () => {
    cancelScheduledEmit?.();
    cancelScheduledEmit = undefined;
    for (const listener of listeners) {
      listener();
    }
  };

  // A streamed response changes `messages` once per chunk, hundreds of times
  // a second for a large tool input. `snapshot` always holds the latest, so
  // imperative readers never lag; subscribers hear about it once per
  // `scheduleEmit` interval. Every other change emits at once and carries the
  // latest messages with it, so no subscriber sees a status, error or stop
  // ahead of the messages it describes, and a run's last messages arrive with
  // its end.
  const emitMessagesChange = () => {
    if (!snapshot.isLoading && !snapshot.sessionGenerating) {
      emit();
      return;
    }
    cancelScheduledEmit ??= scheduleEmit(() => {
      cancelScheduledEmit = undefined;
      emit();
    });
  };

  /** Nothing is heard of the run while the page reconnects or stops it. */
  const withRunHeard = (next: ChatRuntimeSnapshot): ChatRuntimeSnapshot =>
    next.reconnecting || next.stop.status === "pending"
      ? { ...next, messages: withoutLocalRunSilence(next.messages) }
      : next;

  const setSnapshot = (patch: Partial<ChatRuntimeSnapshot>) => {
    snapshot = withRunHeard({ ...snapshot, ...patch });
    if (patch.messages !== undefined) {
      observeTurnTimings(snapshot.messages, performance.now());
    }
    emit();
  };

  const runFailures = createRunFailures(() => currentRun);
  let providerDiagnostic: ProviderDiagnostic | undefined;
  /** When the usage limit of the harness that ran the turn resets. */
  let localRunLimitResetsAt: string | null = null;
  /** The harness of a turn that could not start with its permissions. */
  let localRunHarness: ChatLocalRunHarness | null = null;
  /** The run error's own details, which the SDK's error drops. */
  const withRunErrorDetails = (error: Error) =>
    withLocalRunHarness(
      withLocalRunLimitResetsAt(
        withProviderDiagnostic(error, providerDiagnostic),
        localRunLimitResetsAt,
      ),
      localRunHarness,
    );
  /**
   * Show `error`, then read the thread as the server stored it. The server
   * stores a failed turn's outcome before it answers with the error, so the
   * page shows that, as a reload does, not its own view of the failed
   * request. A reconnect the server refused (an ended session, lost access)
   * keeps what the page shows: reading the thread is refused for the same
   * reason.
   */
  const reportError = (error: Error): void => {
    onError(error);
    setSnapshot({ error });
    if (!(ChatReconnectError.is(error) && error.code === "refused")) {
      reloadThread();
    }
  };
  const captureRuntimeError = (error: unknown): Error => {
    const normalized = withRunErrorDetails(toError(error));
    // Interrupt submission reports the same transport failure again after
    // the SDK has reduced it to a generic interrupt error. Keep its typed cause.
    if (
      snapshot.error !== undefined &&
      keepsShownChatError(snapshot.error, normalized)
    ) {
      return snapshot.error;
    }
    if (snapshot.error !== normalized) {
      reportError(normalized);
    }
    return normalized;
  };

  const enqueueToolResult = async <T>(
    operation: () => Promise<T>,
  ): Promise<T> => {
    const queued = toolResultQueue.then(operation);
    toolResultQueue = Promise.allSettled([queued]).then(() => undefined);
    return await queued;
  };

  const questionAnswers = createQuestionAnswers({
    isAsked: (questionId) => asksQuestion(snapshot, questionId),
    show: (answers) => {
      setSnapshot({ questionAnswers: answers });
    },
  });

  const heldAnswers = new Set<HeldAnswer>();
  /** Ends held answers that did not go. Only the request that took one says
   *  that it went (`takeHeldAnswers`). */
  const settleHeldAnswers = (
    answers: Iterable<HeldAnswer>,
    delivery: UntakenAnswerDelivery,
  ): void => {
    for (const answer of answers) {
      heldAnswers.delete(answer);
      answer.settle(delivery);
    }
  };
  /**
   * Follows the messages shown: an answer lives as long as its question. A
   * held one whose question left them (a rewind, another turn) closes, so its
   * words go back to the member, and a settled one is forgotten.
   */
  const dropGoneAnswers = (): void => {
    settleHeldAnswers(
      [...heldAnswers].filter(
        ({ questionId }) => !asksQuestion(snapshot, questionId),
      ),
      "closed",
    );
    questionAnswers.dropGone();
  };
  /** Closes the held answers whose turn no longer waits for them: a message
   *  superseded it, it was stopped or it goes on elsewhere, so nothing will
   *  send them. */
  const closeSupersededAnswers = (
    state: ChatInterruptState<ChatClientTools>,
  ): void => {
    if (heldAnswers.size === 0 || state.resuming) {
      return;
    }
    const waitingRunId = client.getResumeState()?.runId ?? null;
    settleHeldAnswers(
      [...heldAnswers].filter(
        ({ interruptedRunId }) =>
          isStoppedTurn() ||
          (interruptedRunId !== null && interruptedRunId !== waitingRunId),
      ),
      "closed",
    );
    // A turn read again asks anew: the client no longer has the answer.
    settleHeldAnswers(
      [...heldAnswers].filter(({ questionId }) =>
        state.interrupts.some(
          ({ id, interruptId, status }) =>
            status === "pending" &&
            (id === questionId || interruptId === questionId),
        ),
      ),
      "not_sent",
    );
  };

  type PendingInterruptResolution = {
    apply: () => void;
    reject: (error: Error) => void;
    resolve: () => void;
  };
  type InterruptErrors = ChatInterruptState<ChatClientTools>["interruptErrors"];
  type InterruptSubmissionWaiter = {
    /** The errors of earlier submissions, which TanStack goes on listing
     *  after the member answers again. */
    earlierErrors: ReadonlySet<InterruptErrors[number]>;
    resolutions: PendingInterruptResolution[];
    sawResuming: boolean;
  };
  let interruptSubmissionWaiter: InterruptSubmissionWaiter | undefined;
  let interruptResolutionFlushScheduled = false;
  const pendingInterruptResolutions: PendingInterruptResolution[] = [];
  /**
   * The error the page's latest request ended with, until the next one starts:
   * also one the page shows nothing of, unlike `snapshot.error`. TanStack
   * reduces a continuation that failed to a bare `transport` message, so the
   * answers waiting on it are rejected with this error instead.
   */
  let requestFailure: Error | undefined;
  const interruptSubmissionFailure = (
    submissionError: InterruptSubmissionError,
  ): Error =>
    submissionError.source === "transport" && requestFailure !== undefined
      ? requestFailure
      : new ChatInterruptSubmissionError({
          cause: submissionError,
          message: submissionError.message,
          reason: submissionError.code,
        });
  const observeInterruptSubmission = (
    state: ChatInterruptState<ChatClientTools>,
  ): void => {
    const waiter = interruptSubmissionWaiter;
    if (waiter === undefined) {
      return;
    }
    if (state.resuming) {
      if (!waiter.sawResuming) {
        waiter.sawResuming = true;
        // A submission can fail before it posts anything; the error of an
        // earlier request must not answer for it.
        requestFailure = undefined;
      }
      return;
    }
    const errors = [
      ...state.interruptErrors.filter(
        (error) => !waiter.earlierErrors.has(error),
      ),
      ...state.interrupts.flatMap((interrupt) => interrupt.errors),
    ];
    const firstError = errors.at(0);
    if (firstError !== undefined) {
      interruptSubmissionWaiter = undefined;
      const error = interruptSubmissionFailure(firstError);
      for (const resolution of waiter.resolutions) {
        resolution.reject(error);
      }
      return;
    }
    // Answers conclude once their submission ran, or once nothing is left to
    // submit: the interrupts were withdrawn before the batch was complete, by
    // a message that superseded them (`supersedePendingInterrupts`) or by the
    // run ending elsewhere. TanStack publishes that as an empty, idle state
    // with no error. So a conclusion never says that an answer went: only the
    // request that took it does (`takeHeldAnswers`).
    if (waiter.sawResuming || state.interrupts.length === 0) {
      interruptSubmissionWaiter = undefined;
      for (const resolution of waiter.resolutions) {
        resolution.resolve();
      }
    }
  };

  /**
   * The held answers a request takes to the server. `settle` tells them what
   * became of it: how it failed, or `null` once it was accepted.
   */
  const takeHeldAnswers = (
    method: string | undefined,
  ): { settle: (failure: FailedChatPost | null) => void } => {
    if (method === "GET") {
      return { settle: () => undefined };
    }
    // A continuation takes the answers its message holds, never one of
    // another message; a message of the member's own replaces the turn that
    // waited for them all.
    const posted = toPersistedChatMessages(client.getMessages()).at(-1);
    if (posted?.role !== "assistant") {
      const superseded = [...heldAnswers];
      return {
        settle: (failure) => {
          if (failure === null) {
            // The member's own message starts a turn where it was sent to.
            turnRunTarget = postedRun.runTarget;
            loadedTurn = null;
            const kept = threadRunTargetToStore({
              requested: postedRun.requested,
              resumed: false,
              thread: threadRunTarget.read(),
            });
            if (kept !== null) {
              threadRunTarget.keep(kept);
            }
          }
          // The client withdrew their questions for the message, so nothing
          // sends them any more, whether it was accepted or not.
          settleHeldAnswers(
            superseded,
            failure === null ? "closed" : "not_sent",
          );
        },
      };
    }
    const carried = [...heldAnswers].filter(({ isCarriedBy }) =>
      isCarriedBy(posted),
    );
    for (const answer of carried) {
      answer.stage = "posted";
      answer.progress("sending");
    }
    return {
      settle: (failure) => {
        // The ceiling is below what this page read, if it read one. The turn
        // drops to a level every organization allows, so its next answer is
        // taken; kept outside this runtime, which the reload can replace.
        const turnMessageId = browserTurnId(snapshot.messages);
        if (
          turnMessageId !== null &&
          hasChatErrorCode(
            failure?.error,
            CHAT_LOCAL_RUN_REFUSAL.approvalsAboveLimit,
          )
        ) {
          recordBrowserTurnLevel(
            key.threadId,
            turnMessageId,
            answerRunTarget({
              turn: turnRunTarget,
              lastSent:
                browserTurnLevel(key.threadId, turnMessageId) ?? undefined,
            }).approvals,
          );
        }
        // Answers the server keeps come back as a response, also of a turn
        // that failed with them (`chat-fetch.ts`); every failure put them back.
        if (failure === null) {
          for (const answer of carried) {
            heldAnswers.delete(answer);
            answer.settle("sent");
          }
          return;
        }
        const { delivery } = failure;
        if (activeToolResultOperation === undefined) {
          settleHeldAnswers(carried, delivery);
          return;
        }
        activeToolResultOperation.unaccepted = { answers: carried, delivery };
        for (const answer of carried) {
          heldAnswers.delete(answer);
        }
      },
    };
  };

  /**
   * The level `response` says the server runs the turn of `posted` at bounds
   * the turn's browser steps, which this page alone decides: another page may
   * have lowered the chat since. It never raises the level it was sent with.
   */
  const keepToServedLevel = (
    { runTarget, turnMessageId }: typeof postedRun,
    response: Response,
  ) => {
    const served = parseTurnLevelHeader(
      response.headers.get(CHAT_RESPONSE_HEADER.turnLevel),
    );
    if (served === null || turnMessageId === undefined) {
      return;
    }
    recordBrowserTurnLevel(
      key.threadId,
      turnMessageId,
      approvalModeWithin({
        mode:
          browserTurnLevel(key.threadId, turnMessageId) ?? runTarget.approvals,
        ceiling: served,
      }),
    );
  };

  type AcceptedTurn = {
    answer: Exclude<ChatPostAnswer, { type: "failed" }>;
    command: typeof postedCommand;
    posted: typeof postedRun | undefined;
  };

  /**
   * The server took the request: this page follows the turn it names, and
   * reads the turn's response.
   */
  const followAcceptedTurn = ({
    answer,
    command,
    posted,
  }: AcceptedTurn): Response => {
    let response: Response;
    if (answer.type === "replayed") {
      // An earlier attempt of this command was accepted and its response
      // lost: its turn is this request's. The page follows it in the thread
      // as stored, which rejoins the turn while it runs, as after a stream
      // whose run log is gone.
      response = finishedChatRunResponse(
        command?.runId ?? panic("Only a command is replayed"),
      );
      setSnapshot({ turnAbandoned: true });
      reloadThread();
    } else {
      ({ response } = answer);
      if (posted !== undefined) {
        keepToServedLevel(posted, response);
      }
    }
    const servedTurnId =
      answer.type === "replayed"
        ? answer.turnId
        : response.headers.get(CHAT_RESPONSE_HEADER.turnId);
    if (servedTurnId !== null) {
      turnId = toSafeId<"chatTurn">(servedTurnId);
      if (stopBeforeHeaders === "requested") {
        stopBeforeHeaders = "none";
        stoppedTurnId = turnId;
        setSnapshot({
          stop: { status: "pending", turnId },
          turnAbandoned: true,
        });
        detached(settleStop(turnId), "chat-runtime.stop-before-headers");
      }
    }
    return response;
  };

  const turnObservingFetchClient = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      // A send waiting to hear whether its turn was accepted hears it from
      // the next request the page posts; a rejoin replays with GET.
      const acceptance =
        init?.method === "GET" ? undefined : awaitedSendAcceptance;
      if (acceptance !== undefined) {
        awaitedSendAcceptance = undefined;
      }
      const command = init?.method === "GET" ? undefined : postedCommand;
      postedCommand = undefined;
      const posted = init?.method === "GET" ? undefined : postedRun;
      const heldByRequest = takeHeldAnswers(init?.method);
      const sender = storageOwner();
      const answer =
        command === undefined
          ? await postChatRequest(input, init)
          : await commands.post(command, input, init);
      requestAnswered.resolve(undefined);
      if (init?.method !== "GET" && answer.type !== "failed") {
        chatAcceptedByServer(key.threadId, sender);
      }
      heldByRequest.settle(answer.type === "failed" ? answer : null);
      if (answer.type === "failed") {
        if (
          init?.method === "GET" &&
          APIError.is(answer.error) &&
          isPageRefusal(answer.error)
        ) {
          return await Promise.reject(
            new ChatReconnectError({
              code: "refused",
              cause: answer.error,
              message: answer.error.message,
            }),
          );
        }
        acceptance?.resolve({
          status: "failed",
          error: answer.error,
          undelivered: answer.delivery,
        });
        const error =
          acceptance === undefined
            ? answer.error
            : new DraftSendFailure({
                cause: answer.error,
                delivery: answer.delivery,
                message: answer.error.message,
              });
        return readQueryResult(Result.err(error));
      }
      if (answer.type !== "replayed" && answer.response.status === 202) {
        acceptance?.resolve({ status: "queued" });
        return finishedChatRunResponse(command?.runId ?? createUuid());
      }
      acceptance?.resolve({ status: "accepted" });
      return followAcceptedTurn({ answer, command, posted });
    },
    { preconnect: () => undefined },
  ) satisfies typeof globalThis.fetch;
  const turnUrl = (action: "resume" | "join") => {
    if (turnId === null) {
      return panic("Cannot rejoin a chat before the server names its turn");
    }
    const url = new URL(
      apiUrl(`/chat/threads/${key.threadId}/turns/${turnId}/${action}`),
    );
    if (key.scope === "workspace") {
      url.searchParams.set("workspaceId", key.workspaceId);
    }
    return url.toString();
  };
  const loadedResume = v.safeParse(
    chatResumeSnapshotSchema,
    initialMessages.at(-1)?.metadata?.resumeSnapshot,
  );
  const { connection: upstreamConnection, persistence } =
    createDurableChatTransport({
      initialMessages,
      initialTurn:
        loadedResume.success &&
        (loadedResume.output.pendingInterrupts?.length ?? 0) > 0
          ? { type: "parked", runId: loadedResume.output.resumeState.runId }
          : {
              // A turn parked by a release without native resume state is
              // already whole on the loaded page; reloading cannot change it.
              type:
                activeTurnId === null || isTurnParkedForMember(initialMessages)
                  ? "settled"
                  : "active",
            },
      threadId: key.threadId,
      sendUrl: getChatApiPath(),
      joinUrl: () => turnUrl("join"),
      fetchClient: turnObservingFetchClient,
      onReconnectChange: (reconnecting) => {
        setSnapshot({ reconnecting });
      },
      onError: (error) => {
        captureRuntimeError(error);
      },
      onTranscript: () => {
        setSnapshot({ turnAbandoned: true });
        reloadThread();
      },
      // The SDK adapter consumes Promise rejections; shared transport catches
      // typed probe failures with Result and surfaces them through onError.
      probe: async (signal) => {
        if (turnId === null) {
          const resume: unknown =
            initialMessages.at(-1)?.metadata?.resumeSnapshot;
          if (resume === undefined) {
            return { type: "transcript", turnId: "" };
          }
          const parsed = v.safeParse(chatResumeSnapshotSchema, resume);
          if (!parsed.success) {
            return await Promise.reject(
              new ChatReconnectError({
                code: "invalid-response",
                message: "Invalid chat resume state.",
              }),
            );
          }
          return {
            type: "transcript",
            turnId: "",
            resumeSnapshot: parsed.output,
          };
        }
        const response = await sessionFetch(turnUrl("resume"), {
          ...(signal === undefined || signal === null ? {} : { signal }),
          timeout: { type: "headers", ms: CHAT_RESUME_PROBE_TIMEOUT_MS },
        });
        if (!response.ok) {
          if (response.status === 404) {
            return { type: "transcript", turnId };
          }
          const cause =
            response.status === 401 ||
            response.status === 403 ||
            response.status === 412
              ? await chatResponseError(response)
              : null;
          return await Promise.reject(
            new ChatReconnectError({
              // The server's refusal stays the cause, so the page tells an
              // ended session (sign in again) from lost access.
              ...(cause && (response.status !== 412 || isPageRefusal(cause))
                ? {
                    code: "refused" as const,
                    cause,
                  }
                : {}),
              message: `Chat resume probe failed (${response.status}).`,
            }),
          );
        }
        const data = await readBodyJsonWithIdleDeadline(response, {
          idleMs: CHAT_RESUME_PROBE_TIMEOUT_MS,
          ...(signal === undefined || signal === null ? {} : { signal }),
        });
        const parsed = v.safeParse(chatTurnResumeProbeSchema, data);
        if (!parsed.success) {
          return await Promise.reject(
            new ChatReconnectError({
              code: "invalid-response",
              message: "Invalid chat resume state.",
            }),
          );
        }
        return parsed.output;
      },
    });
  const connection = {
    joinRun: (runId, signal) =>
      keepPostedMessagesInSnapshots(
        snapshot.messages,
        runFailures.observe(
          upstreamConnection.joinRun(runId, signal),
          currentRun,
        ),
      ),
    connect: (messages, data, abortSignal, runContext) => {
      if (!messages.every(isChatUiMessage)) {
        return panic("Stella chat connection received model messages");
      }
      // The run begins before it connects (`onLoadingChange`), and a message
      // held for the desktop connects later.
      const run = currentRun;
      providerDiagnostic = undefined;
      localRunLimitResetsAt = null;
      localRunHarness = null;
      // The page's own request extends what it shows; only a rejoin replays
      // a turn from its start. Its closing snapshot states the answer as
      // the stream words it, which the stored copy need not match.
      replayFloor = undefined;
      if (!isBrowserExtensionBridgeMounted()) {
        getAnalytics().captureError(
          new BrowserBridgeUnmountedError({
            message:
              "Chat sent without the browser extension bridge mounted; the browser tool is unavailable for this turn",
          }),
          {
            fingerprintKey: "chatRuntime:browserBridgeUnmounted",
            scope: {
              type: "handler",
              handlerId: "chatRuntime:browserBridgeUnmounted",
            },
          },
        );
      }
      const turnMessageId = messages.findLast(
        ({ role }) => role === "user",
      )?.id;
      const shownMessages = toPersistedChatMessages(messages);
      const prepared = Result.try({
        try: () => {
          const continuation = normalizeChatContinuationRequestBody(data);
          return buildSendRequestBody({
            context: readContext(
              sentTurnKindOf({
                message: shownMessages.at(-1) ?? panic("Missing chat message"),
                requestBody: continuation,
                run: runContext,
              }) === "resumed"
                ? "continuation"
                : "new-turn",
            ),
            key,
            messages: shownMessages,
            run: runContext,
            requestBody: continuation,
            answers: {
              turn: turnRunTarget,
              lastSent:
                turnMessageId === undefined
                  ? undefined
                  : (browserTurnLevel(key.threadId, turnMessageId) ??
                    undefined),
              ceiling: approvalCeiling.read(),
            },
          });
        },
        catch: (cause) =>
          new ChatRequestError({
            kind: "preparation_failed",
            message: "Chat request could not be prepared",
            cause,
          }),
      }).andThen((request): Result<ChatSendRequest, ChatRequestError> => {
        // Asked before the page rewound (`answerAgainHold`), and again for
        // the place the request was built with.
        const hold =
          request.answerAgain === undefined
            ? null
            : answerAgainHoldAt(request.runTarget, isCoworked());
        return hold === null ? Result.ok(request) : Result.err(hold);
      });
      const requestBody = readQueryResult(prepared);
      // The turn's browser steps run at the level it was last sent with: the
      // member's message sets it, an answer only lowers it. Only a consult
      // names no target. It counts as Ask at most: the page may not have read
      // the thread's latest level, and asking once more than the server's rule
      // needs is safe.
      postedRun = {
        requested: requestBody.runTarget,
        runTarget:
          requestBody.runTarget ??
          chatCloudRunTarget(
            approvalModeWithin({
              mode: threadRunTarget.read().approvals,
              ceiling: DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
            }),
          ),
        turnMessageId,
      };
      if (turnMessageId !== undefined) {
        recordBrowserTurnLevel(
          key.threadId,
          turnMessageId,
          postedRun.runTarget.approvals,
        );
      }
      const send = () => {
        postedCommand =
          requestBody.turnIntent === undefined
            ? {
                ...chatCommandOf(
                  shownMessages.at(-1) ?? panic("Missing chat message"),
                  requestBody,
                ),
                runId: runContext.runId,
              }
            : undefined;
        return observeChatProviderDiagnostic(
          keepPostedMessagesInSnapshots(
            messages,
            runFailures.observe(
              upstreamConnection.connect(
                // The envelope names only the message this request posts: the
                // server reads the thread's history from its own store and
                // checks just that the envelope carries the posted message, so
                // a long thread is never uploaded again with every send
                // (`chat-runtime-send-budget.test.ts`).
                messages.slice(-1),
                requestBody,
                abortSignal,
                {
                  ...runContext,
                  // The API owns tool schemas and derives browser availability
                  // from browserExtension. Keep local executors registered
                  // without uploading their schemas on every send and
                  // continuation.
                  clientTools: [],
                },
              ),
              run,
            ),
          ),
          {
            scope: {
              type: "handler",
              handlerId: `chat-provider-diagnostic.${key.scope}.${getChatRuntimeContextKind(readContext("continuation"))}`,
            },
            onDiagnostic: (diagnostic) => {
              providerDiagnostic = diagnostic;
            },
            onLocalRunLimit: (resetsAt) => {
              localRunLimitResetsAt = resetsAt;
            },
            onLocalRunHarness: (harness) => {
              localRunHarness = harness;
            },
          },
        );
      };
      // A new message for the member's computer while stella desktop opens
      // (the member's own send or Run on pick started it) waits for the
      // launch, shown as such, and goes out once it ends. A continuation of
      // a turn the server already accepted (`turnId` names it) is never
      // held: that turn owns its wait for the computer, and Stop must reach
      // it through the server.
      const launching =
        turnId === null && requestBody.runTarget?.kind === "local"
          ? (getDesktopLaunch().pending()?.outcome ?? null)
          : null;
      if (launching === null) {
        return send();
      }
      const hold = new AbortController();
      desktopHold = hold;
      return heldForDesktop({
        outcome: launching,
        signal:
          abortSignal === undefined
            ? hold.signal
            : AbortSignal.any([abortSignal, hold.signal]),
        onHold: (held) => {
          if (!held && desktopHold === hold) {
            desktopHold = null;
          }
          setSnapshot({ computerWait: held ? OPENING_DESKTOP_WAIT : null });
        },
        send,
      });
    },
  } satisfies ConnectConnectionAdapter;

  // The extension budgets browser commands per chat turn, named by its
  // persisted user message, so a runtime rebuilt mid-turn charges the same
  // turn.
  const browserTool = createBrowserExtensionTool({
    levelFor: browserGate.levelFor,
    threadId: key.threadId,
    turnIdFor: (toolCallId) => browserTurnId(snapshot.messages, toolCallId),
  });

  // The SDK rejoins a persisted in-flight run only while a view tails it, and
  // drops a resume that lands earlier. Read server truth once one is attached.
  const viewerAttached = Promise.withResolvers<undefined>();
  /**
   * The client's mount read of server truth, the only path that rejoins a
   * turn this page did not start. TanStack drops the read, resume included,
   * when the client's message list changes while it is pending. So until it
   * settles, the page's own message writes stay in the snapshot
   * (`showMessages`), and the read hands TanStack the messages shown then.
   */
  let mountRead: "pending" | "settled" = "pending";
  let mountReadHeldMessages = false;
  /** The read found a run with nothing to answer: TanStack rejoins it. */
  let mountReadFoundRun = false;
  const attachedPersistence = {
    ...persistence,
    getItem: async (threadId: string) => {
      await viewerAttached.promise;
      const state = await persistence.getItem(threadId);
      if (state === undefined) {
        return undefined;
      }
      const resume: { pendingInterrupts?: readonly unknown[] } | undefined =
        state.resume;
      mountReadFoundRun =
        resume !== undefined && (resume.pendingInterrupts?.length ?? 0) === 0;
      return withCurrentChatMessages(state, () => heldMessages);
    },
  } satisfies typeof persistence;

  /**
   * The mount read has settled: TanStack applied it, dropped it, or a request
   * took the client over first. A request owns the turn from here. Otherwise
   * the client takes the messages the page held back, and a run the read
   * found but nothing rejoined (the last view left meanwhile) is reloaded
   * from the server instead of staying "reconnecting".
   */
  const settleMountRead = (): void => {
    if (mountRead === "settled") {
      return;
    }
    mountRead = "settled";
    const heldBack = mountReadHeldMessages;
    mountReadHeldMessages = false;
    if (client.getIsLoading()) {
      return;
    }
    if (heldBack) {
      client.setMessagesManually(heldMessages);
    }
    if (mountReadFoundRun) {
      setSnapshot({ reconnecting: false, turnAbandoned: true });
      reloadThread();
    }
  };

  const client = new ChatClient<ChatClientTools, unknown, readonly []>({
    threadId: key.threadId,
    initialMessages,
    persistence: attachedPersistence,
    connection,
    onError: (error) => {
      const normalized = withRunErrorDetails(normalizeChatStreamError(error));
      const shownStays = keepsShownChatError(snapshot.error, normalized);
      if (!settledTurnRefused) {
        requestFailure = shownStays ? snapshot.error : normalized;
      }
      // A request of a turn the user stopped fails as the stop's own effect
      // (a result the server no longer owns, a request closed): the server
      // decides how the turn ends, and the page reloads that.
      if (isStoppedTurn()) {
        return;
      }
      // The same holds for a turn the server settled on its own: a
      // continuation posted after it ended is refused as not owned, and the
      // page shows what the server stored instead of reporting a failure.
      if (isSettledTurnRefusal(error)) {
        if (activeToolResultOperation !== undefined) {
          activeToolResultOperation.rejection = error;
        }
        if (!settledTurnRefused) {
          settledTurnRefused = true;
          reloadThread();
        }
        return;
      }
      if (settledTurnRefused) {
        return;
      }
      if (
        activeToolResultOperation !== undefined &&
        isRejectedChatContinuation(error)
      ) {
        activeToolResultOperation.rejection = error;
      }
      if (shownStays) {
        return;
      }
      reportError(normalized);
    },
    onErrorChange: (error) => {
      // The SDK can replay a transport failure as a generic RUN_ERROR after
      // reporting its typed cause. A new request clears the error first.
      if (error === undefined) {
        settledTurnRefused = false;
        requestFailure = undefined;
      } else if (settledTurnRefused) {
        return;
      }
      if (
        error !== undefined &&
        keepsShownChatError(snapshot.error, withRunErrorDetails(error))
      ) {
        return;
      }
      if (
        error === undefined ||
        (!isStoppedTurn() && !isSettledTurnRefusal(error))
      ) {
        setSnapshot({
          error: error === undefined ? undefined : withRunErrorDetails(error),
        });
      }
    },
    onFinish: () => {
      replayFloor = undefined;
      onFinish();
    },
    onHydratingChange: (hydrating) => {
      if (!hydrating) {
        settleMountRead();
      }
    },
    onInterruptStateChange: (state) => {
      observeInterruptSubmission(state);
      closeSupersededAnswers(state);
    },
    onCustomEvent: (name, value) => {
      if (name === CHAT_LOCAL_RUN_STEER_EVENT) {
        // A malformed or unknown one settles nothing; the turn's end does.
        const steer = v.safeParse(chatLocalRunSteerEventSchema, value);
        if (steer.success) {
          settleSteer(steer.output.inputId, steerOutcomeOfEvent(steer.output));
        }
        return;
      }
      if (name === CHAT_TURN_STEERING_EVENT) {
        // Unreadable, the turn keeps what it was told: a message then waits.
        const steering = v.safeParse(chatTurnSteeringEventSchema, value);
        if (steering.success) {
          setSnapshot({ turnSteering: steering.output.steering });
        }
        return;
      }
      if (name === CHAT_LOCAL_RUN_DOCUMENT_CALL_EVENT) {
        announceRunDocumentCall(key.threadId, value);
        return;
      }
      if (name !== CHAT_LOCAL_RUN_COMPUTER_EVENT) {
        return;
      }
      const parsed = v.safeParse(chatLocalRunComputerEventSchema, value);
      if (!parsed.success) {
        getAnalytics().captureError(
          new ClientOperationError({
            action: "chat.localRunComputerEvent",
            message: "A local run sent a computer status the page cannot read",
          }),
          {
            fingerprintKey: "chatRuntime:localRunComputerEvent",
            scope: {
              type: "handler",
              handlerId: "chatRuntime:localRunComputerEvent",
            },
          },
        );
        return;
      }
      setSnapshot({
        computerWait:
          parsed.output.status === "connected" ? null : parsed.output,
      });
    },
    onLoadingChange: (isLoading) => {
      if (isLoading) {
        currentRun = Symbol("chat-run");
        requestAnswered = Promise.withResolvers<undefined>();
        onTurnActivity?.();
      } else {
        // The server closes the open calls of a failed run. The read the
        // failure began shows them closed, so no wait here outranks it. How
        // a stopped turn ends is the server's to say.
        const readDecides = runFailures.currentRunFailed() && !isStoppedTurn();
        if (
          snapshot.isLoading &&
          !readDecides &&
          openMemberWaitKeys(snapshot).length > 0
        ) {
          onMemberWait?.();
        }
        requestAnswered.resolve(undefined);
        settleOpenSteers();
      }
      setSnapshot({
        isLoading,
        // A wait belongs to the request that reported it.
        computerWait: null,
        ...(!isLoading ? { reconnecting: false, turnSentAt: null } : {}),
        ...(isLoading && stopBeforeHeaders === "none" && !isStoppedTurn()
          ? { turnAbandoned: false }
          : {}),
      });
    },
    onMessagesChange: (messages) => {
      if (takesCardOut) {
        return;
      }
      // Not on the client's own first read, which changes nothing shown: no
      // turn is running then.
      if (snapshot.isLoading) {
        onTurnActivity?.();
      }
      const persisted = toPersistedChatMessages(messages);
      const shown =
        replayFloor === undefined
          ? persisted
          : keepShownRejoinMessages(
              replayFloor,
              persisted,
              replayFloor === stored ? initialMessages : replayFloor,
            );
      // A local run's question waits beside its running turn; the answer's
      // own metadata says which, as the stream restates it.
      const localRunQuestion = pendingLocalRunQuestionOf(
        shown.at(-1)?.metadata,
      );
      heldMessages = shown;
      snapshot = withRunHeard({
        ...snapshot,
        messages: shown,
        ...(isSameLocalRunQuestionPause(
          snapshot.localRunQuestion,
          localRunQuestion,
        )
          ? {}
          : { localRunQuestion }),
      });
      observeTurnTimings(snapshot.messages, performance.now());
      sendTiming.messagesChanged(snapshot.messages);
      emitMessagesChange();
      dropGoneAnswers();
    },
    onSessionGeneratingChange: (sessionGenerating) =>
      setSnapshot({ sessionGenerating }),
    onStatusChange: (status) => {
      sendTiming.statusChanged(status);
      setSnapshot({ status });
    },
    tools: [browserTool.tool],
  });

  /** Replace the shown messages; the one writer of the client's list. */
  const showMessages = (messages: PersistedChatMessage[]): void => {
    if (mountRead === "pending") {
      mountReadHeldMessages = true;
    } else {
      client.setMessagesManually(messages);
    }
    heldMessages = messages;
    setSnapshot({ messages: toPersistedChatMessages(messages) });
    dropGoneAnswers();
  };

  /**
   * Wait for the page's request to end before answering a card or an
   * approval. The server sends a run's RUN_FINISHED, which carries the
   * interrupt an answer resolves, only once it has stored the turn, so the
   * card can be answered before the page knows that interrupt. TanStack
   * applies such an answer to the message, finds nothing to resolve, and then
   * hydrates the interrupt as pending: the card reads answered and the turn
   * never continues. Once the request has ended the interrupt is known.
   * Resolves false when the user stopped the turn meanwhile: its answers
   * never leave the page. A request closed by `client.stop()` needs no check
   * here; TanStack drops an answer to the stream it stopped.
   */
  const awaitRequestEnd = async (): Promise<boolean> => {
    if (!snapshot.isLoading) {
      return true;
    }
    await new Promise<void>((resolve) => {
      const listener = () => {
        if (!snapshot.isLoading) {
          listeners.delete(listener);
          resolve();
        }
      };
      listeners.add(listener);
    });
    return !isStoppedTurn();
  };

  const withBody = async <T>(
    options: ChatSendMessageOptions | undefined,
    action: () => Promise<T>,
  ) => {
    if (options?.body !== undefined) {
      client.updateOptions({ forwardedProps: options.body });
    }

    try {
      return await action();
    } finally {
      if (options?.body !== undefined) {
        client.updateOptions({ forwardedProps: {} });
      }
    }
  };

  const flushInterruptResolutions = (): void => {
    interruptResolutionFlushScheduled = false;
    const resolutions = pendingInterruptResolutions.splice(0);
    if (resolutions.length === 0) {
      return;
    }
    let waiter = interruptSubmissionWaiter;
    if (waiter?.sawResuming) {
      const error = new ChatInterruptSubmissionError({
        message: "Native interrupt submission is already active",
        reason: INTERRUPT_SUBMISSION_ALREADY_ACTIVE,
      });
      for (const resolution of resolutions) {
        resolution.reject(error);
      }
      return;
    }

    if (waiter === undefined) {
      waiter = {
        earlierErrors: new Set(client.getInterruptState().interruptErrors),
        resolutions: [],
        sawResuming: false,
      };
      interruptSubmissionWaiter = waiter;
    }
    pushEach(waiter.resolutions, resolutions);
    try {
      for (const resolution of resolutions) {
        resolution.apply();
        if (interruptSubmissionWaiter !== waiter) {
          return;
        }
      }
      observeInterruptSubmission(client.getInterruptState());
    } catch (error) {
      if (interruptSubmissionWaiter === waiter) {
        interruptSubmissionWaiter = undefined;
      }
      const normalized = toError(error);
      for (const resolution of waiter.resolutions) {
        resolution.reject(normalized);
      }
    }
  };

  /** Settles once the interrupt submission now running has ended, rejecting
   *  with its error; joins the answers already waiting on it. */
  const awaitInterruptSubmission = async (): Promise<void> =>
    await new Promise((resolve, reject) => {
      const waiter = interruptSubmissionWaiter ?? {
        earlierErrors: new Set(client.getInterruptState().interruptErrors),
        resolutions: [],
        sawResuming: true,
      };
      waiter.sawResuming = true;
      waiter.resolutions.push({ apply: () => undefined, reject, resolve });
      interruptSubmissionWaiter = waiter;
      observeInterruptSubmission(client.getInterruptState());
    });

  const resolveNativeInterrupt = async (
    resolveInterrupt: () => void,
  ): Promise<void> =>
    await new Promise((resolve, reject) => {
      pendingInterruptResolutions.push({
        apply: resolveInterrupt,
        reject,
        resolve,
      });
      if (!interruptResolutionFlushScheduled) {
        interruptResolutionFlushScheduled = true;
        queueMicrotask(flushInterruptResolutions);
      }
    });

  // TanStack refuses a normal send while its interrupt manager still owns the
  // turn ("cannot send normal input while pending interrupts exist"). The
  // server has the reverse contract: a new message supersedes the awaited
  // interaction, and accepting the turn cancels it
  // (`insertChatTurnAcceptanceOnTx`). Drop the local interrupt state first so
  // a user who ignores an approval or a card can keep typing. `stop()` is the
  // only public reset of that state; with no request in flight its other
  // effects are no-ops. A request in flight is a resume being submitted, so
  // leave it alone: TanStack refuses the send, `ChatMessageStartError` keeps
  // its "busy, retry" meaning, and the send queue retries after the turn.
  // A send that fails after the reset is the turn's error like any other:
  // `onError` refreshes the thread from the server, whose transcript still
  // ends on the awaited call if the message was never accepted, and the
  // rebuilt runtime answers it through the reload path in
  // `answerToolApproval`.
  const supersedePendingInterrupts = (): void => {
    if (client.getResumeState() === null) {
      return;
    }
    if (snapshot.isLoading || isChatClientRequestActive(snapshot.status)) {
      return;
    }
    client.stop();
  };

  /** Tails the client first, so a persisted resume read after it rejoins. */
  const attachClient = () => {
    client.attach();
    viewerAttached.resolve(undefined);
  };

  type ChatClientSendStart =
    | ChatRouteHandoffStart
    | {
        status: "not_started";
        /** Why: a busy client, or a send that failed while it was prepared. */
        reason: Promise<ChatMessageStartError | ChatRequestError>;
      };

  type StartClientSendOptions = {
    message: ChatUserMessageInput;
    options: ChatSendMessageOptions | undefined;
    /** Hears whether the server took the turn this send posts. */
    acceptance?: PromiseWithResolvers<ChatSendAcceptance> | undefined;
  };

  const startClientSend = ({
    acceptance,
    message,
    options,
  }: StartClientSendOptions): ChatClientSendStart => {
    attachClient();
    supersedePendingInterrupts();
    const requestWasActive =
      snapshot.isLoading || isChatClientRequestActive(snapshot.status);
    // TanStack would queue a send made while it is busy and post it later on
    // its own; the session's queue retries a refused send itself, so a busy
    // client refuses it instead of sending it twice.
    const stream = client.sendMessage(message, options?.body, {
      whenBusy: "drop",
    });
    if (!hasUserMessage(snapshot.messages, message.id)) {
      // `awaitedSendAcceptance` stays with the send whose request is still to
      // be posted: this one posts none.
      return {
        status: "not_started",
        // A busy client drops the send without an error, or refuses it while
        // the answers it is submitting still hold the turn.
        reason: Promise.allSettled([stream]).then(([settlement]) => {
          if (settlement.status === "fulfilled") {
            return new ChatMessageStartError(message.id);
          }
          const error: unknown = settlement.reason;
          return requestWasActive
            ? new ChatMessageStartError(message.id, error)
            : new ChatRequestError({
                kind: "preparation_failed",
                message: "Chat client failed before starting the message",
                cause: error,
              });
        }),
      };
    }
    if (acceptance !== undefined) {
      awaitedSendAcceptance = acceptance;
    }
    startTurn();
    sendTiming.started(options?.timingSurface, message.id);
    const delivered = Promise.allSettled([stream]).then(() => undefined);
    clientDelivery = delivered;
    detached(
      (async () => {
        await delivered;
        if (clientDelivery === delivered) {
          clientDelivery = undefined;
        }
      })(),
      "chat-runtime.client-delivery",
    );
    return { messageId: message.id, status: "started", stream };
  };

  /** The busy client's refusal, which is no error of the turn it is busy
   *  with; a send that failed while it was prepared is reported and thrown. */
  const busyRefusalOf = async (
    reason: Promise<ChatMessageStartError | ChatRequestError>,
  ): Promise<ChatMessageStartError> => {
    const error = await reason;
    return isChatMessageStartError(error)
      ? error
      : readQueryResult(Result.err(captureRuntimeError(error)));
  };

  const deliverThreadMessage = async (
    send: StartClientSendOptions,
  ): Promise<Result<void, ChatMessageStartError>> => {
    // A turn reads ready a few ticks before TanStack has finished delivering
    // it; a send in that window would be refused as busy, so it waits for
    // the delivery to end. A request still running is refused as before.
    if (
      clientDelivery !== undefined &&
      !snapshot.isLoading &&
      !isChatClientRequestActive(snapshot.status)
    ) {
      await clientDelivery;
    }
    const started = startClientSend(send);
    if (started.status === "not_started") {
      return Result.err(await busyRefusalOf(started.reason));
    }
    readQueryResult(
      await Result.tryPromise({
        try: async () => await started.stream,
        catch: (cause) => captureRuntimeError(cause),
      }),
    );
    return Result.ok();
  };

  const sendThreadMessage: ChatThreadSendMessage = async (message, options) =>
    readQueryResult(await deliverThreadMessage({ message, options }));

  /**
   * Listen for whether the server takes the turn of one send; call before
   * starting it, and start it with this `acceptance`. The answer comes as soon as the server
   * answered; a send that ends before its request was answered (it never
   * started, or failed while it was prepared) answers from how its
   * `delivery` ended.
   */
  const listenForSendAcceptance = () => {
    const acceptance = Promise.withResolvers<ChatSendAcceptance>();
    const errorBeforeSend = snapshot.error;
    return {
      acceptance,
      answer: async (
        delivery: Promise<Result<void, ChatMessageStartError>>,
      ): Promise<ChatSendAcceptance> =>
        await settleSendAcceptance({ acceptance, delivery, errorBeforeSend }),
    };
  };

  const settleSendAcceptance = async ({
    acceptance,
    delivery,
    errorBeforeSend,
  }: {
    acceptance: PromiseWithResolvers<ChatSendAcceptance>;
    delivery: Promise<Result<void, ChatMessageStartError>>;
    errorBeforeSend: Error | undefined;
  }): Promise<ChatSendAcceptance> => {
    const delivered = Result.tryPromise({
      try: async () => await delivery,
      catch: toError,
    }).then((outcome): ChatSendAcceptance => {
      // Its request takes the acceptance as it goes out.
      const undelivered =
        awaitedSendAcceptance === acceptance ? "not_sent" : "unknown";
      if (Result.isError(outcome)) {
        return { status: "failed", error: outcome.error, undelivered };
      }
      if (Result.isError(outcome.value)) {
        return { status: "not_started", error: outcome.value.error };
      }
      return snapshot.error !== undefined && snapshot.error !== errorBeforeSend
        ? { status: "failed", error: snapshot.error, undelivered }
        : { status: "accepted" };
    });
    const answer = await Promise.race([acceptance.promise, delivered]);
    if (awaitedSendAcceptance === acceptance) {
      awaitedSendAcceptance = undefined;
    }
    if (answer.status === "failed") {
      // A refused request is over only once TanStack has handled it: it puts
      // back the messages it showed before the send, so a caller that shows
      // other messages afterwards must not race that rollback.
      await delivered;
    }
    return answer;
  };

  const sendThreadMessageUntilAccepted: ChatThreadSendUntilAccepted = async (
    message,
    options,
  ) => {
    const { acceptance, answer } = listenForSendAcceptance();
    return await answer(deliverThreadMessage({ acceptance, message, options }));
  };

  const showStoredMessages = (messages: PersistedChatMessage[]): void => {
    commands.stored(shownInChatThread(messages));
    showMessages(messages);
    if (snapshot.error !== undefined) {
      setSnapshot({ error: undefined });
    }
  };

  /**
   * Each approval's answer, by approval id. An approval is answered once: a
   * second answer to it (a click racing its card's automatic answer) joins
   * the first instead of resolving the interrupt again. One that did not go
   * is not kept, so it does not stand in for a later answer to the same id.
   */
  const approvalAnswers = new Map<
    string,
    { approved: boolean; delivery: Promise<ChatAnswerDelivery> }
  >();

  /**
   * Each answer to a request a local run asked, by request id: a request is
   * answered once, and a second answer (a click racing another) joins the
   * first. A failed request is not kept, so the member can answer again.
   */
  const localRunAnswers = new Map<
    string,
    Promise<LocalRunRequestAnswerDelivery>
  >();

  /**
   * Answer a request the run on the member's computer asked, beside its
   * running turn (`answer-request.ts`). The turn's stream says once the run
   * took it; the outcome says when it could not (resolved already, expired,
   * refused), and otherwise whether the request may have reached it.
   */
  const answerLocalRunRequest = async (
    requestId: string,
    answer: ChatLocalRunRequestAnswer,
  ): Promise<LocalRunRequestAnswerDelivery> => {
    const answering = localRunAnswers.get(requestId);
    if (answering !== undefined) {
      return await answering;
    }
    const send = async (): Promise<LocalRunRequestAnswerDelivery> => {
      // A request still on its way has no turn the server runs yet.
      await requestAnswered.promise;
      const answeredTurn = turnId;
      if (answeredTurn === null || isStoppedTurn()) {
        return { type: "not_sent" };
      }
      const sent = await Result.tryPromise(
        async (): Promise<Result<ChatLocalRunRequestAnswerOutcome, APIError>> =>
          await invokeAppOnlyWrite("chat.turns.request.answer", async () => {
            const { data, error } = await api.chat
              .threads({ threadId: toSafeId<"chatThread">(key.threadId) })
              .turns({ turnId: answeredTurn })
              .requests({ requestId })
              .answer.post({ answer });
            return error
              ? Result.err(toAPIError(error))
              : Result.ok(data.outcome);
          }),
      );
      // An answer to a turn the page has left is not this turn's error.
      const failed = (cause: unknown): LocalRunRequestAnswerDelivery => {
        if (turnId === answeredTurn) {
          captureRuntimeError(cause);
        } else {
          getAnalytics().captureError(toError(cause), {
            fingerprintKey: "chatRuntime:localRunAnswer",
            scope: { type: "handler", handlerId: "chatRuntime:localRunAnswer" },
          });
        }
        // Only the outcome the server names says that it does not have the
        // answer: an earlier try of the same may have been taken.
        return { type: "unknown" };
      };
      if (Result.isError(sent)) {
        return failed(sent.error.cause);
      }
      if (Result.isError(sent.value)) {
        return failed(sent.value.error);
      }
      return sent.value.value;
    };
    const answered = send();
    localRunAnswers.set(requestId, answered);
    const outcome = await answered;
    // Not known to be taken, or refused unsent: the member can answer again.
    if (
      outcome.type === "not_sent" ||
      outcome.type === "unknown" ||
      outcome.type === "refused"
    ) {
      localRunAnswers.delete(requestId);
    }
    return outcome;
  };

  /** The last message, while the thread waits on its card `toolCallId`. */
  const awaitedLastMessage = (
    toolCallId: string,
  ): PersistedChatMessage | null => {
    const last = snapshot.messages.at(-1);
    return last !== undefined && awaitsCardAnswer([last], toolCallId)
      ? last
      : null;
  };

  /**
   * Posts `card`, the last message, answered as the start of a turn. TanStack
   * drops a tool result added after a stop as one for the stopped stream, so
   * the message is appended with its answer, as a new one is.
   */
  const postAnswerAgain = async (
    card: PersistedChatMessage,
    { output, toolCallId }: ChatToolResultInput,
  ): Promise<void> => {
    takesCardOut = true;
    try {
      client.setMessagesManually(snapshot.messages.slice(0, -1));
    } finally {
      takesCardOut = false;
    }
    await client.append({
      ...card,
      parts: [
        ...card.parts.map((part) =>
          part.type === "tool-call" && part.id === toolCallId
            ? { ...part, output, state: "complete" as const }
            : part,
        ),
        {
          content: JSON.stringify(output),
          state: "complete",
          toolCallId,
          type: "tool-result",
        },
      ],
    });
  };

  /**
   * Adds a client tool's result and continues the turn with it. `carrier`
   * hears what became of the result once a request took it to the server, or
   * once none will.
   */
  const deliverToolResult = async (
    result: ChatToolResultInput,
    options: ChatSendMessageOptions | undefined,
    carrier: ToolResultCarrier = UNHEARD_CARRIER,
  ): Promise<Result<void, Error>> => {
    if (isStoppedTurn()) {
      carrier.settle("not_sent");
      return Result.ok();
    }
    return await enqueueToolResult(async () => {
      if (!(await awaitRequestEnd())) {
        carrier.settle("not_sent");
        return Result.ok();
      }
      // The thread may have moved on while the answer waited for its place.
      const cardAgain = answersAgain(options)
        ? awaitedLastMessage(result.toolCallId)
        : undefined;
      if (cardAgain === null) {
        carrier.settle("closed");
        return Result.ok();
      }
      // A refused request puts back every answer it carried, also those held
      // from before.
      const [firstHeld] = heldAnswers;
      const messagesBeforeResult =
        firstHeld?.messagesBefore ?? snapshot.messages;
      const errorBeforeResult = snapshot.error;
      const operation: ActiveToolResultOperation = {
        unaccepted: { answers: [], delivery: "not_sent" },
        rejection: undefined,
      };
      activeToolResultOperation = operation;
      const held: HeldAnswer = {
        questionId: result.toolCallId,
        isCarriedBy: (message) => holdsToolResult(message, result.toolCallId),
        stage: "waiting",
        interruptedRunId: client.getResumeState()?.runId ?? null,
        messagesBefore: snapshot.messages,
        ...carrier,
      };
      heldAnswers.add(held);
      const outcome = await Result.tryPromise({
        try: async () =>
          await withBody(options, async () => {
            try {
              const resumingBefore = client.getInterruptState().resuming;
              const continued =
                cardAgain === undefined
                  ? client.addToolResult({
                      tool: result.tool,
                      toolCallId: result.toolCallId,
                      output: result.output,
                      ...(result.state === undefined
                        ? {}
                        : { state: result.state }),
                      ...(result.errorText === undefined
                        ? {}
                        : { errorText: result.errorText }),
                    })
                  : postAnswerAgain(cardAgain, result);
              // A result the turn paused on resolves its interrupt, and
              // TanStack posts the continuation on its own: the call above
              // returns before the server answered it. The result is added
              // once that submission ran, as a continuation the stream posts
              // is, so a refused one fails this call and its caller can add
              // the result again.
              const resumedInterrupt =
                !resumingBefore && client.getInterruptState().resuming;
              await continued;
              const submitted = resumedInterrupt
                ? await Result.tryPromise({
                    try: awaitInterruptSubmission,
                    catch: toError,
                  })
                : Result.ok();
              if (isStoppedTurn()) {
                // The stop ends the turn, and the page reloads how it ended.
                return;
              }
              if (
                operation.rejection !== undefined &&
                isSettledTurnRefusal(operation.rejection)
              ) {
                // The turn had settled: the result was never stored, and the
                // reload shows the turn as the server ended it.
                showMessages(messagesBeforeResult);
                return;
              }
              readQueryResult(submitted);
              if (
                snapshot.error !== undefined &&
                snapshot.error !== errorBeforeResult
              ) {
                throw snapshot.error;
              }
            } catch (error) {
              if (
                operation.rejection !== undefined ||
                isRejectedChatContinuation(error)
              ) {
                // TanStack applies the result optimistically before it sends
                // the continuation. A rejected request must not leave that
                // local result looking durable: generated-document saving
                // uses the completed server message as its authorization
                // proof. A failure after a successful HTTP response is
                // different: the server has already persisted the result, so
                // the optimistic state is true.
                showMessages(messagesBeforeResult);
              }
              throw error;
            }
          }),
        catch: toError,
      });
      if (activeToolResultOperation === operation) {
        activeToolResultOperation = undefined;
      }
      // Told unsent below, so shown unsent, whatever kept the request from
      // the server. A stopped turn's cards come with its reload.
      if (operation.unaccepted.answers.length > 0 && !isStoppedTurn()) {
        showMessages(messagesBeforeResult);
      }
      settleHeldAnswers(
        operation.unaccepted.answers,
        operation.unaccepted.delivery,
      );
      // Held on only while its turn still waits, for another card's answer.
      if (
        heldAnswers.has(held) &&
        (Result.isError(outcome) ||
          isStoppedTurn() ||
          (held.interruptedRunId === null &&
            getAwaitedAssistantMessageId(snapshot.messages) === null))
      ) {
        settleHeldAnswers([held], "not_sent");
      }
      if (heldAnswers.has(held)) {
        held.progress("held");
      }
      return outcome;
    });
  };

  /**
   * Answer the question a local run waits on beside its turn: the answers,
   * or a dismissal the server turns into a stop of the run's turn.
   */
  const answerLocalRunQuestion = async (
    interruptId: string,
    answers: ChatLocalRunQuestionReply["answers"] | null,
  ): Promise<ChatAnswerDelivery> => {
    if (isStoppedTurn()) {
      return questionAnswers.untaken(interruptId, "not_sent");
    }
    // Answered already, and the turn's stream has not closed it yet.
    if (
      !questionAnswers.isOnItsWay(interruptId) &&
      localRunAnswers.has(interruptId)
    ) {
      return questionAnswers.untaken(interruptId, "closed");
    }
    return await questionAnswers.send({
      attempt: "first",
      content: JSON.stringify(answers),
      deliver: async () => await deliverLocalRunAnswer(interruptId, answers),
      given: givenLocalRunAnswer(interruptId, answers),
      questionId: interruptId,
    });
  };

  /** What the page keeps of an answer. One whose questions it does not hold
   *  shows none: nothing says whether a secret is among them. */
  const givenLocalRunAnswer = (
    interruptId: string,
    answers: ChatLocalRunQuestionReply["answers"] | null,
  ): ChatGivenAnswer => {
    if (answers === null) {
      return { type: "dismissal" };
    }
    const asked = snapshot.localRunQuestion;
    return {
      type: "answers",
      answers:
        asked?.interruptId === interruptId
          ? shownLocalRunAnswers(asked.questions, answers)
          : {},
    };
  };

  /** Posts the answer; the request's outcome says who has its words. */
  const deliverLocalRunAnswer = async (
    interruptId: string,
    answers: ChatLocalRunQuestionReply["answers"] | null,
  ): Promise<ChatAnswerDelivery> =>
    localRunDeliveryOf(
      await answerLocalRunRequest(
        interruptId,
        answers === null ? { type: "dismiss" } : { type: "question", answers },
      ),
    );

  const localRunDeliveryOf = (
    outcome: LocalRunRequestAnswerDelivery,
  ): ChatAnswerDelivery => {
    switch (outcome.type) {
      case "answered":
        return "sent";
      // The question stays open for another answer.
      case "not_sent":
      case "unknown":
        return outcome.type;
      case "refused":
        return outcome.reason === "partial_answer_not_taken"
          ? "partial_not_taken"
          : "not_sent";
      case "already_resolved":
      case "expired":
      case "cancelled":
        return "closed";
      default:
        outcome satisfies never;
        return panic("Unhandled local run answer outcome");
    }
  };

  /**
   * Hand `text` to the turn running on the member's computer without
   * stopping it. Resolves once the turn said what became of it (`steered`:
   * its answer holds the message now; `refused`: it still runs and did not
   * take it, as a cloud turn never does), or `unsettled` when no turn of
   * this page runs any more or it ended before saying. A request that
   * failed settles nothing: the turn's stream or its end does.
   */
  const steerLocalTurn = async ({
    inputId,
    run,
    source,
    text,
  }: {
    inputId: string;
    run: ChatRun;
    source: ChatLocalRunSteerSource;
    text: string;
  }): Promise<ChatSteerOutcome> => {
    // A later run is another request, which the steer must not reach.
    if (currentRun !== run) {
      return { type: "refused", reason: "turn_not_running" };
    }
    const running = () =>
      currentRun === run && snapshot.isLoading && !isStoppedTurn();
    if (!running()) {
      return STEER_UNSETTLED;
    }
    const settled = new Promise<ChatSteerOutcome>((resolve) => {
      pendingSteers.set(inputId, resolve);
    });
    // The turn's stream settles the steer, possibly before this request
    // answers, so the caller hears it as soon as the stream says.
    const send = async () => {
      // A request still on its way has no turn the server runs yet: a new
      // turn has no id until then, and a turn resumed after its wait still
      // reads as waiting.
      await requestAnswered.promise;
      const steeredTurn = turnId;
      if (!running() || steeredTurn === null) {
        settleSteer(inputId, STEER_UNSETTLED);
        return;
      }
      const sent = await Result.tryPromise(
        async (): Promise<Result<ChatLocalRunSteerOutcome, APIError>> =>
          await invokeAppOnlyWrite("chat.turns.steer", async () => {
            const { data, error } = await api.chat
              .threads({ threadId: toSafeId<"chatThread">(key.threadId) })
              .turns({ turnId: steeredTurn })
              .steer.post({ inputId, text, source });
            return error
              ? Result.err(toAPIError(error))
              : Result.ok(data.steer);
          }),
      );
      // A failed request may still have queued the input: the turn's stream
      // or its end settles it, never a guess that it was refused.
      if (Result.isError(sent)) {
        captureRuntimeError(sent.error.cause);
        return;
      }
      if (Result.isError(sent.value)) {
        // A 422 is the API refusing the words before anything was handed
        // over: no stream will ever settle it, so it is settled here and the
        // message keeps its place in the queue.
        if (sent.value.error.status === STEER_TEXT_REFUSED_STATUS) {
          settleSteer(inputId, STEER_UNSETTLED);
          return;
        }
        captureRuntimeError(sent.value.error);
        return;
      }
      const outcome = sent.value.value;
      if (outcome.type === "queued") {
        return;
      }
      // Only a turn that still runs is one that refused it.
      settleSteer(
        inputId,
        running()
          ? { type: "refused", reason: outcome.reason }
          : STEER_UNSETTLED,
      );
    };
    detached(send(), "chat-runtime.steer-local-turn");
    return await settled;
  };

  /**
   * Gives a decision to the turn that waits for it. A turn that waits on
   * several sends their answers together, so this one is held until the
   * request that takes it says what became of it, or until none will: a
   * message superseded the turn, it ended elsewhere, or the page left it.
   */
  const deliverApproval = async (
    response: ToolApprovalResponse,
    {
      apply,
      interruptedRunId,
    }: {
      /** Hands the decision to the client; resolves once that concluded. */
      apply: (hold: () => void) => Promise<void>;
      interruptedRunId: string | null;
    },
  ): Promise<ApprovalAnswerOutcome> => {
    const settled = Promise.withResolvers<ApprovalAnswerOutcome>();
    const held: HeldAnswer = {
      questionId: response.id,
      isCarriedBy: (message) => holdsApprovalAnswer(message, response),
      stage: "waiting",
      interruptedRunId,
      messagesBefore: snapshot.messages,
      progress: () => undefined,
      settle: (delivery) => {
        settled.resolve({ delivery });
      },
    };
    /** Resolves with the error the request, or the turn it went on, ended
     *  with. */
    const conclude = async (): Promise<Error | undefined> => {
      const applied = await Result.tryPromise({
        try: async () =>
          await apply(() => {
            heldAnswers.add(held);
          }),
        catch: toError,
      });
      const error = Result.isError(applied) ? applied.error : undefined;
      // Held on only while its turn still waits, for another card's answer.
      const isAwaited =
        error === undefined &&
        interruptedRunId === null &&
        getAwaitedAssistantMessageId(snapshot.messages) !== null;
      if (held.stage === "waiting" && !isAwaited) {
        heldAnswers.delete(held);
        settled.resolve({ delivery: "not_sent", error });
      }
      return error;
    };
    const concluded = conclude();
    const outcome = await settled.promise;
    return held.stage === "posted"
      ? { delivery: outcome.delivery, error: await concluded }
      : outcome;
  };

  const answerToolApproval = async (
    response: ToolApprovalResponse,
    options: ChatSendMessageOptions | undefined,
  ): Promise<ApprovalAnswerOutcome> => {
    // A step a run on the member's computer asks about waits beside the
    // running turn: its answer goes to the run at once, never after the
    // request ends.
    const localRequest = snapshot.messages
      .map(({ metadata }) => pendingLocalRunApprovalOf(metadata, response.id))
      .find((request) => request !== null);
    if (localRequest !== undefined) {
      const outcome = await answerLocalRunRequest(localRequest.requestId, {
        type: "approval",
        decision: localRunDecisionOf(response),
      });
      const delivery = localRunDeliveryOf(outcome);
      return {
        delivery,
        error:
          delivery === "sent" || delivery === "closed"
            ? undefined
            : new ChatRequestError({
                kind: "preparation_failed",
                message: "The answer did not reach the run on the computer",
              }),
      };
    }
    if (!(await awaitRequestEnd())) {
      return { delivery: "closed" };
    }
    const interrupt = client
      .getInterrupts()
      .find(
        (candidate) =>
          candidate.interruptId === response.id || candidate.id === response.id,
      );
    // An approval the turn no longer waits on is not answered again: it was
    // answered elsewhere, or a thread read showed the turn past it while the
    // member's answer waited (on a grant being stored, a message queued). The
    // client would refuse it, and the chat would show an error over a turn
    // still waiting on its next step.
    if (
      interrupt === undefined &&
      !awaitsApprovalAnswer(snapshot.messages, response.id)
    ) {
      return { delivery: "closed" };
    }
    /** TanStack posts the batch once each of its interrupts has an answer. */
    const deliverNative = async (resolveInterrupt: () => void) =>
      await deliverApproval(response, {
        apply: async (hold) =>
          await resolveNativeInterrupt(() => {
            hold();
            resolveInterrupt();
          }),
        interruptedRunId: client.getResumeState()?.runId ?? null,
      });
    return await withBody(options, async (): Promise<ApprovalAnswerOutcome> => {
      if (interrupt === undefined) {
        // Transitional reload path for turns persisted before native AG-UI
        // interrupt descriptors were available. New live turns always resolve
        // through their bound interrupt below.
        // It resolves however the request it posts ends.
        requestFailure = undefined;
        const outcome = await deliverApproval(response, {
          apply: async (hold) => {
            hold();
            await client.addLegacyToolApprovalResponse(response);
          },
          interruptedRunId: null,
        });
        return settledTurnRefused
          ? { delivery: "closed" }
          : { ...outcome, error: outcome.error ?? requestFailure };
      }
      switch (interrupt.kind) {
        case "server-tool-approval": {
          // Stella's server tool catalog is dynamic, so the browser has no
          // runtime tool definitions. The API describes every approval its
          // tools ask for with the payloadless approval schema, which
          // TanStack binds as a server tool approval; the server checks the
          // decision against its own tool definition.
          return await deliverNative(() => {
            interrupt.resolveInterrupt(response.approved);
          });
        }
        case "tool-approval": {
          // A tool the page runs itself and that asks first (the browser
          // control tool): the page holds its definition, so the decision
          // resolves the client tool's own approval.
          return await deliverNative(() => {
            interrupt.resolveInterrupt(response.approved);
          });
        }
        case "generic": {
          // TanStack keeps a server tool approval generic only when the tool
          // asks for an approval payload (an `approvalSchema`), and this page
          // registers no interrupt definitions of its own. No stella tool
          // sets an approval schema, so a yes or no cannot build the payload
          // its response schema requires: refuse rather than guess one.
          return {
            delivery: "not_sent",
            error: new ChatRequestError({
              kind: "preparation_failed",
              message:
                "This approval asks for details the chat cannot provide; reload the page and try again",
            }),
          };
        }
        case "unbound": {
          // An interrupt without a binding this client understands belongs
          // to something other than this chat's resume path, which would
          // send an answer no run waits for.
          return {
            delivery: "not_sent",
            error: new ChatRequestError({
              kind: "preparation_failed",
              message:
                "This approval cannot be answered from the chat; reload the page and try again",
            }),
          };
        }
        default: {
          interrupt satisfies never;
          return panic("Unhandled chat interrupt kind");
        }
      }
    });
  };

  /**
   * The server's answer to a Stop of `stoppedTurn`. Until the turn settles the
   * page keeps its request open: the server ends a run it can reach, and the
   * request then closes by itself. An answer about a turn the page has since
   * left is ignored, so it never stops or reloads a newer turn.
   */
  const settleStop = async (stoppedTurn: SafeId<"chatTurn">) => {
    let answer = await requestChatTurnStop({
      // The member's Stop is a command like a send: a lost answer is asked
      // for again before Stop is shown as failed.
      retries: CHAT_COMMAND_MAX_RETRIES,
      threadId: key.threadId,
      turnId: stoppedTurn,
    });
    const isCurrent = () =>
      turnId === stoppedTurn &&
      snapshot.stop.status === "pending" &&
      snapshot.stop.turnId === stoppedTurn;
    if (!isCurrent()) {
      return;
    }
    if (Result.isError(answer)) {
      stoppedTurnId = null;
      setSnapshot({
        stop: { error: answer.error, status: "failed", turnId: stoppedTurn },
        turnAbandoned: false,
      });
      return;
    }
    // The server holds the stop, so closing the request can no longer turn it
    // into a dropped connection. A run on another instance settles once it
    // sees the stop; the page asks until it has, and a failed ask only means
    // the next one decides.
    client.stop();
    for (
      let attempt = 0;
      !(Result.isOk(answer) && answer.value === "settled") &&
      attempt < STOP_SETTLE_POLL_ATTEMPTS;
      attempt += 1
    ) {
      await sleep(STOP_SETTLE_POLL_MS);
      answer = await requestChatTurnStop({
        threadId: key.threadId,
        turnId: stoppedTurn,
      });
    }
    if (!isCurrent()) {
      return;
    }
    // Settled, or not known settled once the polls run out (its owner is gone
    // and its lease has yet to lapse, or the server did not answer): reload
    // what the server stores. A turn it still runs reloads as running, with
    // Stop on it again. The stopped turn's continuations stay held back.
    setSnapshot({ stop: { status: "idle" } });
    reloadThread();
  };

  const isTurnActive = (): boolean =>
    snapshot.isLoading ||
    snapshot.reconnecting ||
    snapshot.sessionGenerating ||
    isChatClientRequestActive(snapshot.status) ||
    hasRunningToolCallInLatestAssistantMessage({
      messages: snapshot.messages,
    });

  /** Detach delivery and refresh the thread; its server turn keeps running. */
  const closeRequest = (): void => {
    const turnWasActive = isTurnActive();
    client.detach();
    // The detached delivery is over for this page; a later send never waits
    // on it.
    clientDelivery = undefined;
    if (turnWasActive) {
      setSnapshot({ turnAbandoned: true });
      reloadThread();
    }
  };

  /** Start a turn on the page's latest user message again, as the body
   *  says. */
  const postLatestMessageAgain = async (
    options: ChatSendMessageOptions,
  ): Promise<void> => {
    startTurn();
    browserTool.resume();
    await withBody(options, async () => {
      await client.reload();
    });
  };

  const runtime = {
    [CHAT_RUNTIME_BRAND]: true,
    browserGate,
    reportedUnknownActivityTypes: new Set<string>(),
    resolveToolApproval: async (response, options) => {
      if (isStoppedTurn()) {
        return "closed";
      }
      const pending = approvalAnswers.get(response.id);
      if (pending !== undefined) {
        const delivery = await pending.delivery;
        return delivery === "sent" && pending.approved !== response.approved
          ? "closed"
          : delivery;
      }
      const deliver = async (): Promise<ChatAnswerDelivery> => {
        const answered = await Result.tryPromise({
          try: async () => await answerToolApproval(response, options),
          catch: toError,
        });
        const { delivery, error }: ApprovalAnswerOutcome = Result.isOk(answered)
          ? answered.value
          : { delivery: "not_sent", error: answered.error };
        // An approval still asked for takes another answer.
        if (delivery !== "sent") {
          approvalAnswers.delete(response.id);
        }
        // The turn ended first, stopped or settled by the server: the page
        // reloads how it ended, and the answer failed nothing.
        if (isStoppedTurn() || isSettledTurnRefusal(error)) {
          return "closed";
        }
        // The failed continuation is the turn's error, shown like any other.
        if (error !== undefined) {
          captureRuntimeError(error);
          if (delivery === "not_sent" && isInvalidRequestRefusal(error)) {
            setSnapshot({
              error: new ChatRequestError({
                kind: "answer_not_sent",
                message: "The answer to an approval was refused",
                cause: error,
              }),
            });
          }
        }
        return delivery;
      };
      const answer = questionAnswers.send({
        attempt: "first",
        content: JSON.stringify(response),
        deliver,
        given: { type: "approval" },
        questionId: response.id,
      });
      approvalAnswers.set(response.id, {
        approved: response.approved,
        delivery: answer,
      });
      return await answer;
    },
    holdToolApproval: questionAnswers.hold,
    answerLocalRunQuestion,
    steerLocalTurn,
    addToolResult: async (result, options) => {
      readQueryResult(await deliverToolResult(result, options));
    },
    answerAgainHold: (runTarget) => answerAgainHoldAt(runTarget, isCoworked()),
    answerAskUser: async ({ output, toolCallId }, options) => {
      const startsTurn = answersAgain(options);
      return await questionAnswers.send({
        attempt: startsTurn ? "again" : "first",
        content: JSON.stringify(output),
        deliver: async (progress) => {
          // A message holds its question while it is prepared, and the
          // question may have closed by then.
          if (
            (startsTurn || !isStoppedTurn()) &&
            !awaitsCardAnswer(snapshot.messages, toolCallId)
          ) {
            return "closed";
          }
          if (startsTurn) {
            startTurn();
            browserTool.resume();
          }
          const settled = Promise.withResolvers<ChatAnswerDelivery>();
          // Settled as soon as the server says it has the answer; the turn's
          // answer streams on, and its failure is the thread's to show.
          const deliver = async () => {
            const outcome = await deliverToolResult(
              { tool: "ask-user", toolCallId, output },
              options,
              { progress, settle: settled.resolve },
            );
            if (Result.isError(outcome)) {
              captureRuntimeError(outcome.error);
            }
          };
          detached(
            deliver().catch(settled.reject),
            "chat-runtime.answer-ask-user",
          );
          return await settled.promise;
        },
        given: { type: "output", output },
        questionId: toolCallId,
      });
    },
    currentRun: () => currentRun,
    getSnapshot: () => snapshot,
    reload: async (options) => {
      await postLatestMessageAgain({
        body: {
          ...options?.body,
          turnIntent: CHAT_TURN_INTENT.regenerate,
        },
      });
    },
    startRouteHandoffMessage: async (message, options) => {
      // Only read: a start refused below leaves the running turn as it is.
      const contextMatterIds = readContext("queued").getContextMatterIds?.();
      const { acceptance, answer } = listenForSendAcceptance();
      const started = startClientSend({ acceptance, message, options });
      if (started.status === "not_started") {
        return Result.err(await busyRefusalOf(started.reason));
      }
      const accepted = answer(started.stream.then(() => Result.ok()));
      detached(
        started.stream.catch(captureRuntimeError),
        "chat-queries.stream",
      );
      routeHandoff = { accepted, contextMatterIds, message };
      return Result.ok(started);
    },
    takeRouteHandoff: () => {
      const taken = routeHandoff;
      routeHandoff = null;
      return taken;
    },
    stop: () => {
      // Stopping the request does not stop the extension: a browser command
      // already approved would otherwise keep acting on the page.
      browserTool.cancel();
      sendTiming.abandoned();
      if (desktopHold !== null) {
        // A new message still waits for stella desktop and nothing was
        // posted: it ends here, unsent, whenever a computer connects. The
        // thread is read again, so the transcript drops the message the
        // server never received, as after any other stop.
        desktopHold.abort();
        desktopHold = null;
        setSnapshot({ turnAbandoned: true });
        reloadThread();
        return;
      }
      const stoppedTurn = turnId;
      if (stoppedTurn === null && isTurnActive()) {
        // Delivery cancellation no longer ends the accepted server turn.
        // Keep this request until its headers name the turn to cancel.
        stopBeforeHeaders = "requested";
        setSnapshot({ turnAbandoned: true });
        return;
      }
      if (!isTurnActive() || stoppedTurn === null) {
        closeRequest();
        return;
      }
      // Shown stopped at once. The server decides how the turn ends, and the
      // thread is reloaded from it once it has: a local rewrite of the
      // stopped parts would differ from what a reload shows.
      setSnapshot({ turnAbandoned: true });
      if (
        snapshot.stop.status === "pending" &&
        snapshot.stop.turnId === stoppedTurn
      ) {
        return;
      }
      stoppedTurnId = stoppedTurn;
      setSnapshot({ stop: { status: "pending", turnId: stoppedTurn } });
      detached(settleStop(stoppedTurn), "chat-runtime.stop");
    },
    leave: () => {
      sendTiming.abandoned();
      closeRequest();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      subscriberCount += 1;
      attachClient();
      return () => {
        listeners.delete(listener);
        subscriberCount -= 1;
        // TanStack's detach aborts an open request, and a run this client
        // sent itself leaves no resume pointer for the next attach to
        // rejoin: the runtime would keep generating with only what it had
        // shown. So the last view going (a route handoff's destination
        // remounting, a move between surfaces) leaves an open request to
        // end with its turn; `leave` is what drops delivery on purpose.
        if (subscriberCount === 0 && !client.getIsLoading()) {
          // No view is left to complete them with the other cards' answers.
          // Their cards ask again when a view returns to this runtime. Told
          // first: detaching drops the interrupts, which reads as the turn
          // going on without them.
          const [firstHeld] = heldAnswers;
          settleHeldAnswers([...heldAnswers], "not_sent");
          client.detach();
          if (firstHeld !== undefined) {
            showMessages(firstHeld.messagesBefore);
          }
        }
      };
    },
  } satisfies ChatRuntime;

  messageWriterByRuntime.set(runtime, {
    shownForTurn: (id) => (id === turnId ? snapshot.messages : undefined),
    show: showMessages,
    showStored: showStoredMessages,
  });
  threadSendMessageByRuntime.set(runtime, sendThreadMessage);
  threadQueuedSendByRuntime.set(runtime, (message, options) => {
    const {
      runId: _runId,
      threadId: _threadId,
      expectedThread: _expectedThread,
      answerAgain: _answerAgain,
      truncateAfterMessageId: _truncateAfterMessageId,
      turnIntent: _turnIntent,
      ...send
    } = buildSendRequestBody({
      context: readContext("queued"),
      key,
      messages: toPersistedChatMessages([
        {
          id: message.id,
          role: "user",
          parts:
            typeof message.content === "string"
              ? [{ type: "text", content: message.content }]
              : [...message.content],
          createdAt: new Date(),
        },
      ]),
      purpose: "queue",
      run: { runId: QUEUED_SEND_RUN_ID, threadId: key.threadId },
      requestBody: normalizeChatContinuationRequestBody(options?.body),
    });
    return { ...send, message: { ...send.message, role: "user" } };
  });
  threadSendUntilAcceptedByRuntime.set(runtime, sendThreadMessageUntilAccepted);

  return runtime;
};

const isChatUiMessage = (
  message: ModelMessage | UIMessage,
): message is UIMessage<ChatClientTools> =>
  "parts" in message && Array.isArray(message.parts);

const toChatSendDocxEditSnapshot = (
  snapshot: NonNullable<ActiveFileContext["docxEditSnapshot"]>,
): NonNullable<
  NonNullable<ChatSendRequest["activeFile"]>["docxEditSnapshot"]
> => ({
  blocks: snapshot.blocks.map((block) => ({
    id: block.id,
    kind: block.kind,
    text: block.text,
    ...(block.blockContentHash === undefined
      ? {}
      : { blockContentHash: block.blockContentHash }),
    ...(block.displayLabel === undefined
      ? {}
      : { displayLabel: block.displayLabel }),
    ...(block.styleId === undefined ? {} : { styleId: block.styleId }),
  })),
  ...(snapshot.canApplyEdits === undefined
    ? {}
    : { canApplyEdits: snapshot.canApplyEdits }),
});

type ChatSendRequestDraft = Omit<
  ChatSendRequest,
  "message" | "parentRunId" | "resume"
> & {
  message: ChatSendRequest["message"];
  /** This page always says it. */
  expectedThread: NonNullable<ChatSendRequest["expectedThread"]>;
};

/**
 * What a send body is built for: `send` it now, which makes its message the
 * turn the page runs (a continuation of that turn keeps its mode), or
 * `queue` it, which runs nothing yet.
 */
type ChatSendBodyPurpose = "queue" | "send";

/** The server rebuilds the answered message from its own copy and takes only
 *  its new id from the page. */
const addAnswerAgain = (
  body: ChatSendRequest,
  answerAgain: ChatSendRequest["answerAgain"],
): void => {
  if (answerAgain === undefined) {
    return;
  }
  body.answerAgain = answerAgain;
  body.message = { id: body.message.id, parts: [], role: "assistant" };
};

const addShownCallInputs = (
  body: ChatSendRequest,
  shownCallInputs: string[],
): void => {
  if (shownCallInputs.length > 0) {
    body.shownCallInputs = shownCallInputs;
  }
};

export const buildSendRequestBody = ({
  context,
  key,
  messages,
  purpose = "send",
  run,
  requestBody,
  answers,
}: {
  context: ChatSurfaceContext;
  key: ChatThreadKey;
  messages: PersistedChatMessage[];
  purpose?: ChatSendBodyPurpose | undefined;
  run: Pick<
    RunAgentInputContext,
    "parentRunId" | "resume" | "runId" | "threadId"
  >;
  requestBody?: ChatContinuationRequestBody | undefined;
  /** The turn a continuation answers, as `answerRunTarget` reads it. */
  answers?: Omit<Parameters<typeof answerRunTarget>[0], "picked"> | undefined;
}): ChatSendRequest => {
  const message = messages.at(-1);
  if (!message) {
    panic("Missing chat message");
  }

  switch (message.role) {
    case "activity":
      return panic("An activity cannot submit or continue a chat turn");
    case "assistant":
    case "system":
    case "user":
      break;
    default:
      message.role satisfies never;
      return panic(`Unhandled chat role: ${String(message.role)}`);
  }

  const body: ChatSendRequestDraft = {
    message: {
      ...message,
      role: message.role,
      id: toSafeId<"chatMessage">(message.id),
    },
    sendMode: resolveChatRequestSendMode({
      context,
      key,
      messages,
      purpose,
      requestBody,
    }),
    runId: run.runId,
    threadId: key.threadId,
    expectedThread: expectedChatThread(key.threadId),
  };

  body.browserExtension = getBrowserExtensionState();

  if (requestBody?.truncateAfterMessageId !== undefined) {
    body.truncateAfterMessageId = requestBody.truncateAfterMessageId;
  }

  if (requestBody?.turnIntent !== undefined) {
    body.turnIntent = requestBody.turnIntent;
  }

  addAnswerAgain(body, requestBody?.answerAgain);

  addShownCallInputs(body, shownCallInputsOf(key.threadId, message));

  if (requestBody?.toolScope !== undefined) {
    body.toolScope = requestBody.toolScope;
  }

  if (key.scope === "workspace") {
    body.workspaceId = toSafeId<"workspace">(key.workspaceId);
  }

  const userContext = context.getUserContext?.();
  if (userContext) {
    body.userContext = userContext;
  }

  applyChatContext({ body, context });

  const turnKind = sentTurnKindOf({ message, requestBody, run });
  switch (turnKind) {
    case "new":
      applyConsultAndRunTarget({
        body,
        context,
        key,
        messageRole: message.role,
        requestedTarget: requestBody?.runTarget,
      });
      break;
    case "answered-again": {
      const shown = requestBody?.runTarget ?? context.getRunTarget();
      body.runTarget =
        shown.kind === CHAT_RUN_TARGET_KIND.local
          ? shown
          : answerRunTarget({ turn: undefined, ...answers, picked: shown });
      break;
    }
    case "resumed":
      body.runTarget = answerRunTarget({
        turn: undefined,
        ...answers,
        picked: context.getRunTarget(),
      });
      break;
    default:
      turnKind satisfies never;
      return panic("Unhandled chat turn kind");
  }

  const { editApplyMode, docxEditRepresentation } =
    resolveChatRequestDocxEditPreferences({
      context,
      key,
      messages,
      purpose,
      requestBody,
    });
  if (editApplyMode !== undefined) {
    body.editApplyMode = editApplyMode;
  }

  if (docxEditRepresentation !== undefined) {
    body.docxEditRepresentation = docxEditRepresentation;
  }

  if (
    message.role === "user" &&
    (editApplyMode !== undefined || docxEditRepresentation !== undefined)
  ) {
    body.message.metadata = {
      ...message.metadata,
      docxEditPreferences: {
        ...(editApplyMode === undefined ? {} : { editApplyMode }),
        ...(docxEditRepresentation === undefined
          ? {}
          : { docxEditRepresentation }),
      },
    };
  }

  if (run.resume === undefined) {
    if (run.parentRunId !== undefined) {
      panic("Chat continuation parent is missing native resume data");
    }
    return body;
  }
  const continuationMessage = body.message;
  if (
    run.parentRunId === undefined ||
    continuationMessage.role !== "assistant"
  ) {
    panic("Native chat resume must continue an assistant message");
  }
  return {
    ...body,
    message: { ...continuationMessage, role: "assistant" },
    parentRunId: run.parentRunId,
    resume: run.resume.map((resolution) => {
      if (resolution.status === "cancelled") {
        return {
          interruptId: resolution.interruptId,
          status: resolution.status,
        };
      }
      const payload: unknown = resolution.payload;
      return {
        interruptId: resolution.interruptId,
        ...(payload === undefined ? {} : { payload }),
        status: resolution.status,
      };
    }),
  };
};

/**
 * Every active-document getter, paired with the send-body field that carries
 * its value.
 *
 * Total over the context's `getActive*` capabilities, so a new active document
 * cannot be declared without choosing a field here, and the send test drives
 * this map instead of a hand-written list: a getter whose value never reaches
 * the body fails there rather than going out silently omitted.
 */
export const ACTIVE_DOCUMENT_SEND_FIELD = {
  getActiveDecision: "activeDecision",
  getActiveDraft: "activeDraft",
  getActiveExternal: "activeExternal",
  getActiveFile: "activeFile",
  getActiveLibraryEdition: "activeLibraryEdition",
  getActiveSkill: "activeSkill",
  getActiveStatute: "activeStatute",
  getActiveTemplate: "activeTemplate",
} as const satisfies Record<
  Extract<keyof ChatThreadOptionsContext, `getActive${string}`>,
  keyof ChatSendRequestDraft
>;

/**
 * `new`: the request starts a turn, in the place the composer shows.
 * `answered-again`: it starts one in that place too, on stella at no higher
 * level than the turn that asked (`answerRunTarget`).
 * `resumed`: it answers a turn that waits, which goes on where it paused
 * (`answerRunTarget`).
 */
type SentTurnKind = "new" | "answered-again" | "resumed";

/** An answer given again posts an assistant message as an answer to a waiting
 *  turn does, but starts a turn of its own. */
const sentTurnKindOf = ({
  message,
  requestBody,
  run,
}: {
  message: Pick<PersistedChatMessage, "role">;
  requestBody: ChatContinuationRequestBody | undefined;
  run: Pick<RunAgentInputContext, "resume">;
}): SentTurnKind => {
  if (run.resume !== undefined) {
    return "resumed";
  }
  if (requestBody?.answerAgain !== undefined) {
    return "answered-again";
  }
  // A turn read back without its interrupts is answered with no resume.
  return message.role === "assistant" ? "resumed" : "new";
};

const applyConsultAndRunTarget = ({
  body,
  context,
  key,
  messageRole,
  requestedTarget,
}: {
  body: ChatSendRequestDraft;
  context: ChatSurfaceContext;
  key: ChatThreadKey;
  messageRole: "assistant" | "system" | "user";
  requestedTarget: ChatRunTarget | undefined;
}): void => {
  const pendingConsult =
    messageRole === "user" && body.sendMode !== CHAT_SEND_MODE.anonymized
      ? takeChatConsult(key)
      : null;

  const runTarget = requestedTarget ?? context.getRunTarget();
  if (pendingConsult !== null) {
    body.consult = pendingConsult;
    // A consult names its own participants, so it names no computer to run on.
    // Without a level picked for stella's models it names no target at all: the
    // server then runs it within the thread's level (`cloudRunTargetWithinThread`).
    if (runTarget.kind === CHAT_RUN_TARGET_KIND.cloud) {
      body.runTarget = runTarget;
    }
    return;
  }
  body.runTarget = runTarget;
};

const applyChatContext = ({
  body,
  context,
}: {
  body: ChatSendRequestDraft;
  context: ChatSurfaceContext;
}) => {
  const activeFile = context.getActiveFile?.();
  if (activeFile) {
    body.activeFile = {
      entityId: toSafeId<"entity">(activeFile.entityId),
      fileName: activeFile.fileName,
      ...(activeFile.fileFieldId === undefined
        ? {}
        : { fileFieldId: toSafeId<"field">(activeFile.fileFieldId) }),
      ...(activeFile.supportsDocxEdits === undefined
        ? {}
        : { supportsDocxEdits: activeFile.supportsDocxEdits }),
      ...(activeFile.docxEditSnapshot === undefined
        ? {}
        : {
            docxEditSnapshot: toChatSendDocxEditSnapshot(
              activeFile.docxEditSnapshot,
            ),
          }),
    };
  }

  const activeDraft = context.getActiveDraft?.();
  if (activeDraft) {
    body.activeDraft = {
      fileName: activeDraft.fileName,
      originChatMessageId: toSafeId<"chatMessage">(
        activeDraft.originChatMessageId,
      ),
      originChatThreadId: toSafeId<"chatThread">(
        activeDraft.originChatThreadId,
      ),
      toolCallId: activeDraft.toolCallId,
      docxEditSnapshot: toChatSendDocxEditSnapshot(
        activeDraft.docxEditSnapshot,
      ),
    };
  }

  const activeDecision = context.getActiveDecision?.();
  if (activeDecision) {
    body.activeDecision = {
      decisionId: toSafeId<"caseLawDecision">(activeDecision.decisionId),
    };
  }

  const activeExternal = context.getActiveExternal?.();
  if (activeExternal) {
    body.activeExternal = {
      title: activeExternal.title,
      url: activeExternal.url,
      ...(activeExternal.connectorSlug === undefined
        ? {}
        : { connectorSlug: activeExternal.connectorSlug }),
      ...(activeExternal.provider === undefined
        ? {}
        : { provider: activeExternal.provider }),
      ...(activeExternal.snippet === undefined
        ? {}
        : { snippet: activeExternal.snippet }),
      ...(activeExternal.sourceToolName === undefined
        ? {}
        : { sourceToolName: activeExternal.sourceToolName }),
      ...(activeExternal.text === undefined
        ? {}
        : { text: activeExternal.text }),
    };
  }

  const activeSkill = context.getActiveSkill?.();
  if (activeSkill) {
    body.activeSkill = {
      skillName: activeSkill.skillName,
      ...(activeSkill.skillId === undefined
        ? {}
        : { skillId: toSafeId<"agentSkill">(activeSkill.skillId) }),
      ...(activeSkill.state === undefined ? {} : { state: activeSkill.state }),
    };
  }

  const activeLibraryEdition = context.getActiveLibraryEdition?.();
  if (activeLibraryEdition) {
    body.activeLibraryEdition = {
      editionId: toSafeId<"libraryEdition">(activeLibraryEdition.editionId),
      ...(activeLibraryEdition.sectionId === undefined
        ? {}
        : {
            sectionId: toSafeId<"librarySection">(
              activeLibraryEdition.sectionId,
            ),
          }),
    };
  }

  const activeStatute = context.getActiveStatute?.();
  if (activeStatute) {
    body.activeStatute = {
      documentId: toSafeId<"legislationDocument">(activeStatute.documentId),
    };
  }

  const activeTemplate = context.getActiveTemplate?.();
  if (activeTemplate) {
    body.activeTemplate = {
      fileName: activeTemplate.fileName,
      templateId: toSafeId<"template">(activeTemplate.templateId),
      ...(activeTemplate.docxEditSnapshot === undefined
        ? {}
        : {
            docxEditSnapshot: toChatSendDocxEditSnapshot(
              activeTemplate.docxEditSnapshot,
            ),
          }),
    };
  }

  const contextMatterIds = context.getContextMatterIds?.();
  if (contextMatterIds !== undefined) {
    body.contextMatterIds = contextMatterIds.map((id) =>
      toSafeId<"workspace">(id),
    );
  }
};

const getRequestSendMode = (
  requestBody: ChatContinuationRequestBody | undefined,
): ChatSendMode | null => requestBody?.sendMode ?? null;

type ResolveChatRequestSendModeProps = {
  context: ChatSurfaceContext;
  key: ChatThreadKey;
  messages: readonly PersistedChatMessage[];
  purpose: ChatSendBodyPurpose;
  requestBody: ChatContinuationRequestBody | undefined;
};

const resolveChatRequestSendMode = ({
  context,
  key,
  messages,
  purpose,
  requestBody,
}: ResolveChatRequestSendModeProps): ChatSendMode => {
  const explicitSendMode = getRequestSendMode(requestBody);
  const threadKey = getChatThreadKey(key);
  const userMessageId = getLatestUserMessageId(messages);
  const activeTurn = activeTurnSendModes.get(threadKey);
  const sendMode =
    explicitSendMode ??
    (activeTurn?.userMessageId === userMessageId
      ? activeTurn.sendMode
      : null) ??
    context.getSendMode?.() ??
    CHAT_SEND_MODE.rawOverride;

  if (userMessageId && purpose === "send") {
    activeTurnSendModes.set(threadKey, { sendMode, userMessageId });
  }

  return sendMode;
};

const getLatestUserMessageId = (
  messages: readonly PersistedChatMessage[],
): string | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages.at(index);
    if (message?.role === "user") {
      return message.id;
    }
  }

  return null;
};

const activeTurnSendModes = new LifecycleRegistry<
  string,
  { sendMode: ChatSendMode; userMessageId: string }
>();

type ActiveTurnDocxEditPreferences = {
  docxEditRepresentation: DocxEditRepresentation | undefined;
  editApplyMode: ChatEditApplyMode | undefined;
  userMessageId: string;
};

const activeTurnDocxEditPreferences = new LifecycleRegistry<
  string,
  ActiveTurnDocxEditPreferences
>();

const resolveChatRequestDocxEditPreferences = ({
  context,
  key,
  messages,
  purpose,
  requestBody,
}: ResolveChatRequestSendModeProps): Omit<
  ActiveTurnDocxEditPreferences,
  "userMessageId"
> => {
  const threadKey = getChatThreadKey(key);
  const userMessage = getLatestUserMessage(messages);
  const userMessageId = userMessage?.id ?? null;
  const activeTurn = activeTurnDocxEditPreferences.get(threadKey);
  const persistedPreferences = userMessage?.metadata?.docxEditPreferences;
  let preferences: Omit<ActiveTurnDocxEditPreferences, "userMessageId">;
  if (requestBody?.editApplyMode !== undefined) {
    preferences = {
      editApplyMode: requestBody.editApplyMode,
      docxEditRepresentation: requestBody.docxEditRepresentation,
    };
  } else if (
    userMessageId !== null &&
    activeTurn?.userMessageId === userMessageId
  ) {
    preferences = activeTurn;
  } else if (persistedPreferences !== undefined) {
    preferences = {
      editApplyMode: persistedPreferences.editApplyMode,
      docxEditRepresentation: persistedPreferences.docxEditRepresentation,
    };
  } else {
    preferences = {
      editApplyMode: context.getEditApplyMode?.(),
      docxEditRepresentation: context.getDocxEditRepresentation?.(),
    };
  }

  if (userMessageId !== null && purpose === "send") {
    activeTurnDocxEditPreferences.set(threadKey, {
      ...preferences,
      userMessageId,
    });
  }

  return preferences;
};

const getLatestUserMessage = (
  messages: readonly PersistedChatMessage[],
): PersistedChatMessage | undefined => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages.at(index);
    if (message?.role === "user") {
      return message;
    }
  }

  return undefined;
};

const answerAgainSchema = v.strictObject({
  messageId: v.string(),
  output: askUserOutputSchema,
  toolCallId: v.string(),
});

const normalizeChatContinuationRequestBody = (
  data: unknown,
): ChatContinuationRequestBody | undefined => {
  if (!isRecord(data)) {
    return undefined;
  }

  const body: ChatContinuationRequestBody = {};
  if (
    data["editApplyMode"] === CHAT_EDIT_APPLY_MODE.auto ||
    data["editApplyMode"] === CHAT_EDIT_APPLY_MODE.manual
  ) {
    body.editApplyMode = data["editApplyMode"];
  }
  if (
    data["docxEditRepresentation"] ===
      DOCX_EDIT_REPRESENTATION.trackedChanges ||
    data["docxEditRepresentation"] === DOCX_EDIT_REPRESENTATION.direct
  ) {
    body.docxEditRepresentation = data["docxEditRepresentation"];
  }
  if (data["runTarget"] !== undefined) {
    body.runTarget = v.parse(chatRunTargetSchema, data["runTarget"]);
  }
  if (isChatSendMode(data["sendMode"])) {
    body.sendMode = data["sendMode"];
  }
  if (data["toolScope"] === SUGGEST_TEMPLATE_FIELDS_TOOL_SCOPE) {
    body.toolScope = data["toolScope"];
  }
  if (typeof data["truncateAfterMessageId"] === "string") {
    body.truncateAfterMessageId = toSafeId<"chatMessage">(
      data["truncateAfterMessageId"],
    );
  }
  if (
    data["turnIntent"] === CHAT_TURN_INTENT.regenerate ||
    data["turnIntent"] === CHAT_TURN_INTENT.edit ||
    data["turnIntent"] === CHAT_TURN_INTENT.answerAgain
  ) {
    body.turnIntent = data["turnIntent"];
  }
  if (data["answerAgain"] !== undefined) {
    const { messageId, output, toolCallId } = v.parse(
      answerAgainSchema,
      data["answerAgain"],
    );
    body.answerAgain = {
      messageId: toSafeId<"chatMessage">(messageId),
      output,
      toolCallId,
    };
  }

  return Object.keys(body).length === 0 ? undefined : body;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

export const resetChatRequestStateForTests = (): void => {
  resetChatThreadPresenceForTests();
  resetShownCallInputsForTests();
  activeTurnDocxEditPreferences.clear();
  activeTurnSendModes.clear();
  forgetBrowserTurnLevels();
  resetChatCommandsForTests();
};
