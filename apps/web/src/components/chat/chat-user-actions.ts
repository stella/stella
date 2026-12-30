import {
  CHAT_ANSWER_AGAIN_ERROR_CODE,
  CHAT_CONTINUATION_REJECTED_ERROR_CODE,
  CHAT_MESSAGE_EDIT_ERROR_CODE,
  CHAT_MESSAGE_EMPTY_ERROR_CODE,
} from "@stll/api-contract";
import type {
  ChatAnswerAgainErrorCode,
  ChatMessageEditErrorCode,
} from "@stll/api-contract";
import type { ChatUserAction } from "@stll/api-contract/chat-user-actions";

import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";
import {
  getAwaitedAssistantMessageId,
  hasRunningToolCallInLatestAssistantMessage,
} from "@/components/chat/chat-ui-tools";
import type { ChatAnswerDelivery } from "@/features/chat/chat-question-answers";
import {
  CHAT_REQUEST_ERROR_TRANSLATION_KEYS,
  findChatRequestError,
} from "@/features/chat/chat-request-error";
import type { ChatStopState } from "@/features/chat/chat-runtime";
import type { useChatSession } from "@/features/chat/hooks/use-chat-session";
import type { TranslationKey } from "@/i18n/types";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import { chatRefusal } from "@/lib/errors/api";

/**
 * Where a chat action takes effect: a handler of the thread's session, a
 * request of its own, or state local to the page.
 */
type ChatUserActionTarget =
  | { handler: ChatSessionHandler; via: "session" }
  | { via: "page" }
  | { via: "request" };

type ChatSession = ReturnType<typeof useChatSession>;

