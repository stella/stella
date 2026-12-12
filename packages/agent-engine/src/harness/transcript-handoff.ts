import type { ModelMessage } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_STEER_TOOL,
  chatLocalRunSteerInputSchema,
} from "@stll/api-contract/chat-run-target";
import { MAX_RUN_MESSAGES } from "@stll/api-contract/desktop-runner";

import { HarnessStartError } from "./adapter";

/**
 * Turning the portable stella transcript (the `ModelMessage`s a run starts
 * with) into the prompt that opens a harness session. A conversation may
 * change engine or harness between turns, so a session that cannot be
 * resumed starts from this text alone.
 *
 * Approach adapted from t3code (MIT): provider switches hand over a bounded
 * summary of the history instead of the native session.
 */

const contentPartSchema = v.union([
  v.object({ type: v.literal("text"), content: v.string() }),
  v.object({ type: v.picklist(["image", "audio", "video", "document"]) }),
]);

const transcriptMessageSchema = v.object({
  role: v.picklist(["user", "assistant", "tool"]),
  content: v.nullable(v.union([v.string(), v.array(contentPartSchema)])),
  toolCalls: v.optional(
    v.array(
      v.object({
        id: v.optional(v.string()),
        function: v.object({ name: v.string(), arguments: v.string() }),
      }),
    ),
  ),
  /** On a tool message: the call it answers. */
  toolCallId: v.optional(v.string()),
});

/**
 * What a turn reads of each transcript message: a TanStack `ModelMessage`
 * satisfies it, and a transcript that arrives over a wire is checked against
 * it before a turn starts, so nothing the handoff reads is assumed.
 */
export const harnessTranscriptSchema = v.array(transcriptMessageSchema);
export type HarnessTranscriptMessage = v.InferOutput<
  typeof transcriptMessageSchema
>;
type ContentPart = v.InferOutput<typeof contentPartSchema>;
type MessageContent = HarnessTranscriptMessage["content"];

/** Whole-handoff budget; the newest history is kept, the oldest dropped. */
const HANDOFF_MAX_BYTES = 64 * 1024;
/** Per-message budget, so the newest message always fits. */
const MESSAGE_MAX_BYTES = 16 * 1024;
/** Per tool-call budget so one large call cannot crowd out the turns. */
const TOOL_MAX_BYTES = 2 * 1024;

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;

const truncateBytes = (text: string, maxBytes: number): string => {
  if (byteLength(text) <= maxBytes) {
    return text;
  }
  // Streaming decode holds back a character the cut split, instead of
  // replacing it with U+FFFD; a U+FFFD already in the text is kept.
  const kept = new TextDecoder().decode(
    encoder.encode(text).subarray(0, maxBytes),
    { stream: true },
  );
  return `${kept} [truncated]`;
};

/** Attachments are named but not transferred; the prompt is text only. */
const contentPartText = (part: ContentPart): string => {
  switch (part.type) {
    case "text":
      return part.content;
    case "image":
    case "audio":
    case "video":
    case "document":
      return `[${part.type} attachment not carried over]`;
    default:
      part satisfies never;
      return panic("Unhandled content part in a harness transcript");
  }
};

const contentText = (content: MessageContent): string => {
  if (content === null) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  return content.map(contentPartText).join("\n");
};

/** Only what the user typed, without the attachment placeholders. */
const typedText = (content: MessageContent): string => {
  if (content === null) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  return content
    .flatMap((part) => (part.type === "text" ? [part.content] : []))
    .join("\n");
};

type ToolCall = NonNullable<HarnessTranscriptMessage["toolCalls"]>[number];

const steerArgumentsSchema = v.pipe(
  v.string(),
  v.parseJson(),
  chatLocalRunSteerInputSchema,
);

/**
 * What the member wrote, when the call is a message they steered a running
 * turn with (`CHAT_LOCAL_RUN_STEER_TOOL`); `null` for any other call.
 */
