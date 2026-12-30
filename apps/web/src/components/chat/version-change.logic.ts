import type { ChatUIMessage } from "@/components/chat/chat-ui-tools-types";

type AskedMessage = Pick<ChatUIMessage, "id" | "metadata">;

/**
 * The questions from which a chat goes on with another version of the same
 * document, by message id with the version's number. A question that stores no
 * version says nothing about a change, so none is drawn for it, and the next
 * one is compared with the last known.
 */
export const versionChanges = (
  messages: readonly AskedMessage[],
): ReadonlyMap<string, number> => {
  const changes = new Map<string, number>();
  let last: NonNullable<AskedMessage["metadata"]>["askedOnVersion"];
  for (const { id, metadata } of messages) {
    const asked = metadata?.askedOnVersion;
    if (asked === undefined) {
      continue;
    }
    if (
      last !== undefined &&
      last.entityId === asked.entityId &&
      last.versionId !== asked.versionId
    ) {
      changes.set(id, asked.versionNumber);
    }
    last = asked;
  }
  return changes;
};