/** The session's members a control calls. */
type ChatSessionHandler = {
  [K in keyof ChatSession]-?: ChatSession[K] extends (
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof ChatSession];

/**
 * Every action the chat thread page offers its user. The conversation
 * property test (`apps/api/src/tests/helpers/live-reload-parity-suite.ts`)
 * maps each one to the commands that perform it and does not compile without
 * one; the rendered replay of recorded conversations
 * (`recorded-conversations.dom.test.tsx`) maps it to the recorded steps that
 * perform it and fails on an action it does not map.
 */
export const CHAT_USER_ACTIONS = {
  "allow-in-conversation": {
    handler: "handleAllowInConversation",
    via: "session",
  },
  "allow-once": { handler: "handleApprove", via: "session" },
  /**
   * Allows a browser step on the member's computer and always allows its
   * website: the run's later steps there follow at once.
   */
  "allow-website-for-run": { handler: "handleApproveForRun", via: "session" },
  "always-allow": { handler: "handleAlwaysAllow", via: "session" },
  /** Answers, or dismisses, a question a run on the member's computer asks. */
  "answer-local-question": {
    handler: "answerLocalRunQuestion",
    via: "session",
  },
  "answer-question": { handler: "handleAskUserSubmit", via: "session" },
  "attach-files": { via: "page" },
  /** Reads whether a saved credential can answer a private input card. */
  "check-saved-private-input": {
    handler: "resolveSecretTarget",
    via: "session",
  },
  /** Reads whether a stored grant still covers a tool before a card uses it. */
  "check-stored-grant": {
    handler: "confirmStoredApprovalGrant",
    via: "session",
  },
  /** Sends the message that runs the next step of a turn paused on its
   *  budget. */
  "continue-paused-turn": { handler: "continuePausedTurn", via: "session" },
  /** Resumes the chat with a committed private input receipt. */
  "continue-private-input": {
    handler: "continueRequestSecret",
    via: "session",
  },
  /** Resumes the chat with a confirmed connector receipt. */
  "continue-connector-request": {
    handler: "continueConnectConnector",
    via: "session",
  },
  copy: { via: "page" },
  "delete-thread": { via: "request" },
  deny: { handler: "handleDeny", via: "session" },
  "edit-answer": { handler: "handleAskUserEditAndRerun", via: "session" },
  /** Replaces one of the user's own messages and drops every later turn. */
  "edit-message": { handler: "editUserMessage", via: "session" },
  /** Takes a queued message back into the composer. */
  "edit-queued-message": { handler: "editQueuedMessage", via: "session" },
  export: { via: "page" },
  fork: { via: "request" },
  /** An open message editor pauses the queue until it closes. */
  "hold-queue-for-message-edit": {
    handler: "holdQueueForMessageEdit",
    via: "session",
  },
  "improve-prompt": { via: "page" },
  "load-older": { handler: "loadOlder", via: "session" },
  "move-queued-message": { handler: "moveQueuedMessage", via: "session" },
  "move-to-side": { via: "page" },
  /** Leaves the thread: its request closes, and its turn is not stopped. */
  "new-chat": { handler: "leave", via: "session" },
  "open-created-document": {
    handler: "handleOpenCreatedDocument",
    via: "session",
  },
  "open-draft": { handler: "handleOpenCreateDocumentDraft", via: "session" },
  /** Opens a sent message's editor; a running turn is stopped first. */
  "open-message-editor": { handler: "startUserMessageEdit", via: "session" },
  "open-playbook": { handler: "handleOpenPlaybook", via: "session" },
  /** Holds the queue: nothing queued is sent until it is resumed. */
  "pause-queue": { handler: "pauseQueue", via: "session" },
  /** Holds a message until the turn ends, where a plain send would steer
   *  it (Cmd/Ctrl+Enter, the queue button). */
  queue: { handler: "sendMessage", via: "session" },
  /** Reloads the canonical answer after an accepted edit or revision conflict. */
  "refresh-edited-answer": { handler: "refreshAnswers", via: "session" },
  "remove-queued-message": { handler: "removeQueuedMessage", via: "session" },
  "rename-thread": { via: "request" },
  /** Reads where a message sent now goes, inside the member's gesture: which
   *  question it answers, and whether it starts a turn, which alone may open
   *  stella desktop. */
  "route-send": { handler: "sendDestinationOf", via: "session" },
  /** Send now over a turn that waits on the member, once confirmed: it
   *  ends what the turn waits on. */
  "replace-with-queued-message": {
    handler: "replaceWithQueuedMessage",
    via: "session",
  },
  /** The error's resend after the anonymization boundary refused a turn. */
  "resend-without-anonymization": {
    handler: "resendLatestMessage",
    via: "session",
  },
  "resolve-draft": { handler: "handleCreateDocumentResolve", via: "session" },
  "resume-queue": { handler: "resumeQueue", via: "session" },
  retry: { handler: "resendLatestMessage", via: "session" },
  "run-client-tool": { handler: "addToolResult", via: "session" },
  "select-matters": { via: "page" },
  "select-model": { via: "request" },
  send: { handler: "sendMessage", via: "session" },
  /** Reports a connector card's outcome; the server confirms the connection. */
  "submit-connector-request": {
    handler: "handleConnectConnector",
    via: "session",
  },
  "submit-private-input": { handler: "handleRequestSecret", via: "session" },
  /** Hands a queued message to a running turn that takes it; otherwise the
   *  server sends it next, stopping a running turn (a waiting one asks for
   *  confirmation first). */
  "send-queued-message-now": {
    handler: "sendQueuedMessageNow",
    via: "session",
  },
  stop: { handler: "stop", via: "session" },
  "toggle-anonymization": { via: "page" },
  "toggle-web-search": { via: "request" },
} as const satisfies Record<ChatUserAction, ChatUserActionTarget>;

/** The session handlers no action names; a new handler lands here until an
 *  action names it (`chat-user-actions.test.ts` requires this to be empty). */
export type UnnamedChatSessionHandler = Exclude<
  ChatSessionHandler,
  Extract<
    (typeof CHAT_USER_ACTIONS)[ChatUserAction],
    { via: "session" }
  >["handler"]
>;

/**
 * Whether a turn is running, which turns Send into Stop and queues a sent
 * message: a request in flight or starting, a tool the page still runs on
 * the latest answer, or a stop the server has not settled yet (the server
 * refuses a new message until it has). A failed turn is not running.
 */
export const isChatTurnGenerating = ({
  hasError,
  messages,
  requestActive,
  sessionGenerating,
  stopStatus,
}: {
  hasError: boolean;
  messages: readonly PersistedChatMessage[];
  requestActive: boolean;
  /** A send the session has started and TanStack has not yet taken up. */
  sessionGenerating: boolean;
  stopStatus: ChatStopState["status"];
}): boolean =>
  !hasError &&
  (requestActive ||
    sessionGenerating ||
    stopStatus === "pending" ||
    hasRunningToolCallInLatestAssistantMessage({ messages }));

type AssistantMessageActionState = {
  isGenerating: boolean;
  messageId: string;
  messages: readonly PersistedChatMessage[];
};

const isLatestAssistantMessage = ({
  messageId,
  messages,
}: Omit<AssistantMessageActionState, "isGenerating">): boolean => {
  const latest = messages.at(-1);
  return latest?.role === "assistant" && latest.id === messageId;
};

/**
 * Refusals that sending the same request again cannot change, with what the
 * user is told instead of being offered a resend: a mismatched continuation
 * cannot repair its server-owned state, and a message with nothing for the
 * model to read stays empty however often it is sent.
 */
const FINAL_CHAT_REFUSAL_KEYS = {
  [CHAT_CONTINUATION_REJECTED_ERROR_CODE]: "chat.sendErrorContinuationRejected",
  [CHAT_MESSAGE_EMPTY_ERROR_CODE]: "chat.sendErrorMessageEmpty",
} as const satisfies Record<string, TranslationKey>;

const isFinalChatRefusalCode = (
  code: string | undefined,
): code is keyof typeof FINAL_CHAT_REFUSAL_KEYS =>
  code !== undefined && Object.hasOwn(FINAL_CHAT_REFUSAL_KEYS, code);

type FinalChatRefusalKey =
  (typeof FINAL_CHAT_REFUSAL_KEYS)[keyof typeof FINAL_CHAT_REFUSAL_KEYS];

/** The message for a refusal a resend cannot change, if `error` is one. */
export const finalChatRefusalKey = (
  error: Error | undefined,
): FinalChatRefusalKey | undefined => {
  const code = chatRefusal(error)?.code;
  return isFinalChatRefusalCode(code)
    ? FINAL_CHAT_REFUSAL_KEYS[code]
    : undefined;
};

/** Why the server refused to edit a message, or null when `error` is no
 *  such refusal. */
export const chatMessageEditRefusalCode = (
  error: unknown,
): ChatMessageEditErrorCode | null => {
  const code = chatRefusal(error)?.code;
  return (
    Object.values(CHAT_MESSAGE_EDIT_ERROR_CODE).find(
      (candidate) => candidate === code,
    ) ?? null
  );
};

/** The server refused to edit a message; the page reloads what it stores. */
export const isChatMessageEditRefusal = (error: Error | undefined): boolean =>
  chatMessageEditRefusalCode(error) !== null;

/** What the user is told when the server refused to answer a question again. */
const ANSWER_AGAIN_REFUSAL_KEYS = {
  [CHAT_ANSWER_AGAIN_ERROR_CODE.answerInvalid]: "chat.askUser.rerunRefused",
  [CHAT_ANSWER_AGAIN_ERROR_CODE.historyChanged]:
    "chat.askUser.rerunRefusedHistoryChanged",
  [CHAT_ANSWER_AGAIN_ERROR_CODE.messageIdTaken]: "chat.askUser.rerunRefused",
  [CHAT_ANSWER_AGAIN_ERROR_CODE.notAnswered]: "chat.askUser.rerunRefused",
  [CHAT_ANSWER_AGAIN_ERROR_CODE.targetMissing]:
    "chat.askUser.rerunRefusedTargetMissing",
  [CHAT_ANSWER_AGAIN_ERROR_CODE.turnRunning]:
    "chat.askUser.rerunRefusedTurnRunning",
} as const satisfies Record<ChatAnswerAgainErrorCode, TranslationKey>;

const isAnswerAgainErrorCode = (
  code: string | undefined,
): code is ChatAnswerAgainErrorCode =>
  code !== undefined && Object.hasOwn(ANSWER_AGAIN_REFUSAL_KEYS, code);

/** The message for a refusal to answer a question again, if `error` is one. */
export const answerAgainRefusalKey = (
  error: Error | undefined,
): (typeof ANSWER_AGAIN_REFUSAL_KEYS)[ChatAnswerAgainErrorCode] | undefined => {
  const code = chatRefusal(error)?.code;
  return isAnswerAgainErrorCode(code)
    ? ANSWER_AGAIN_REFUSAL_KEYS[code]
    : undefined;
};

/** What the user is told when an answer given again was not sent and no error
 *  says why. */
export const ANSWER_AGAIN_UNSENT_KEYS = {
  closed: "chat.askUser.rerunRefusedHistoryChanged",
  not_sent: "chat.replyKept.notSent",
  partial_not_taken: "chat.replyKept.partialNotTaken",
  unknown: "chat.replyKept.answerUnconfirmed",
} as const satisfies Record<
  Exclude<ChatAnswerDelivery, "sent">,
  TranslationKey
>;

/** The message for a failure that sending the request again does not solve,
 *  if `error` is one: its refusal is final, or its answer is given again on
 *  the card that asks for it. */
export const settledChatErrorKey = (error: Error | undefined) =>
  finalChatRefusalKey(error) ??
  answerAgainRefusalKey(error) ??
  (findChatRequestError(error)?.kind === "answer_not_sent"
    ? CHAT_REQUEST_ERROR_TRANSLATION_KEYS.answer_not_sent
    : undefined);

/** A final refusal stays final when replayed, and replaying a refused edit or
 *  answer would answer the history it left in place. */
export const canRetryChatRequest = (error: Error | undefined): boolean =>
  !isChatMessageEditRefusal(error) && settledChatErrorKey(error) === undefined;

/**
 * Retry regenerates the latest answer, once no turn runs. A turn waiting on an
 * approval or a question is still owned by that decision, not finished.
 */
export const canRetryAssistantMessage = ({
  error,
  isGenerating,
  ...message
}: AssistantMessageActionState & { error: Error | undefined }): boolean =>
  canRetryChatRequest(error) &&
  !isGenerating &&
  isLatestAssistantMessage(message) &&
  // The admission notice alone offers a retry when the refusal allows it.
  !actionAdmissionOutcome(error) &&
  getAwaitedAssistantMessageId(message.messages) !== message.messageId;

/**
 * Forking reads persisted history, so it is offered on every settled answer
 * rather than only the latest: unlike retry, it neither replaces nor discards
 * anything in this thread. Only answers carry it: a fork branches off an
 * answer, and the server rejects any other boundary.
 */
export const canForkAssistantMessage = ({
  isGenerating,
  ...message
}: AssistantMessageActionState): boolean =>
  !isGenerating || !isLatestAssistantMessage(message);
