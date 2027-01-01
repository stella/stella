import { TaggedError } from "better-result";

import {
  CHAT_TRANSPORT_ERROR_CODES,
  CHAT_TRANSPORT_ERROR_OFFERS_RAW_SEND,
  parseChatTransportErrorMessage,
} from "@stll/anonymize-chat";
import type { ChatTransportErrorCode } from "@stll/anonymize-chat";
import {
  AI_FAILURE_CODES,
  aiErrorKindFromMessage,
} from "@stll/api-contract/ai-errors";
import type { ChatUndelivered } from "@stll/api-contract/chat-command";
import { CHAT_HISTORY_CHANGED_ERROR_CODE } from "@stll/api-contract/error";

import type { TranslationKey } from "@/i18n/types";
import { AI_FAILURE_ERROR_KEYS } from "@/lib/errors/ai-failure";
import type { AIFailureTranslationKey } from "@/lib/errors/ai-failure";
import { CHAT_TRANSPORT_ERROR_KEYS, chatRefusal } from "@/lib/errors/api";

export class ChatRequestError extends TaggedError("ChatRequestError")<{
  kind:
    | "answer_not_sent"
    | "preparation_failed"
    | "connection_failed"
    | "timed_out"
    | "not_started"
    | "computer_cannot_take"
    | "shared_chat_on_computer";
  message: string;
  cause?: unknown;
}> {}

/** What the page tells the user for each way a chat request failed. */
export const CHAT_REQUEST_ERROR_TRANSLATION_KEYS = {
  answer_not_sent: "chat.replyKept.notSent",
  preparation_failed: "chat.sendErrorPreparationFailed",
  connection_failed: "chat.sendErrorConnectionFailed",
  timed_out: "chat.sendErrorTimedOut",
  not_started: "chat.sendErrorNotStarted",
  computer_cannot_take: "chat.localRun.refusalHarnessUnavailable",
  shared_chat_on_computer:
    "errors.apiCodes.chatShareLocalRunUnavailableWhileCoworking",
} as const satisfies Record<ChatRequestError["kind"], TranslationKey>;

/** Until the server accepts a new message, the composer owns its retry. */
export class DraftSendFailure extends TaggedError("DraftSendFailure")<{
  cause: Error;
  delivery: ChatUndelivered;
  message: string;
}> {}

/** The chat changed while the message was on its way; sending it again helps. */
export const isChatChangedRefusal = (error: unknown): boolean =>
  chatRefusal(error)?.code === CHAT_HISTORY_CHANGED_ERROR_CODE;

/** SDK transport wrappers retain the typed cause; replay may lose it. */
const findCause = <T extends Error>(
  error: unknown,
  matches: (value: Error) => value is T,
): T | undefined => {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    if (matches(current)) {
      return current;
    }
    seen.add(current);
    current = current.cause;
  }
  return undefined;
};

export const findChatRequestError = (error: unknown) =>
  findCause(error, (cause) => ChatRequestError.is(cause));
export const findDraftSendFailure = (error: unknown) =>
  findCause(error, (cause) => DraftSendFailure.is(cause));

/** Body-read errors acquire an SDK wrapper after response headers arrive. */
export const normalizeChatStreamError = (error: Error): Error => {
  const seen = new Set<Error>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    if (ChatRequestError.is(current)) {
      return error;
    }
    if (current instanceof DOMException && current.name === "TimeoutError") {
      return new ChatRequestError({
        kind: "timed_out",
        message: "Chat stream timed out",
        cause: current,
      });
    }
    seen.add(current);
    current = current.cause;
  }
  return error;
};

/**
 * The anonymized-boundary refusal an error carries: the code of the refused
 * request, or the one a stored turn's failure spells in its message.
 */
const chatTransportErrorCode = (
  error: Error,
): ChatTransportErrorCode | undefined => {
  const refused = chatRefusal(error)?.code;
  return (
    CHAT_TRANSPORT_ERROR_CODES.find((code) => code === refused) ??
    parseChatTransportErrorMessage(error.message)?.code
  );
};

/** Whether the member can send the refused message without anonymization. */
export const offersSendWithoutAnonymization = (error: Error): boolean => {
  const code = chatTransportErrorCode(error);
  return code !== undefined && CHAT_TRANSPORT_ERROR_OFFERS_RAW_SEND[code];
};

type ChatErrorTranslationKey =
  | AIFailureTranslationKey
  | (typeof CHAT_TRANSPORT_ERROR_KEYS)[ChatTransportErrorCode]
  | "chat.sendError"
  | (typeof CHAT_REQUEST_ERROR_TRANSLATION_KEYS)[ChatRequestError["kind"]];

/** What the chat tells the member about a failed chat request: in the
 *  thread, or in the notice beside the composer a refused message went back
 *  to. */
export const chatErrorTranslationKey = (
  error: Error,
): ChatErrorTranslationKey => {
  const requestError = findChatRequestError(error);
  if (requestError !== undefined) {
    return CHAT_REQUEST_ERROR_TRANSLATION_KEYS[requestError.kind];
  }
  const transportCode = chatTransportErrorCode(error);
  if (transportCode !== undefined) {
    return CHAT_TRANSPORT_ERROR_KEYS[transportCode];
  }
  // An unknown kind keeps the chat's own copy, which points to support.
  const kind = aiErrorKindFromMessage(error.message);
  if (kind !== undefined && kind !== "unknown") {
    return AI_FAILURE_ERROR_KEYS[AI_FAILURE_CODES[kind]];
  }
  return "chat.sendError";
};
