import { withWaitingSubagentRunParts } from "@/components/chat/chat-subagent-parts.logic";
import { isApprovalRespondedPart } from "@/components/chat/chat-ui-tools";
import type { PersistedChatMessage } from "@/components/chat/chat-ui-tools";

/**
 * The calls whose window showed what the server keeps for them to send, by
 * thread and call, for the web tab: a thread's runtime can be replaced while
 * its window stays open. Empty after a reload, whose windows show it again.
 */
let shownCalls: Set<string> | null = null;

const shownCallKey = (threadId: string, toolCallId: string) =>
  `${threadId}\u0000${toolCallId}`;

export const recordShownCallInput = (
  threadId: string,
  toolCallId: string,
): void => {
  shownCalls ??= new Set();
  shownCalls.add(shownCallKey(threadId, toolCallId));
};

export const resetShownCallInputsForTests = (): void => {
  shownCalls = null;
};

/** The calls `message` allows whose window showed what was kept for them. */
export const shownCallInputsOf = (
  threadId: string,
  message: Pick<PersistedChatMessage, "parts">,
): string[] =>
  withWaitingSubagentRunParts(message.parts).flatMap((part) =>
    isApprovalRespondedPart(part) &&
    part.approval.approved &&
    shownCalls?.has(shownCallKey(threadId, part.id)) === true
      ? [part.id]
      : [],
  );
