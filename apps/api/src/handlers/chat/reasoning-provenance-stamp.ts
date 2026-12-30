import { getModelReasoningCapabilities } from "@stll/ai-catalog";
import type {
  OrganizationAIProvider,
  ReasoningProvenance,
} from "@stll/ai-catalog";

import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";
import { reasoningProvenanceForSignature } from "@/api/lib/chat/reasoning-provenance";
import { isRecord } from "@/api/lib/type-guards";

type ProducingModel = { provider: OrganizationAIProvider; modelId: string };

type StampReasoningProvenanceOptions<
  TMessage extends { id: string; parts: ChatPart[] },
> = {
  message: TMessage;
  model: ProducingModel;
  initialMessages: readonly ChatMessage[];
};

/** Stamp only output created by this run; missing historical provenance stays missing. */
export const stampReasoningProvenance = <
  TMessage extends { id: string; parts: ChatPart[] },
>({
  message,
  model,
  initialMessages,
}: StampReasoningProvenanceOptions<TMessage>): TMessage => {
  const known = getModelReasoningCapabilities(model.modelId) !== null;
  type ThinkingPart = Extract<ChatPart, { type: "thinking" }>;
  const previousThinkingBySignature = new Map<string, ThinkingPart>();
  const owningMessageThinking: ThinkingPart[] = [];
  const owningUnsignedByContent = new Map<string, ThinkingPart[]>();
  /** Each earlier call with the provenance it is stored under, if any. */
  const previousCalls = new Map<string, unknown>();
  for (const initial of initialMessages) {
    const isOwning = initial.id === message.id;
    for (const part of initial.parts) {
      if (part.type === "tool-call") {
        previousCalls.set(
          part.id,
          isRecord(part.metadata)
            ? part.metadata["reasoningProvenance"]
            : undefined,
        );
        continue;
      }
      if (part.type !== "thinking") {
        continue;
      }
      if (
        part.signature !== undefined &&
        !previousThinkingBySignature.has(part.signature)
      ) {
        previousThinkingBySignature.set(part.signature, part);
      }
      if (isOwning) {
        owningMessageThinking.push(part);
        if (part.signature === undefined) {
          const same = owningUnsignedByContent.get(part.content) ?? [];
          same.push(part);
          owningUnsignedByContent.set(part.content, same);
        }
      }
    }
  }
  /**
   * The stored part an unsigned one continues: the one with its words, else
   * the one at its place. Each stored part answers for one, so the same words
   * again are a new thought.
   */
  const answered = new Set<ThinkingPart>();
  const takeOwnedUnsigned = (
    content: string,
    index: number,
  ): ThinkingPart | undefined => {
    const atPlace = owningMessageThinking.at(index);
    const stored = [
      ...(owningUnsignedByContent.get(content) ?? []),
      ...(atPlace === undefined || atPlace.signature !== undefined
        ? []
        : [atPlace]),
    ].find((candidate) => !answered.has(candidate));
    if (stored !== undefined) {
      answered.add(stored);
    }
    return stored;
  };
  let thinkingIndex = 0;
  const parts = message.parts.map((part): ChatPart => {
    if (part.type === "tool-call") {
      if (previousCalls.has(part.id)) {
        const provenance = previousCalls.get(part.id);
        return provenance === undefined || !isRecord(part.metadata)
          ? part
          : {
              ...part,
              metadata: { ...part.metadata, reasoningProvenance: provenance },
            };
      }
      if (
        !known ||
        model.provider !== "google" ||
        !isRecord(part.metadata) ||
        typeof part.metadata["thoughtSignature"] !== "string"
      ) {
        return part;
      }
      return {
        ...part,
        metadata: {
          ...part.metadata,
          reasoningProvenance: {
            provider: model.provider,
            model: model.modelId,
            format: "google-thought-signature",
          } satisfies ReasoningProvenance,
        },
      };
    }
    if (part.type !== "thinking") {
      return part;
    }
    // A signature is the only identity that survives across messages.
    // Content is reused by later turns (under another model), so unsigned
    // parts adopt provenance only from the message that owns them.
    const previous =
      part.signature === undefined
        ? takeOwnedUnsigned(part.content, thinkingIndex)
        : previousThinkingBySignature.get(part.signature);
    thinkingIndex += 1;
    if (part.provenance !== undefined) {
      return part;
    }
    if (previous !== undefined) {
      return previous.provenance === undefined
        ? part
        : { ...part, provenance: previous.provenance };
    }
    const provenance = reasoningProvenanceForSignature({
      provider: model.provider,
      modelId: model.modelId,
      ...(part.signature === undefined ? {} : { signature: part.signature }),
    });
    return provenance === undefined ? part : { ...part, provenance };
  });
  return { ...message, parts };
};

/**
 * Stamps an answer that several models may write in turn. Each model's
 * reasoning carries that model: what the answer holds when another model takes
 * over is stamped before the new model adds to it.
 */
export const createAnswerReasoningStamp = (
  initialMessages: readonly ChatMessage[],
) => {
  let answering: ProducingModel | undefined;
  let relieved: ProducingModel | undefined;
  let known = initialMessages;
  return {
    /** `model` writes the answer from here on. */
    answerWith: (model: ProducingModel): void => {
      // A model that is relieved before it wrote anything leaves the answer to
      // the one before it.
      relieved ??= answering;
      answering = model;
    },
    /** Called before each new part of the stream joins the answer. */
    beforeChunk: (readAnswer: () => ChatMessage | null): void => {
      if (relieved === undefined) {
        return;
      }
      const model = relieved;
      relieved = undefined;
      const answer = readAnswer();
      if (answer === null) {
        return;
      }
      known = [
        ...known.filter(({ id }) => id !== answer.id),
        stampReasoningProvenance({
          message: answer,
          model,
          initialMessages: known,
        }),
      ];
    },
    stamp: <TMessage extends { id: string; parts: ChatPart[] }>(
      message: TMessage,
      model: ProducingModel,
    ): TMessage =>
      stampReasoningProvenance({
        message,
        // A model that took over and wrote nothing adds nothing of its own.
        model: relieved ?? model,
        initialMessages: known,
      }),
  };
};

export type AnswerReasoningStamp = ReturnType<
  typeof createAnswerReasoningStamp
>;