const steeredText = ({ function: call }: ToolCall): string | null => {
  if (call.name !== CHAT_LOCAL_RUN_STEER_TOOL) {
    return null;
  }
  const parsed = v.safeParse(steerArgumentsSchema, call.arguments);
  return parsed.success ? parsed.output.text.trim() : null;
};

/**
 * Text a message contributes to the handoff, as one or more blocks.
 * Provider reasoning (`thinking`) belongs to the session that produced it and
 * is never handed to another harness. A message the member steered the turn
 * with is theirs, so it reads as a `User:` block where the turn took it,
 * between what the assistant had done by then and what it did after, not as
 * a call the assistant made.
 */
const messageBlocks = (
  message: HarnessTranscriptMessage,
  steerCallIds: ReadonlySet<string>,
): string[] => {
  const text = contentText(message.content).trim();
  switch (message.role) {
    case "user":
      return text === "" ? [] : [`User: ${text}`];
    case "assistant": {
      const blocks: string[] = [];
      let lines: string[] = text === "" ? [] : [text];
      const flush = () => {
        if (lines.length > 0) {
          blocks.push(`Assistant: ${lines.join("\n")}`);
          lines = [];
        }
      };
      for (const toolCall of message.toolCalls ?? []) {
        const said = steeredText(toolCall);
        if (said === null) {
          const { name, arguments: args } = toolCall.function;
          lines.push(`[tool ${name} ${truncateBytes(args, TOOL_MAX_BYTES)}]`);
        } else if (said !== "") {
          flush();
          blocks.push(`User: ${said}`);
        }
      }
      flush();
      return blocks;
    }
    case "tool":
      // A steered message's delivery receipt says nothing the block above
      // did not.
      if (
        message.toolCallId !== undefined &&
        steerCallIds.has(message.toolCallId)
      ) {
        return [];
      }
      return text === ""
        ? []
        : [`[tool result ${truncateBytes(text, TOOL_MAX_BYTES)}]`];
    default:
      message.role satisfies never;
      return panic("Unhandled message role in a harness transcript");
  }
};

/** The ids of every steered-message call in the history. */
const steerCallIdsOf = (
  history: readonly HarnessTranscriptMessage[],
): Set<string> =>
  new Set(
    history.flatMap((message) =>
      (message.toolCalls ?? []).flatMap((toolCall) =>
        toolCall.id !== undefined && steeredText(toolCall) !== null
          ? [toolCall.id]
          : [],
      ),
    ),
  );

const BLOCK_SEPARATOR = "\n\n";
const OMITTED_MARKER = "[earlier messages omitted]";

/** The history, newest kept first; the whole string fits the budget. */
const renderHistory = (
  history: readonly HarnessTranscriptMessage[],
): string | null => {
  const blocks: string[] = [];
  const separatorBytes = byteLength(BLOCK_SEPARATOR);
  // Reserved up front, so the marker fits whenever it is needed.
  const budget =
    HANDOFF_MAX_BYTES - byteLength(OMITTED_MARKER) - separatorBytes;
  let used = 0;
  let omitted = false;
  const steerCallIds = steerCallIdsOf(history);
  // Rendered newest first, so a long history stops rendering at the budget.
  for (const message of history.toReversed()) {
    if (omitted) {
      break;
    }
    for (const block of messageBlocks(message, steerCallIds).toReversed()) {
      const bounded = truncateBytes(block, MESSAGE_MAX_BYTES);
      const size =
        byteLength(bounded) + (blocks.length === 0 ? 0 : separatorBytes);
      if (used + size > budget) {
        omitted = true;
        break;
      }
      used += size;
      blocks.push(bounded);
    }
  }
  if (blocks.length === 0) {
    return null;
  }
  if (omitted) {
    blocks.push(OMITTED_MARKER);
  }
  return blocks.toReversed().join(BLOCK_SEPARATOR);
};

/**
 * `resumed`: the native session already holds the history, so only the new
 * user message is sent. `standalone`: the history travels in the prompt.
 */
