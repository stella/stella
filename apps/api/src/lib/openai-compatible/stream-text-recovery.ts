import { EventType } from "@tanstack/ai";
import type { AdapterYieldChunk } from "@tanstack/ai";
import { panic } from "better-result";

import { pushEach } from "@stll/collections";

import {
  createTextRecovery,
  TEXT_RECOVERY_MODE,
} from "@/api/lib/openai-compatible/text-recovery";
import type {
  RecoveredSegment,
  TextRecovery,
  TextRecoveryOptions,
} from "@/api/lib/openai-compatible/text-recovery";

export type TextRecoveryStreamOptions = TextRecoveryOptions & {
  /** Id for each recovered tool call; an input so the transform is deterministic. */
  newToolCallId: () => string;
};

/** Some members type `type` as a string literal rather than an `EventType` member. */
type ChunkType = AdapterYieldChunk["type"];

type EventMeta = { model?: string; timestamp?: number };

/** Derived events carry the model and clock of the chunk that caused them. */
const metaOf = (chunk: AdapterYieldChunk): EventMeta => ({
  ...(chunk.model === undefined ? {} : { model: chunk.model }),
  ...(chunk.timestamp === undefined ? {} : { timestamp: chunk.timestamp }),
});

type ToolCallEventsArgs = {
  call: Extract<RecoveredSegment, { type: "tool-call" }>;
  toolCallId: string;
  parentMessageId: string;
  meta: EventMeta;
};

/** A recovered call in the shape the adapter gives a structured one. */
const toolCallEvents = ({
  call,
  toolCallId,
  parentMessageId,
  meta,
}: ToolCallEventsArgs): AdapterYieldChunk[] => {
  const args = JSON.stringify(call.arguments);
  return [
    {
      type: EventType.TOOL_CALL_START,
      toolCallId,
      toolCallName: call.name,
      parentMessageId,
      ...meta,
    },
    { type: EventType.TOOL_CALL_ARGS, toolCallId, delta: args, ...meta },
    {
      type: EventType.TOOL_CALL_END,
      toolCallId,
      toolCallName: call.name,
      args,
      input: call.arguments,
      ...meta,
    },
  ];
};

type OpenMessage = { type: "closed" } | { type: "open"; messageId: string };

type ActiveRecovery =
  | { type: "idle" }
  | { type: "active"; recovery: TextRecovery; messageId: string };

/**
 * Feeds the adapter's assistant text through `createTextRecovery` and
 * re-emits it as text, reasoning and tool-call events. A text message opens
 * only when there is text to emit; a text and a reasoning message are never
 * open at the same time. Every other chunk passes through in order, including
 * structured tool calls and the server's own reasoning events. When a call is
 * recovered, a `stop` finish reason becomes `tool_calls`.
 */
