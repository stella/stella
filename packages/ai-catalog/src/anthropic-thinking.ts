import type { BYOKModelIdByProvider } from "./index";

/**
 * How a Claude model takes thinking on the Messages API: it sizes its own, or
 * it needs a token budget. Every offered model has a row. Whether thinking can
 * be turned off is not repeated here: the model's effort list says so.
 * https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
 */
export const ANTHROPIC_THINKING_FORMS = {
  "claude-sonnet-5-6": "adaptive",
  "claude-sonnet-5-5": "adaptive",
  "claude-sonnet-5": "adaptive",
  "claude-fable-5-2": "adaptive",
  "claude-fable-5-1": "adaptive",
  "claude-fable-5": "adaptive",
  "claude-opus-5-6": "adaptive",
  "claude-opus-5-5": "adaptive",
  "claude-opus-5": "adaptive",
  "claude-opus-4-8": "adaptive",
  "claude-opus-4-7": "adaptive",
  "claude-sonnet-4-6": "adaptive",
  "claude-opus-4-6": "adaptive",
  "claude-haiku-5-5": "adaptive",
  "claude-haiku-4-5-20251001": "budget",
} as const satisfies Record<
  BYOKModelIdByProvider["anthropic"],
  "adaptive" | "budget"
>;

export type AnthropicThinkingSupport =
  | { form: "adaptive"; canTurnOff: boolean }
  | { form: "budget"; canTurnOff: true };