type TurnPromptMode = "resumed" | "standalone";

type BuildTurnPromptOptions = {
  transcript: readonly HarnessTranscriptMessage[];
  mode: TurnPromptMode;
};

/**
 * A turn's prompt in its two parts: the chat's earlier messages as stella
 * hands them over (`null` when the session holds them, or there are none),
 * and the member's request, the chat's last message, as they wrote it.
 */
export type HarnessTurnParts = { history: string | null; request: string };

export const buildTurnParts = ({
  transcript,
  mode,
}: BuildTurnPromptOptions): Result<HarnessTurnParts, HarnessStartError> => {
  const last = transcript.at(-1);
  // Attachments are only named in the prompt, so they cannot be the request.
  if (last?.role !== "user" || typedText(last.content).trim() === "") {
    return Result.err(
      new HarnessStartError({
        reason: "invalid_transcript",
        message:
          "A harness turn needs a transcript that ends with a user message with text.",
      }),
    );
  }
  const request = contentText(last.content).trim();
  return Result.ok({
    history: mode === "resumed" ? null : renderHistory(transcript.slice(0, -1)),
    request,
  });
};

/** The handed-over history as the text that opens a session. */
export const handoffText = (history: string) =>
  `The conversation so far:\n\n${history}`;

/** The turn's prompt as one text: the handed-over history, then the request. */
export const buildTurnPrompt = (
  options: BuildTurnPromptOptions,
): Result<string, HarnessStartError> =>
  buildTurnParts(options).map(({ history, request }) =>
    history === null
      ? request
      : `${handoffText(history)}\n\nCurrent request:\n${request}`,
  );

type CompactContentResult = {
  readonly content: ModelMessage["content"];
  readonly changed: boolean;
};

const compactMessageContent = (
  content: ModelMessage["content"],
  maxBytes: number,
): CompactContentResult => {
  if (content === null) {
    return { content: null, changed: false };
  }
  if (typeof content === "string") {
    const bounded = truncateBytes(content, maxBytes);
    return { content: bounded, changed: bounded !== content };
  }
  const compactedParts: Extract<ModelMessage["content"], readonly unknown[]> =
    [];
  let remainingBytes = maxBytes;
  let changed = false;
  for (const part of content) {
    if (part.type === "text") {
      if (remainingBytes <= 0) {
        changed = true;
        continue;
      }
      const bounded = truncateBytes(part.content, remainingBytes);
      if (bounded !== part.content) {
        changed = true;
      }
      remainingBytes -= byteLength(bounded);
      compactedParts.push({ ...part, content: bounded });
    } else {
      changed = true;
      const placeholder = `[${part.type} attachment not carried over]`;
      if (remainingBytes > 0) {
        remainingBytes -= byteLength(placeholder);
        compactedParts.push({ type: "text", content: placeholder });
      }
    }
  }
  return { content: compactedParts, changed };
};

const compactSteerArguments = (
  rawArguments: string,
  text: string,
): { readonly arguments: string; readonly changed: boolean } => {
  if (byteLength(rawArguments) <= MESSAGE_MAX_BYTES) {
    return { arguments: rawArguments, changed: false };
  }
  const boundedText = truncateBytes(text, MESSAGE_MAX_BYTES);
  return {
    arguments: JSON.stringify({ text: boundedText }),
    changed: true,
  };
};

/**
 * Uniformly project historical messages to portable transcript fields before
 * either size path: strips provider reasoning (`thinking`), duplicate
 * `structuredOutput`, and UI metadata, removes steer delivery receipts, and
 * enforces call/result referential integrity (dropping leading or interior
 * orphan `tool` results whose `toolCallId` has no preceding assistant call).
 */
