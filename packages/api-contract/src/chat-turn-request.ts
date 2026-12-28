import type { AskUserOutput } from "./chat-ask-user";

/**
 * What a turn that rewrites stored history asks for: `regenerate` answers the
 * latest user message again; `edit` replaces one of the user's own messages
 * (named by `truncateAfterMessageId`) and drops every later turn;
 * `answer-again` gives an answered question another answer (`answerAgain`)
 * and drops everything the assistant wrote after asking it.
 */
export const CHAT_TURN_INTENT = {
  answerAgain: "answer-again",
  edit: "edit",
  regenerate: "regenerate",
} as const;

export type ChatTurnIntent =
  (typeof CHAT_TURN_INTENT)[keyof typeof CHAT_TURN_INTENT];

/**
 * The question an `answer-again` request answers, and its new answer. The
 * request's own message carries only the id the answered message is stored
 * under: the server rebuilds its content from the stored message named here.
 */
export type ChatAnswerAgain<TMessageId extends string = string> = {
  /** The stored assistant message that asked. */
  messageId: TMessageId;
  toolCallId: string;
  output: AskUserOutput;
};

export const CHAT_RUN_MODE = { agent: "agent" } as const;
export type ChatRunMode = (typeof CHAT_RUN_MODE)[keyof typeof CHAT_RUN_MODE];
