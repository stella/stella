import type { Result } from "better-result";
import { panic } from "better-result";

import type { AnonymizationRefusalError } from "@/api/handlers/chat/anonymization-refusal";
import type { ChatThirdPartyBoundary } from "@/api/handlers/chat/third-party-boundary";
import {
  prepareMessagesForThirdParty,
  withContinuedMessageParts,
} from "@/api/handlers/chat/third-party-boundary";
import type { ChatMessage } from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import { guardModelMessages } from "@/api/lib/chat/model-ingress-guard";
import type { GuardedModelMessages } from "@/api/lib/chat/model-ingress-guard";

/** `messages` without the calls a provider takes no turn on: those whose
 *  input never completed, and approvals no answer resolved. */
const withoutUnansweredCalls = (
  messages: readonly ChatMessage[],
): ChatMessage[] =>
  messages.map((message) => {
    if (message.role !== "assistant") {
      return message;
    }

    const parts = message.parts.filter((part) => {
      if (part.type !== "tool-call") {
        return true;
      }

      const { state } = part;
      switch (state) {
        case "awaiting-input":
        case "input-streaming":
        case "approval-requested":
          return false;
        case "input-complete":
        case "approval-responded":
        case "complete":
        case "error":
          return true;
        default:
          state satisfies never;
          return panic("Unhandled tool-call state");
      }
    });
    return parts.length === message.parts.length
      ? message
      : { ...message, parts };
  });

type TurnHistoryOptions = {
  boundary: ChatThirdPartyBoundary;
  /** The message the turn continues, if it continues one. */
  continuedMessageId: string | undefined;
  /** The history the turn was accepted with. */
  messages: readonly ChatMessage[];
  /** The tools the turn offers. */
  tools: ChatToolMap;
  /** The matters whose ids the provider must not see. */
  withheldMatterIds: readonly SafeId<"workspace">[];
};

type TurnHistory = {
  /** The history as the turn's provider is sent it. */
  forProvider: GuardedModelMessages<ChatMessage[]>;
  /** The history as the run goes on from it: the provider's, with the
   *  continued message holding every part it was accepted with, each at its
   *  place. Settling the turn pairs that message with the stored one. */
  forRun: ChatMessage[];
};

/**
 * What a turn's run is handed of its history. All that is left out for a
 * provider is left out here, so the continued message's two copies keep the
 * same parts by construction.
 */
export const prepareTurnHistory = async ({
  boundary,
  continuedMessageId,
  messages,
  tools,
  withheldMatterIds,
}: TurnHistoryOptions): Promise<
  Result<TurnHistory, AnonymizationRefusalError>
> => {
  const sendable = withoutUnansweredCalls(messages);
  const prepared = await prepareMessagesForThirdParty({
    boundary,
    messages: sendable,
    tools,
  });
  return prepared.map((preparedMessages) => {
    // Messages carry user-authored and historical text (mention hrefs from
    // before ref hydration covered user text, pasted workspace URLs), so hits
    // are redacted rather than refused: old threads keep working, telemetry
    // counts every residual ingress leak (recording the first 20 paths), and
    // the model loses only an id it could not legitimately use.
    const forProvider = guardModelMessages({
      messages: preparedMessages,
      workspaceIds: withheldMatterIds,
    });
    return {
      forProvider,
      forRun: withContinuedMessageParts({
        boundary,
        continuedMessageId,
        messages,
        prepared: forProvider,
        sendable,
      }),
    };
  });
};
