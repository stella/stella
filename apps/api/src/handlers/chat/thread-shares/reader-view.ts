import { EventType } from "@tanstack/ai";
import type { StreamChunk, StreamDurability } from "@tanstack/ai";
import { panic } from "better-result";

import type { ClientMessage } from "@/api/handlers/chat/message-page";

// What a reader a thread is shared with sees of it, beside what its owner
// sees: the same messages and the same answer as it forms, without anything
// only the owner can act on (approval prompts, a run's resume state) or that
// describes the owner's own session (provider state, usage, client tools).

/**
 * What a reader's stream does with each event of a running answer: `pass` it
 * as the owner gets it, `strip` it to its identity, or `drop` it. Total over
 * the SDK's events, so a new event needs a decision here.
 */
const READER_STREAM_EVENT = {
  // The answer's text, its tool calls and their results, as stored messages
  // show them to the reader too.
  [EventType.TEXT_MESSAGE_START]: "pass",
  [EventType.TEXT_MESSAGE_CONTENT]: "pass",
  [EventType.TEXT_MESSAGE_END]: "pass",
  [EventType.TEXT_MESSAGE_CHUNK]: "pass",
  [EventType.TOOL_CALL_START]: "pass",
  [EventType.TOOL_CALL_ARGS]: "pass",
  [EventType.TOOL_CALL_END]: "pass",
  [EventType.TOOL_CALL_CHUNK]: "pass",
  [EventType.TOOL_CALL_RESULT]: "pass",
  [EventType.REASONING_START]: "pass",
  [EventType.REASONING_MESSAGE_START]: "pass",
  [EventType.REASONING_MESSAGE_CONTENT]: "pass",
  [EventType.REASONING_MESSAGE_END]: "pass",
  [EventType.REASONING_MESSAGE_CHUNK]: "pass",
  [EventType.REASONING_END]: "pass",
  [EventType.STEP_STARTED]: "pass",
  [EventType.STEP_FINISHED]: "pass",
  [EventType.SUBAGENT_STARTED]: "pass",
  [EventType.SUBAGENT_FINISHED]: "pass",
  [EventType.SUBAGENT_ERROR]: "pass",
  [EventType.RUN_STARTED]: "pass",
  // A compacted prefix of the same content events.
  [EventType.MESSAGES_SNAPSHOT]: "pass",
  // The run's end and failure, without what rides on them: the outcome
  // carries the owner's pending approvals, the rest usage and provider
  // details of the owner's session.
  [EventType.RUN_FINISHED]: "strip",
  [EventType.RUN_ERROR]: "strip",
  // Provider-encrypted state that continues the owner's run, not content.
  [EventType.REASONING_ENCRYPTED_VALUE]: "drop",
  // Application state and provider passthrough: nothing a reader renders.
  [EventType.STATE_SNAPSHOT]: "drop",
  [EventType.STATE_DELTA]: "drop",
  [EventType.ACTIVITY_SNAPSHOT]: "drop",
  [EventType.ACTIVITY_DELTA]: "drop",
  [EventType.RAW]: "drop",
  // Named events carry what the owner's session acts on: approval and
  // client-tool requests, steering, secrets and connector prompts, turn
  // handovers, and what the owner's computer reports. The reader's view of
  // their content arrives with the stored messages once the turn settles.
  [EventType.CUSTOM]: "drop",
} as const satisfies Record<StreamChunk["type"], "pass" | "strip" | "drop">;

/** One event of a running answer as a reader receives it, or null. */
export const readerStreamChunk = (chunk: StreamChunk): StreamChunk | null => {
  const decision = READER_STREAM_EVENT[chunk.type];
  switch (decision) {
    case "drop":
      return null;
    case "pass":
      return chunk;
    case "strip":
      if (chunk.type === EventType.RUN_FINISHED) {
        return {
          type: chunk.type,
          threadId: chunk.threadId,
          runId: chunk.runId,
          ...(chunk.timestamp === undefined
            ? {}
            : { timestamp: chunk.timestamp }),
        };
      }
      if (chunk.type === EventType.RUN_ERROR) {
        return {
          type: chunk.type,
          message: chunk.message,
          ...(chunk.code === undefined ? {} : { code: chunk.code }),
          ...(chunk.timestamp === undefined
            ? {}
            : { timestamp: chunk.timestamp }),
        };
      }
      return panic(`A stripped stream event has no shape: ${chunk.type}`);
    default:
      decision satisfies never;
      return panic("Unhandled reader stream decision");
  }
};

/**
 * A rejoined run's delivery as a reader receives it: the same offsets, so a
 * reconnect resumes where it left off, with each event passed through
 * {@link readerStreamChunk}. A viewer never produces, so append stays refused.
 */
export const readerRunReplay = (
  replay: StreamDurability,
): StreamDurability => ({
  ...replay,
  async *read(offset, signal) {
    for await (const entry of replay.read(offset, signal)) {
      const chunk = readerStreamChunk(entry.chunk);
      if (chunk !== null) {
        yield { offset: entry.offset, chunk };
      }
    }
  },
  snapshot: async () =>
    (await replay.snapshot()).flatMap((entry) => {
      const chunk = readerStreamChunk(entry.chunk);
      return chunk === null ? [] : [{ offset: entry.offset, chunk }];
    }),
});

/**
 * A page's messages as a reader sees them: without the resume state a turn
 * awaiting its owner stores on its answer (the approvals it waits on), which
 * only the owner can answer. Settlement stores it on the message alone; no
 * stream event carries it.
 */
export const readerVisibleMessages = (
  messages: readonly ClientMessage[],
): ClientMessage[] =>
  messages.map((message) => {
    if (
      message.metadata === undefined ||
      message.metadata.resumeSnapshot === undefined
    ) {
      return message;
    }
    const { resumeSnapshot: _ownerResumeState, ...metadata } = message.metadata;
    return { ...message, metadata };
  });