const sanitizeHistoricalTranscript = (
  history: readonly ModelMessage[],
): readonly ModelMessage[] => {
  const steerCallIds = steerCallIdsOf(history);
  const seenCallIds = new Set<string>();
  const sanitized: ModelMessage[] = [];
  for (const message of history) {
    if (message.role === "user") {
      sanitized.push({
        role: "user",
        content: message.content,
      });
      continue;
    }
    if (message.role === "assistant") {
      const toolCalls = message.toolCalls?.map((toolCall) => {
        if (toolCall.id !== "" && steeredText(toolCall) === null) {
          seenCallIds.add(toolCall.id);
        }
        return {
          id: toolCall.id,
          type: toolCall.type,
          function: {
            name: toolCall.function.name,
            arguments: toolCall.function.arguments,
          },
        };
      });
      sanitized.push({
        role: "assistant",
        content: message.content,
        ...(toolCalls === undefined ? {} : { toolCalls }),
      });
      continue;
    }
    // `tool` role: drop steer receipts and orphan results without a matching call.
    if (
      message.toolCallId === undefined ||
      steerCallIds.has(message.toolCallId) ||
      !seenCallIds.has(message.toolCallId)
    ) {
      continue;
    }
    sanitized.push({
      role: "tool",
      content: message.content,
      toolCallId: message.toolCallId,
      ...(message.name === undefined ? {} : { name: message.name }),
    });
  }
  return sanitized;
};

const compactHistoricalMessage = (
  message: ModelMessage,
  steerCallIds: ReadonlySet<string>,
): { readonly message: ModelMessage | null; readonly changed: boolean } => {
  if (message.role === "tool") {
    if (
      message.toolCallId !== undefined &&
      steerCallIds.has(message.toolCallId)
    ) {
      return { message: null, changed: false };
    }
    const compacted = compactMessageContent(message.content, TOOL_MAX_BYTES);
    return {
      message: {
        role: "tool",
        content: compacted.content,
        ...(message.toolCallId === undefined
          ? {}
          : { toolCallId: message.toolCallId }),
        ...(message.name === undefined ? {} : { name: message.name }),
      },
      changed: compacted.changed,
    };
  }
  if (message.role === "assistant") {
    const compacted = compactMessageContent(message.content, MESSAGE_MAX_BYTES);
    let changed = compacted.changed;
    const toolCalls = message.toolCalls?.map((toolCall) => {
      const said = steeredText(toolCall);
      if (said !== null) {
        const steer = compactSteerArguments(toolCall.function.arguments, said);
        if (steer.changed) {
          changed = true;
        }
        return {
          id: toolCall.id,
          type: toolCall.type,
          function: {
            name: toolCall.function.name,
            arguments: steer.arguments,
          },
        };
      }
      const boundedArgs = truncateBytes(
        toolCall.function.arguments,
        TOOL_MAX_BYTES,
      );
      if (boundedArgs !== toolCall.function.arguments) {
        changed = true;
      }
      return {
        id: toolCall.id,
        type: toolCall.type,
        function: {
          name: toolCall.function.name,
          arguments: boundedArgs,
        },
      };
    });
    // Project only portable transcript fields so provider reasoning
    // (`thinking`), duplicate `structuredOutput`, and UI metadata never bloat
    // or cross a handoff.
    return {
      message: {
        role: "assistant",
        content: compacted.content,
        ...(toolCalls === undefined ? {} : { toolCalls }),
      },
      changed,
    };
  }
  const compacted = compactMessageContent(message.content, MESSAGE_MAX_BYTES);
  return {
    message: {
      role: "user",
      content: compacted.content,
    },
    changed: compacted.changed,
  };
};

type CompactedTurnGroup = {
  readonly messages: readonly ModelMessage[];
  readonly changed: boolean;
};

const groupHistoricalTurns = (
  history: readonly ModelMessage[],
): readonly (readonly ModelMessage[])[] => {
  const groups: ModelMessage[][] = [];
  let current: ModelMessage[] = [];
  for (const message of history) {
    if (message.role === "user") {
      if (current.length > 0) {
        groups.push(current);
      }
      current = [message];
      continue;
    }
    // Never open a group with an orphan tool result that has no preceding call.
    if (current.length === 0 && message.role === "tool") {
      continue;
    }
    current.push(message);
  }
  if (current.length > 0) {
    groups.push(current);
  }
  return groups;
};

