/**
 * What a turn that rewrites stored history asks for: `regenerate` answers the
 * latest user message again; `edit` replaces one of the user's own messages
 * (named by `truncateAfterMessageId`) and drops every later turn.
 */
export const CHAT_TURN_INTENT = {
  edit: "edit",
  regenerate: "regenerate",
} as const;

export type ChatTurnIntent =
  (typeof CHAT_TURN_INTENT)[keyof typeof CHAT_TURN_INTENT];

export const CHAT_RUN_MODE = { agent: "agent" } as const;
export type ChatRunMode = (typeof CHAT_RUN_MODE)[keyof typeof CHAT_RUN_MODE];
