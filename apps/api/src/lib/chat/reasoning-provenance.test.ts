import {
  convertMessagesToModelMessages,
  modelMessagesToUIMessages,
  StreamProcessor,
} from "@tanstack/ai";
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import type { ReasoningProvenance } from "@stll/ai-catalog";
import { isUnsupportedChatPart } from "@stll/api-contract/chat-unsupported-part";

import { encodeStoredChatContent } from "@/api/db/stored-chat-part-codec";
import {
  applyChatPartPersistenceBudget,
  chatMessageContentFromMessage,
  chatMessageFromPersisted,
  isChatPart,
  isIncomingChatPart,
  isProviderVisibleChatPart,
  restoreServerOwnedChatParts,
  toPersistableChatMessage,
  toPersistedChatMessageContentV3,
} from "@/api/handlers/chat/chat-message-parts";
import {
  createAnswerReasoningStamp,
  stampReasoningProvenance,
} from "@/api/handlers/chat/reasoning-provenance-stamp";
import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";
import { toSafeId } from "@/api/lib/branded-types";
import { buildClosedTranscript } from "@/api/lib/chat/closed-transcript";
import { reasoningProvenanceForSignature } from "@/api/lib/chat/reasoning-provenance";
import { buildWireSnapshot } from "@/api/tests/helpers/chat-fixtures";

const message = (parts: ChatPart[]): ChatMessage => ({
  id: "019eb9fa-c91f-7000-9b9c-9365977dda78",
  role: "assistant",
  parts,
});
const laterMessage = (parts: ChatPart[]): ChatMessage => ({
  id: "019eb9fa-c91f-7000-9b9c-9365977dda79",
  role: "assistant",
  parts,
});
const userMessage = (id: string, content: string): ChatMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", content }],
});
const model = { provider: "openai", modelId: "gpt-6.1-sol" } as const;
const anthropicModel = {
  provider: "anthropic",
  modelId: "claude-opus-5",
} as const;
const signature = JSON.stringify({
  id: "rs_1",
  encrypted_content: "encrypted",
});
const thinking = { type: "thinking", content: "Summary", signature } as const;
/** Provenance of a catalogued model; these fixtures never use an unlisted one. */
const knownProvenance = (
  options: Parameters<typeof reasoningProvenanceForSignature>[0],
) =>
  reasoningProvenanceForSignature(options) ??
  panic(`No reasoning capabilities for ${options.modelId}`);