export type BoundHarnessTranscriptOptions = {
  readonly messages: readonly ModelMessage[];
  /** Maximum messages the envelope may carry (including the latest request). */
  readonly maxMessages?: number;
  /** Admission predicate checking whether `candidate` fits the wire envelope. */
  readonly fits?: (candidate: readonly ModelMessage[]) => boolean;
};

export type BoundHarnessTranscriptResult = {
  readonly messages: readonly ModelMessage[];
  /** True when earlier turns or oversized historical payloads were omitted. */
  readonly trimmed: boolean;
};

/**
 * Bound a portable chat transcript upstream of desktop `run.start` admission.
 * Preserves the latest user message intact, compacts oversized historical tool
 * and attachment payloads without leaking provider reasoning, groups history
 * into complete user-led turns, and selects the largest contiguous recent
 * suffix that satisfies both `maxMessages` and `fits`.
 */
export const boundHarnessTranscript = ({
  messages,
  maxMessages = MAX_RUN_MESSAGES,
  fits = () => true,
}: BoundHarnessTranscriptOptions): BoundHarnessTranscriptResult => {
  const latest = messages.at(-1);
  if (latest === undefined) {
    return { messages: [], trimmed: false };
  }
  const limit = Math.max(1, Math.floor(maxMessages));
  const history = messages.slice(0, -1);
  // Uniformly sanitize historical messages (portable fields + call/result
  // integrity) before either the fast path or compaction so small and large
  // transcripts obey identical sanitization rules.
  const sanitizedHistory = sanitizeHistoricalTranscript(history);
  const sanitizedMessages = [...sanitizedHistory, latest];
  if (sanitizedMessages.length <= limit && fits(sanitizedMessages)) {
    return { messages: sanitizedMessages, trimmed: false };
  }
  if (sanitizedHistory.length === 0 || limit === 1 || !fits([latest])) {
    return { messages: [latest], trimmed: sanitizedHistory.length > 0 };
  }
  const steerCallIds = steerCallIdsOf(sanitizedHistory);
  const compactedGroups: CompactedTurnGroup[] = [];
  const rawGroups = groupHistoricalTurns(sanitizedHistory);
  for (const group of rawGroups) {
    const kept: ModelMessage[] = [];
    let changed = false;
    for (const message of group) {
      const compacted = compactHistoricalMessage(message, steerCallIds);
      if (compacted.changed) {
        changed = true;
      }
      if (compacted.message !== null) {
        kept.push(compacted.message);
      }
    }
    if (kept.length > 0) {
      compactedGroups.push({ messages: kept, changed });
    }
  }
  // Keep only the newest complete turn groups that can fit within `limit - 1`.
  const eligibleFromTail: CompactedTurnGroup[] = [];
  let messageCount = 0;
  for (const group of compactedGroups.toReversed()) {
    if (messageCount + group.messages.length > limit - 1) {
      break;
    }
    eligibleFromTail.push(group);
    messageCount += group.messages.length;
  }
  const eligibleGroups = eligibleFromTail.toReversed();
  const droppedByCount = eligibleGroups.length < compactedGroups.length;
  // Binary search the largest trailing suffix of complete turn groups that fits.
  let lo = 0;
  let hi = eligibleGroups.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidateHistory = eligibleGroups
      .slice(eligibleGroups.length - mid)
      .flatMap((group) => group.messages);
    if (fits([...candidateHistory, latest])) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const keptGroups = eligibleGroups.slice(eligibleGroups.length - lo);
  const selected = [...keptGroups.flatMap((group) => group.messages), latest];
  const trimmed =
    droppedByCount ||
    lo < eligibleGroups.length ||
    keptGroups.some((group) => group.changed);
  return { messages: selected, trimmed };
};
