import { getModelReasoningCapabilities } from "@stll/ai-catalog";
import type {
  OrganizationAIProvider,
  ReasoningProvenance,
} from "@stll/ai-catalog";

import type { ChatMessage, ChatPart } from "@/api/handlers/chat/types";
import { reasoningProvenanceForSignature } from "@/api/lib/chat/reasoning-provenance";
import { isRecord } from "@/api/lib/type-guards";

type StampReasoningProvenanceOptions<
  TMessage extends { id: string; parts: ChatPart[] },
> = {
  message: TMessage;
  model: { provider: OrganizationAIProvider; modelId: string };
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
  const owningUnsignedByContent = new Map<string, ThinkingPart>();
  const previousCalls = new Set<string>();
  for (const initial of initialMessages) {
    const isOwning = initial.id === message.id;
    for (const part of initial.parts) {
      if (part.type === "tool-call") {
        previousCalls.add(part.id);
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
        if (
          part.signature === undefined &&
          !owningUnsignedByContent.has(part.content)
        ) {
          owningUnsignedByContent.set(part.content, part);
        }
      }
    }
  }
  let thinkingIndex = 0;
  const parts = message.parts.map((part): ChatPart => {
    if (part.type === "tool-call") {
      if (
        previousCalls.has(part.id) ||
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
    const ownedPrevious = owningMessageThinking.at(thinkingIndex);
    thinkingIndex += 1;
    if (part.provenance !== undefined) {
      return part;
    }
    // A signature is the only identity that survives across messages.
    // Content is reused by later turns (under another model), so unsigned
    // parts adopt provenance only from the message that owns them.
    const previous =
      part.signature === undefined
        ? (owningUnsignedByContent.get(part.content) ??
          (ownedPrevious?.signature !== undefined ? undefined : ownedPrevious))
        : previousThinkingBySignature.get(part.signature);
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