describe("reasoning provenance survives transcript boundaries", () => {
  test("new reasoning keeps its producing model through persistence, reload, model conversion and wire snapshots", () => {
    const stamped = stampReasoningProvenance({
      message: message([thinking]),
      model,
      initialMessages: [],
    });
    const provenance = {
      provider: model.provider,
      model: model.modelId,
      format: "openai-encrypted-content",
    } as const satisfies ReasoningProvenance;
    expect(stamped.parts.at(0)).toEqual({ ...thinking, provenance });
    const persistable = toPersistableChatMessage({
      ...stamped,
      id: toSafeId<"chatMessage">(stamped.id),
    });
    const reloaded = chatMessageFromPersisted({
      id: persistable.id,
      role: persistable.role,
      content: toPersistedChatMessageContentV3({ data: persistable.parts }),
    });
    const converted = convertMessagesToModelMessages([reloaded]);
    expect(converted.at(0)?.thinking?.at(0)).toEqual<unknown>({
      content: thinking.content,
      signature,
      provenance,
    });
    const hydrated = modelMessagesToUIMessages(converted);
    expect(hydrated.at(0)?.parts.at(0)).toEqual<unknown>({
      ...thinking,
      provenance,
    });
    const client = new StreamProcessor();
    client.processChunk(buildWireSnapshot(hydrated));
    expect(client.getMessages().at(0)?.parts.at(0)).toEqual<unknown>({
      ...thinking,
      provenance,
    });
  });

  test("historical reasoning without provenance remains incompatible when an assistant resumes", () => {
    const initial = message([thinking]);
    const resumed = message([
      thinking,
      {
        type: "thinking",
        content: "New summary",
        signature: JSON.stringify({ id: "rs_2", encrypted_content: "new" }),
      },
    ]);
    const stamped = stampReasoningProvenance({
      message: resumed,
      model,
      initialMessages: [initial],
    });
    expect(stamped.parts.at(0)).toEqual(thinking);
    expect(stamped.parts.at(1)).toMatchObject({
      provenance: {
        provider: "openai",
        model: model.modelId,
        format: "openai-encrypted-content",
      },
    });
  });

  test("rehydrated reasoning keeps its earlier identity when the SDK reconstructs the part", () => {
    const provenance = knownProvenance({ ...model, signature });
    const initial = message([{ ...thinking, provenance }]);
    const stamped = stampReasoningProvenance({
      message: message([thinking]),
      model: { provider: "anthropic", modelId: "claude-opus-5" },
      initialMessages: [initial],
    });
    expect(stamped.parts.at(0)).toEqual({ ...thinking, provenance });
  });

  test.each([
    { signed: "signed", signature: "first-signature" },
    { signed: "unsigned", signature: undefined },
  ])(
    "$signed reasoning carries the model that wrote it when another goes on",
    ({ signature: firstSignature }) => {
      const first = {
        provider: "google",
        modelId: "gemini-3.6-flash",
      } as const;
      const second = {
        provider: "google",
        modelId: "gemini-3.8-flash",
      } as const;
      const stored = { type: "thinking", content: "Stored" } as const;
      const firstThought = {
        type: "thinking",
        content: "First",
        ...(firstSignature === undefined ? {} : { signature: firstSignature }),
      } as const;
      const answers = createAnswerReasoningStamp([message([stored])]);
      const neverRead = () => panic("One model writes the answer");
      answers.answerWith(first);
      answers.beforeChunk(neverRead);
      answers.answerWith(second);
      answers.beforeChunk(() => message([stored, firstThought]));
      answers.beforeChunk(neverRead);
      const { parts } = answers.stamp(
        message([
          stored,
          firstThought,
          { type: "thinking", content: "Second" },
        ]),
        second,
      );
      expect(
        parts.map((part) =>
          part.type === "thinking" ? part.provenance?.model : part.type,
        ),
      ).toEqual([undefined, first.modelId, second.modelId]);
    },
  );

  test("reasoning keeps its model when the next one is relieved before it writes", () => {
    const first = { provider: "google", modelId: "gemini-3.6-flash" } as const;
    const silent = { provider: "google", modelId: "gemini-3.7-flash" } as const;
    const last = { provider: "google", modelId: "gemini-3.8-flash" } as const;
    const firstThought = { type: "thinking", content: "First" } as const;
    const answers = createAnswerReasoningStamp([]);
    answers.answerWith(first);
    answers.answerWith(silent);
    answers.answerWith(last);
    answers.beforeChunk(() => message([firstThought]));
    const { parts } = answers.stamp(
      message([firstThought, { type: "thinking", content: "Last" }]),
      last,
    );
    expect(
      parts.map((part) =>
        part.type === "thinking" ? part.provenance?.model : part.type,
      ),
    ).toEqual([first.modelId, last.modelId]);
  });

  test("reasoning keeps its model when the next one ends before it writes", () => {
    const first = { provider: "google", modelId: "gemini-3.6-flash" } as const;
    const silent = { provider: "google", modelId: "gemini-3.8-flash" } as const;
    const answers = createAnswerReasoningStamp([]);
    answers.answerWith(first);
    answers.beforeChunk(() => panic("One model writes the answer"));
    answers.answerWith(silent);
    const { parts } = answers.stamp(
      message([{ type: "thinking", content: "First" }]),
      silent,
    );
    expect(parts.at(0)).toMatchObject({ provenance: { model: first.modelId } });
  });

  test("the same words of two models keep each model", () => {
    const first = { provider: "google", modelId: "gemini-3.6-flash" } as const;
    const second = { provider: "google", modelId: "gemini-3.8-flash" } as const;
    const words = { type: "thinking", content: "Let me think." } as const;
    const answers = createAnswerReasoningStamp([]);
    answers.answerWith(first);
    answers.answerWith(second);
    answers.beforeChunk(() => message([words, words]));
    const { parts } = answers.stamp(message([words, words, words]), second);
    expect(
      parts.map((part) =>
        part.type === "thinking" ? part.provenance?.model : part.type,
      ),
    ).toEqual([first.modelId, first.modelId, second.modelId]);
  });

  test("the same words after a labelled thought are the new model's", () => {
    const second = { provider: "google", modelId: "gemini-3.8-flash" } as const;
    const words = { type: "thinking", content: "Let me think." } as const;
    const labelled = {
      ...words,
      provenance: knownProvenance({
        provider: "google",
        modelId: "gemini-3.6-flash",
      }),
    };
    const { parts } = stampReasoningProvenance({
      message: message([labelled, words]),
      model: second,
      initialMessages: [message([labelled])],
    });
    expect(parts.at(0)).toEqual(labelled);
    expect(parts.at(1)).toMatchObject({
      provenance: { model: second.modelId },
    });
  });

  test("a thought that grew answers for itself alone", () => {
    const first = { provider: "google", modelId: "gemini-3.6-flash" } as const;
    const second = { provider: "google", modelId: "gemini-3.8-flash" } as const;
    const stored = {
      type: "thinking",
      content: "Let me think.",
      provenance: knownProvenance(first),
    } as const;
    const { parts } = stampReasoningProvenance({
      message: message([
        { type: "thinking", content: "Let me think. More." },
        { type: "thinking", content: "Let me think." },
      ]),
      model: second,
      initialMessages: [message([stored])],
    });
    expect(parts).toMatchObject([
      { provenance: { model: first.modelId } },
      { provenance: { model: second.modelId } },
    ]);
  });

  test("a signed call keeps the model that made it when another goes on", () => {
    const first = { provider: "google", modelId: "gemini-3.6-flash" } as const;
    const second = { provider: "google", modelId: "gemini-3.8-flash" } as const;
    const call = (id: string): ChatPart => ({
      type: "tool-call",
      id,
      name: "boe_get_law",
      arguments: "{}",
      state: "input-complete",
      metadata: { thoughtSignature: `signature-${id}` },
    });
    const answers = createAnswerReasoningStamp([]);
    answers.answerWith(first);
    answers.answerWith(second);
    answers.beforeChunk(() => message([call("first")]));
    const { parts } = answers.stamp(
      message([call("first"), call("second")]),
      second,
    );
    expect(parts).toMatchObject([
      { metadata: { reasoningProvenance: { model: first.modelId } } },
      { metadata: { reasoningProvenance: { model: second.modelId } } },
    ]);
  });

  test("adopting an unsigned historical part during streaming never invents its provenance", () => {
    const initial = message([{ type: "thinking", content: "Historical" }]);
    const resumed = message([
      { type: "thinking", content: "Historical continued" },
      { type: "thinking", content: "New", signature },
    ]);
    const stamped = stampReasoningProvenance({
      message: resumed,
      model,
      initialMessages: [initial],
    });
    expect(stamped.parts.at(0)).toEqual(resumed.parts.at(0));
    expect(stamped.parts.at(1)).toMatchObject({
      provenance: {
        provider: "openai",
        model: model.modelId,
        format: "openai-encrypted-content",
      },
    });
  });

  test("Google tool signatures carry provenance without changing calls or their outputs", () => {
    const call = {
      type: "tool-call",
      id: "call_1",
      name: "mcp__search",
      arguments: "{}",
      state: "complete",
      output: { text: "found" },
      metadata: { thoughtSignature: "signed" },
    } as const;
    const stamped = stampReasoningProvenance({
      message: message([call]),
      model: { provider: "google", modelId: "gemini-3.8-flash" },
      initialMessages: [],
    });
    expect(stamped.parts.at(0)).toEqual({
      ...call,
      metadata: {
        ...call.metadata,
        reasoningProvenance: {
          provider: "google",
          model: "gemini-3.8-flash",
          format: "google-thought-signature",
        },
      },
    });
  });

  test("a newly emitted id-only OpenAI item records its actual replay format", () => {
    expect(
      reasoningProvenanceForSignature({
        ...model,
        signature: JSON.stringify({ id: "rs_1" }),
      }),
    ).toEqual({
      provider: "openai",
      model: model.modelId,
      format: "openai-item-id",
    });
  });

  test("malformed provenance cannot cross the persisted-part boundary", () => {
    for (const provenance of [
      {
        provider: "other",
        model: model.modelId,
        format: "openai-encrypted-content",
      },
      { provider: "openai", model: "", format: "openai-encrypted-content" },
      { provider: "openai", model: model.modelId, format: "unknown" },
    ]) {
      expect(isChatPart({ ...thinking, provenance })).toBe(false);
    }
    expect(isChatPart(thinking)).toBe(true);
  });

  test("stored reasoning with a future provenance remains unread and round trips exactly", () => {
    const content = structuredClone(
      toPersistedChatMessageContentV3({ data: [thinking] }),
    );
    const stored = content.data.at(0) ?? panic("Stored reasoning is missing");
    const provenance = {
      provider: "openai",
      model: model.modelId,
      format: "future-replay-format",
      futureSecret: "stored-only",
    };
    Reflect.set(stored, "provenance", provenance);
    const reloaded = chatMessageFromPersisted({
      id: toSafeId<"chatMessage">("019eb9fa-c91f-7000-9b9c-9365977dda78"),
      role: "assistant",
      content,
    });
    expect(reloaded.parts).toHaveLength(1);
    expect(reloaded.parts.every(isUnsupportedChatPart)).toBe(true);
    expect(reloaded.parts.some(isProviderVisibleChatPart)).toBe(false);
    const converted = convertMessagesToModelMessages([reloaded]);
    expect(converted.at(0)?.thinking).toBeUndefined();
    const modelInput = JSON.stringify(converted);
    expect(modelInput).not.toContain("stored-only");
    expect(modelInput).not.toContain("future-replay-format");
    expect(
      encodeStoredChatContent(chatMessageContentFromMessage(reloaded)),
    ).toEqual(content);
  });

  test("client reasoning is replaced with the server-owned sequence without a rich-output budget", () => {
    const provenance = knownProvenance({ ...model, signature });
    const trusted = { ...thinking, provenance };
    const text = { type: "text", content: "Visible answer" } as const;
    expect(isIncomingChatPart(trusted)).toBe(false);
    expect(
      restoreServerOwnedChatParts({
        persistedParts: [trusted, text],
        incomingParts: [{ ...trusted, content: "forged" }, text],
      }),
    ).toEqual([trusted, text]);
    expect(applyChatPartPersistenceBudget([trusted, text])).toMatchObject({
      parts: [trusted, text],
      richPartBytes: 0,
      richPartCount: 0,
    });
  });
});

