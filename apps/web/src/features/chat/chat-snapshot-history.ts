import { EventType, uiMessagesToWire } from "@tanstack/ai";
import type { StreamChunk, UIMessage as StreamUIMessage } from "@tanstack/ai";
import type { UIMessage } from "@tanstack/ai-client";
import { panic } from "better-result";

import { ownEntry } from "@stll/api-contract/own-key";
import { keyReasoningSteps } from "@stll/api-contract/reasoning-steps";
import { pushEach } from "@stll/collections";

type SnapshotChunk = Extract<
  StreamChunk,
  { type: EventType.MESSAGES_SNAPSHOT }
>;
type SnapshotMessage = SnapshotChunk["messages"][number];
type ReasoningSnapshotMessage = Extract<SnapshotMessage, { role: "reasoning" }>;

// TanStack's wire discriminator for Anthropic's opaque redacted thinking.
const REDACTED_THINKING_ID_PREFIX = "redacted_thinking-";

/**
 * A snapshot's messages with every message the page posted put back where
 * the page held it.
 *
 * The server's snapshot is the engine's history, which leaves out what the
 * model is never shown: an answer that failed before any output, a turn a
 * new message replaced, messages compaction folded away. The client replaces
 * its messages with a snapshot, so those would vanish from the page until a
 * reload. A posted message missing from the snapshot goes back ahead of the
 * next posted message the snapshot holds; it carries its `parts`, which the
 * client takes as they are.
 */
export const keepPostedMessages = (
  posted: readonly UIMessage[],
  snapshot: readonly SnapshotMessage[],
): SnapshotMessage[] => {
  const inSnapshot = new Set(snapshot.map(({ id }) => id));
  if (posted.every(({ id }) => inSnapshot.has(id))) {
    return [...snapshot];
  }
  const postedIndex = new Map(posted.map(({ id }, index) => [id, index]));
  const restored: SnapshotMessage[] = [];
  const restore = (from: number, to: number) => {
    for (const message of posted.slice(from, to)) {
      if (!inSnapshot.has(message.id)) {
        switch (message.role) {
          case "activity": {
            if (
              message.parts.length !== 1 ||
              message.parts.at(0)?.type !== "activity"
            ) {
              panic(
                "An activity message must contain exactly one activity part",
              );
            }
            pushEach(
              restored,
              uiMessagesToWire([message], { includeActivity: true }),
            );
            continue;
          }
          case "assistant":
          case "system":
          case "user":
            // The client reads `parts`; keep the narrowed wire role.
            restored.push({ ...message, role: message.role, content: "" });
            break;
          default:
            message.role satisfies never;
            panic(`Unhandled posted role: ${String(message.role)}`);
        }
      }
    }
  };
  let next = 0;
  let afterLastPosted = 0;
  for (const message of snapshot) {
    const at = postedIndex.get(message.id);
    if (at !== undefined && at >= next) {
      restore(next, at);
      next = at + 1;
    }
    restored.push(message);
    if (at !== undefined) {
      afterLastPosted = restored.length;
    }
  }
  const tail = restored.splice(afterLastPosted);
  restore(next, posted.length);
  pushEach(restored, tail);
  return restored;
};

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** The provider signature a reasoning message carries: the AG-UI field, or
 *  TanStack's metadata copy of it. */
const reasoningSignature = ({
  encryptedValue,
  metadata,
}: ReasoningSnapshotMessage): string | undefined => {
  const tanstack: unknown = metadata?.["tanstack"];
  return (
    nonEmptyString(encryptedValue) ??
    nonEmptyString(
      typeof tanstack === "object" && tanstack !== null
        ? Reflect.get(tanstack, "signature")
        : undefined,
    )
  );
};