export async function* withTextRecovery(
  chunks: AsyncIterable<AdapterYieldChunk>,
  { initialMode, offeredTools, newToolCallId }: TextRecoveryStreamOptions,
): AsyncGenerator<AdapterYieldChunk> {
  let nextMode = initialMode;
  let active: ActiveRecovery = { type: "idle" };
  let text: OpenMessage = { type: "closed" };
  let reasoning: OpenMessage = { type: "closed" };
  let reasoningCount = 0;
  let recoveredCalls = 0;
  /** Emitted text per message id, for the `content` accumulator. */
  const emittedText = new Map<string, string>();

  const closeText = (meta: EventMeta): AdapterYieldChunk[] => {
    if (text.type === "closed") {
      return [];
    }
    const { messageId } = text;
    text = { type: "closed" };
    return [{ type: EventType.TEXT_MESSAGE_END, messageId, ...meta }];
  };

  const closeReasoning = (meta: EventMeta): AdapterYieldChunk[] => {
    if (reasoning.type === "closed") {
      return [];
    }
    const { messageId } = reasoning;
    reasoning = { type: "closed" };
    return [
      { type: EventType.REASONING_MESSAGE_END, messageId, ...meta },
      { type: EventType.REASONING_END, messageId, ...meta },
    ];
  };

  const emitSegment = (
    segment: RecoveredSegment,
    messageId: string,
    meta: EventMeta,
  ): AdapterYieldChunk[] => {
    switch (segment.type) {
      case "text": {
        const opening: AdapterYieldChunk[] = closeReasoning(meta);
        if (text.type === "closed") {
          text = { type: "open", messageId };
          opening.push({
            type: EventType.TEXT_MESSAGE_START,
            messageId,
            role: "assistant",
            ...meta,
          });
        }
        const content = (emittedText.get(messageId) ?? "") + segment.text;
        emittedText.set(messageId, content);
        return [
          ...opening,
          {
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId,
            delta: segment.text,
            content,
            ...meta,
          },
        ];
      }
      case "reasoning": {
        const opening: AdapterYieldChunk[] = closeText(meta);
        let reasoningId: string;
        if (reasoning.type === "open") {
          reasoningId = reasoning.messageId;
        } else {
          reasoningCount += 1;
          reasoningId = `${messageId}-reasoning-${reasoningCount}`;
          reasoning = { type: "open", messageId: reasoningId };
          opening.push(
            {
              type: EventType.REASONING_START,
              messageId: reasoningId,
              ...meta,
            },
            {
              type: EventType.REASONING_MESSAGE_START,
              messageId: reasoningId,
              role: "reasoning",
              ...meta,
            },
          );
        }
        return [
          ...opening,
          {
            type: EventType.REASONING_MESSAGE_CONTENT,
            messageId: reasoningId,
            delta: segment.text,
            ...meta,
          },
        ];
      }
      case "tool-call":
        recoveredCalls += 1;
        return [
          ...closeReasoning(meta),
          ...toolCallEvents({
            call: segment,
            toolCallId: newToolCallId(),
            parentMessageId: messageId,
            meta,
          }),
        ];
      default:
        segment satisfies never;
        return panic("Unhandled recovered segment");
    }
  };

  const emitSegments = (
    segments: readonly RecoveredSegment[],
    messageId: string,
    meta: EventMeta,
  ): AdapterYieldChunk[] =>
    segments.flatMap((segment) => emitSegment(segment, messageId, meta));

  /** Ends the active recovery and closes whatever message is open. */
  const flush = (meta: EventMeta): AdapterYieldChunk[] => {
    const flushed: AdapterYieldChunk[] = [];
    if (active.type === "active") {
      const { recovery, messageId } = active;
      active = { type: "idle" };
      pushEach(flushed, emitSegments(recovery.end(), messageId, meta));
    }
    return [...flushed, ...closeText(meta), ...closeReasoning(meta)];
  };

  for await (const chunk of chunks) {
    switch (chunk.type) {
      case EventType.TEXT_MESSAGE_START:
        break;
      case EventType.TEXT_MESSAGE_CONTENT: {
        if (active.type === "idle") {
          active = {
            type: "active",
            recovery: createTextRecovery({
              initialMode: nextMode,
              offeredTools,
            }),
            messageId: chunk.messageId,
          };
          // Only the first message continues a reasoning block the prompt opened.
          nextMode = TEXT_RECOVERY_MODE.text;
        }
        yield* emitSegments(
          active.recovery.push(chunk.delta),
          active.messageId,
          metaOf(chunk),
        );
        break;
      }
      case EventType.TEXT_MESSAGE_END:
        yield* flush(metaOf(chunk));
        break;
      case EventType.REASONING_START:
      case EventType.REASONING_MESSAGE_START:
      case EventType.REASONING_MESSAGE_CHUNK:
        // Server-extracted reasoning: close ours so two messages never overlap.
        yield* closeText(metaOf(chunk));
        yield* closeReasoning(metaOf(chunk));
        yield chunk;
        break;
      case EventType.RUN_FINISHED:
        yield* flush(metaOf(chunk));
        yield recoveredCalls > 0 && chunk.finishReason === "stop"
          ? { ...chunk, finishReason: "tool_calls" }
          : chunk;
        break;
      case EventType.RUN_ERROR:
        yield* flush(metaOf(chunk));
        yield chunk;
        break;
      // The Chat Completions adapter streams text only as TEXT_MESSAGE_CONTENT,
      // so the shorthand chunk passes through like every non-text event.
      case EventType.TEXT_MESSAGE_CHUNK:
      case "TOOL_CALL_START" satisfies ChunkType:
      case EventType.TOOL_CALL_ARGS:
      case "TOOL_CALL_END" satisfies ChunkType:
      case EventType.TOOL_CALL_CHUNK:
      case EventType.TOOL_CALL_RESULT:
      case EventType.STATE_SNAPSHOT:
      case EventType.STATE_DELTA:
      case EventType.MESSAGES_SNAPSHOT:
      case "ACTIVITY_SNAPSHOT" satisfies ChunkType:
      case "ACTIVITY_DELTA" satisfies ChunkType:
      case EventType.RAW:
      case "CUSTOM" satisfies ChunkType:
      case EventType.RUN_STARTED:
      case EventType.STEP_STARTED:
      case EventType.STEP_FINISHED:
      case EventType.REASONING_MESSAGE_CONTENT:
      case EventType.REASONING_MESSAGE_END:
      case EventType.REASONING_END:
      case EventType.REASONING_ENCRYPTED_VALUE:
      case EventType.SUBAGENT_STARTED:
      case EventType.SUBAGENT_FINISHED:
      case EventType.SUBAGENT_ERROR:
        yield chunk;
        break;
      default:
        chunk satisfies never;
        panic("Unhandled stream chunk type");
    }
  }
  yield* flush({});
}
