import { Result } from "better-result";

import {
  API_VALIDATION_ERROR_CODE,
  CHAT_MESSAGE_EMPTY_ERROR_CODE,
} from "@stll/api-contract";
import { DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH } from "@stll/api-contract/desktop-runner-answers";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  type ChatMessageMarkdown,
  normalizeChatMessageHtml,
} from "@/api/lib/markdown/chat-message";

/**
 * The words a running turn is handed for the message `html`, read as a sent
 * message's are (`normalizeChatMessageHtml`): the turn, and the answer that
 * shows the message, get the member's text, never the composer's markup.
 * Words that read as nothing, or as more than a turn takes, are refused as a
 * send refuses an empty message: nothing is handed over.
 */
export const steerTextOf = (
  html: string,
  accessibleWorkspaceIds: readonly string[],
): Result<ChatMessageMarkdown, HandlerError<422>> => {
  const { text } = normalizeChatMessageHtml(html, accessibleWorkspaceIds);
  if (text === "") {
    return Result.err(
      new HandlerError({
        code: CHAT_MESSAGE_EMPTY_ERROR_CODE,
        status: 422,
        message: "Chat message has no text",
        hint: "Send text.",
        retryable: false,
      }),
    );
  }
  if (text.length > DESKTOP_RUNNER_MAX_INPUT_TEXT_LENGTH) {
    return Result.err(
      new HandlerError({
        code: API_VALIDATION_ERROR_CODE,
        status: 422,
        message: "Chat message is longer than a running turn takes",
        hint: "Queue the message as the next one.",
        retryable: false,
      }),
    );
  }
  return Result.ok(text);
};
