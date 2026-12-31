import type { ChatMiddleware, ModelMessage } from "@tanstack/ai";
import {
  buildBlockOrder,
  orderedAssistantBlocks,
} from "@tanstack/ai/adapter-internals";

import { arrayOrEmpty } from "@/api/lib/array";

/**
 * Whether a text a model wrote says anything. Models put blank lines between
 * their thinking and a tool call; an answer is stored, and sent to a model,
 * without them. Both read this, so a step reads the same while its turn runs
 * and in every later turn.
 */
export const isAnswerText = (text: string): boolean => text.trim().length > 0;

/** An assistant message without its blank texts, or `null` when that was all
 *  it held. Returns the same message when it has none. */
const withoutBlankText = (message: ModelMessage): ModelMessage | null => {
  if (message.role !== "assistant" || typeof message.content !== "string") {
    return message;
  }
  const { blockOrder: _order, ...unordered } = message;
  const blocks = orderedAssistantBlocks(message);
  const kept = blocks?.filter(
    (block) => block.type !== "text" || isAnswerText(block.text),
  );
  if (kept === undefined) {
    if (isAnswerText(message.content)) {
      return message;
    }
  } else if (kept.length === blocks?.length) {
    return message;
  }
  const text = arrayOrEmpty(kept)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  if (
    text.length === 0 &&
    arrayOrEmpty(message.toolCalls).length === 0 &&
    arrayOrEmpty(message.thinking).length === 0
  ) {
    return null;
  }
  // The blocks that remain may stand in the default order, which has no map.
  const blockOrder = buildBlockOrder(
    arrayOrEmpty(kept).map((block) =>
      block.type === "tool-call"
        ? { type: block.type, id: block.toolCall.id }
        : block,
    ),
  );
  return {
    ...unordered,
    content: text.length === 0 ? null : text,
    ...(blockOrder === undefined ? {} : { blockOrder }),
  };
};

/** `messages` without the blank texts of its answers. Returns the same array
 *  when there are none. */
export const withoutBlankAnswerText = (
  messages: readonly ModelMessage[],
): readonly ModelMessage[] => {
  const copy = messages
    .map(withoutBlankText)
    .filter((message) => message !== null);
  return copy.length === messages.length &&
    copy.every((message, index) => message === messages[index])
    ? messages
    : copy;
};

/** Leaves blank answer texts out of each provider request. The stream and the
 *  stored answer read the canonical messages, which stay as they are. */
export const blankAnswerTextMiddleware: ChatMiddleware = {
  name: "stella-blank-answer-text",
  onConfig: (_context, config) => {
    const provider = config.providerMessages ?? config.messages;
    const kept = withoutBlankAnswerText(provider);
    return kept === provider ? undefined : { providerMessages: [...kept] };
  },
};