describe("historical reasoning identity never crosses messages without a signature", () => {
  test("a reused step id keeps its own provenance and replays only until the next user message", () => {
    const historicalProvenance = knownProvenance({
      ...model,
      signature,
    });
    const historical = message([
      { ...thinking, provenance: historicalProvenance },
      { type: "text", content: "Earlier answer" },
    ]);
    const current = {
      type: "thinking",
      content: "Current thinking",
      signature: "current-turn-signature",
    } as const;
    const initialMessages = [
      userMessage("019eb9fa-c91f-7000-9b9c-9365977dda70", "First"),
      historical,
      userMessage("019eb9fa-c91f-7000-9b9c-9365977dda71", "Second"),
    ];
    const stamped = stampReasoningProvenance({
      message: laterMessage([current, { type: "text", content: "Answer" }]),
      model: anthropicModel,
      initialMessages,
    });
    const currentProvenance = {
      provider: "anthropic",
      model: anthropicModel.modelId,
      format: "anthropic-thinking-signature",
    } as const;
    expect(currentProvenance).not.toEqual(historicalProvenance);
    expect(stamped.parts.at(0)).toEqual({
      ...current,
      provenance: currentProvenance,
    });
    const replay = (messages: ChatMessage[]) =>
      buildClosedTranscript({
        messages: convertMessagesToModelMessages(messages),
        target: { provider: "anthropic", modelId: anthropicModel.modelId },
        onReasoningDropped: () => {},
      });
    const turn = [...initialMessages, stamped];
    expect(replay(turn).flatMap((entry) => entry.thinking ?? [])).toMatchObject(
      [{ content: current.content, signature: current.signature }],
    );
    const next = replay([
      ...turn,
      userMessage("019eb9fa-c91f-7000-9b9c-9365977dda72", "Third"),
    ]);
    expect(next.flatMap((entry) => entry.thinking ?? [])).toEqual([]);
    expect(next.map(({ content }) => content)).toContain("Answer");
  });

  test("unsigned reasoning never adopts provenance by step id from another message", () => {
    const historical = message([
      {
        type: "thinking",
        content: "Historical",
        provenance: knownProvenance(model),
      },
    ]);
    const stamped = stampReasoningProvenance({
      message: laterMessage([{ type: "thinking", content: "Current" }]),
      model: anthropicModel,
      initialMessages: [historical],
    });
    expect(stamped.parts.at(0)).toEqual({
      type: "thinking",
      content: "Current",
      provenance: knownProvenance(anthropicModel),
    });
  });

  test("unsigned reasoning keeps provenance by its step position within its owning message", () => {
    const firstProvenance = knownProvenance(model);
    const stepProvenance = knownProvenance(anthropicModel);
    const owning = message([
      { type: "thinking", content: "First", provenance: firstProvenance },
      { type: "thinking", content: "Second", provenance: stepProvenance },
    ]);
    // The SDK keys steps internally: the continued message holds every step,
    // in step order.
    const stamped = stampReasoningProvenance({
      message: message([
        { type: "thinking", content: "First" },
        { type: "thinking", content: "Second continued" },
      ]),
      model,
      initialMessages: [owning],
    });
    expect(stamped.parts).toEqual([
      { type: "thinking", content: "First", provenance: firstProvenance },
      {
        type: "thinking",
        content: "Second continued",
        provenance: stepProvenance,
      },
    ]);
  });

  test("signed reasoning keeps its provenance from an equal signature in another message", () => {
    const provenance = knownProvenance({ ...model, signature });
    const stamped = stampReasoningProvenance({
      message: laterMessage([thinking]),
      model: anthropicModel,
      initialMessages: [message([{ ...thinking, provenance }])],
    });
    expect(stamped.parts.at(0)).toEqual({ ...thinking, provenance });
  });
});

describe("reasoning from models outside the catalog", () => {
  test("reasoning from a model the catalog does not describe stays unreplayable instead of failing the turn", () => {
    const unlisted = { provider: "openai", modelId: "unlisted-model" } as const;
    expect(reasoningProvenanceForSignature({ ...unlisted, signature })).toBe(
      undefined,
    );
    const call = {
      type: "tool-call",
      id: "call_1",
      name: "mcp__search",
      arguments: "{}",
      state: "complete",
      metadata: { thoughtSignature: "signed" },
    } as const;
    const stamped = stampReasoningProvenance({
      message: laterMessage([thinking, call]),
      model: unlisted,
      initialMessages: [],
    });
    expect(stamped.parts).toEqual([thinking, call]);
  });
});
