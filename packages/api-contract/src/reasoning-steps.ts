import { EventType, StreamProcessor } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai";
import { copyThinkingStepOf } from "@tanstack/ai/client";
import { panic } from "better-result";

// A message as the SDK holds it, or as it arrives in a snapshot's JSON: only
// its thinking parts are read.
type ReasoningStepMessage = { id: string; role: string };

type ThinkingPart = Extract<UIMessage["parts"][number], { type: "thinking" }>;

const isThinkingPart = (part: unknown): part is ThinkingPart =>
  typeof part === "object" &&
  part !== null &&
  Reflect.get(part, "type") === "thinking" &&
  typeof Reflect.get(part, "content") === "string";

/**
 * Gives each thinking part of `messages` that arrived without one (stored,
 * or rebuilt from JSON) the SDK's own reasoning-step key, in place.
 *
 * The SDK keys a thinking part by the reasoning step that wrote it and keeps
 * the key internal. The next reasoning step streamed onto a message takes
 * over the first keyless thinking part, so a run that continues an answer
 * would write its reasoning over a stored step's. Each part is replayed as
 * the SDK's reasoning events, one reasoning message per part, and the key
 * the SDK gives the replayed part is copied onto it.
 */
export const keyReasoningSteps = (
  messages: readonly ReasoningStepMessage[],
): void => {
  for (const message of messages) {
    const parts: unknown = Reflect.get(message, "parts");
    const stored = Array.isArray(parts) ? parts.filter(isThinkingPart) : [];
    if (message.role !== "assistant" || stored.length === 0) {
      continue;
    }
    const replay = new StreamProcessor();
    for (const [index, part] of stored.entries()) {
      // Live recovery streams number steps as <answer>-reasoning-<n>.
      // Reusing a live key would overwrite the stored part on continuation.
      const messageId = `stll:stored-reasoning:${message.id}:${index}`;
      replay.processChunk({
        type: EventType.REASONING_MESSAGE_START,
        messageId,
        role: "reasoning",
      });
      replay.processChunk({
        type: EventType.REASONING_MESSAGE_CONTENT,
        messageId,
        delta: part.content,
      });
      replay.processChunk({ type: EventType.REASONING_MESSAGE_END, messageId });
    }
    const keyed = replay
      .getMessages()
      .flatMap((replayed) =>
        replayed.parts.filter((part) => part.type === "thinking"),
      );
    for (const [index, part] of stored.entries()) {
      copyThinkingStepOf(
        keyed.at(index) ?? panic("A thinking part lost its reasoning replay"),
        part,
      );
    }
  }
};