/**
 * A snapshot's messages with each reasoning message as an assistant message
 * holding its thinking part, and every thinking part keyed to its own SDK
 * reasoning step.
 *
 * The client turns a snapshot's reasoning into thinking parts without a step
 * key, and the next thinking step streamed onto that answer takes over the
 * first such part. A snapshot closes a run at an interrupt, so the reasoning
 * of the run that continues the answer is always a new step, and adopting
 * would overwrite the earlier step's reasoning on the page while the stored
 * thread keeps both. A message a subagent owns is left to the client's
 * subagent handling.
 */
export const keepReasoningSteps = (
  snapshot: readonly SnapshotMessage[],
): SnapshotMessage[] => {
  const kept = snapshot.map((message): SnapshotMessage => {
    if (message.role !== "reasoning" || message.subagentRunId !== undefined) {
      return message;
    }
    const signature = reasoningSignature(message);
    const settled = {
      id: message.id,
      parts:
        message.content === "" && signature === undefined
          ? []
          : [
              {
                content: message.content,
                type: "thinking",
                ...(message.id.startsWith(REDACTED_THINKING_ID_PREFIX)
                  ? { redacted: true }
                  : {}),
                ...(signature === undefined ? {} : { signature }),
              },
            ],
      role: "assistant",
      ...(message.metadata === undefined ? {} : { metadata: message.metadata }),
    } as const satisfies StreamUIMessage;
    // AG-UI requires `content`; the client reads `parts`.
    return { ...settled, content: "" };
  });
  // The client keeps a snapshot message's own part objects, so the keys
  // reach the parts it renders and streams onto.
  keyReasoningSteps(kept);
  return kept;
};

/**
 * Which events replace the page's messages, per event type: an upstream event
 * added or renamed fails the typecheck until it is decided here.
 */
const REPLACES_MESSAGES = {
  ACTIVITY_DELTA: false,
  ACTIVITY_SNAPSHOT: false,
  CUSTOM: false,
  MESSAGES_SNAPSHOT: true,
  RAW: false,
  REASONING_ENCRYPTED_VALUE: false,
  REASONING_END: false,
  REASONING_MESSAGE_CHUNK: false,
  REASONING_MESSAGE_CONTENT: false,
  REASONING_MESSAGE_END: false,
  REASONING_MESSAGE_START: false,
  REASONING_START: false,
  RUN_ERROR: false,
  RUN_FINISHED: false,
  RUN_STARTED: false,
  STATE_DELTA: false,
  STATE_SNAPSHOT: false,
  STEP_FINISHED: false,
  STEP_STARTED: false,
  SUBAGENT_ERROR: false,
  SUBAGENT_FINISHED: false,
  SUBAGENT_STARTED: false,
  TEXT_MESSAGE_CHUNK: false,
  TEXT_MESSAGE_CONTENT: false,
  TEXT_MESSAGE_END: false,
  TEXT_MESSAGE_START: false,
  TOOL_CALL_ARGS: false,
  TOOL_CALL_CHUNK: false,
  TOOL_CALL_END: false,
  TOOL_CALL_RESULT: false,
  TOOL_CALL_START: false,
} as const satisfies Record<StreamChunk["type"], boolean>;

/**
 * Whether an event of `type` replaces the page's messages. The type is read
 * off the wire, so a newer server can send one this table does not name: an
 * unknown type passes through unchanged.
 */
const replacesMessages = (type: string): boolean =>
  ownEntry(REPLACES_MESSAGES, type) ?? false;

/**
 * `source` with every snapshot keeping the messages the page posted and the
 * step of every reasoning it carries.
 *
 * @yields Each chunk of `source`, a snapshot with the posted messages and the
 * reasoning steps kept.
 */
export const keepPostedMessagesInSnapshots = async function* (
  posted: readonly UIMessage[],
  source: AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk> {
  for await (const chunk of source) {
    if (!replacesMessages(chunk.type)) {
      yield chunk;
      continue;
    }
    if (chunk.type !== EventType.MESSAGES_SNAPSHOT) {
      panic(`${chunk.type} replaces messages but is not a snapshot`);
    }
    yield {
      ...chunk,
      messages: keepPostedMessages(posted, keepReasoningSteps(chunk.messages)),
    };
  }
};
