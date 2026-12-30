import type { ChatMessageMetadata } from "@/api/handlers/chat/persisted-chat-types";
import type { ShownVersion } from "@/api/lib/entity-versions/shown-version";

/**
 * Whether a turn's answer had the version on screen to go by: a tool read it,
 * or its file went to the model. Only an earlier version is worth a word to
 * the member, so only that one has a number to store with the answer.
 */
export const recordShownVersionUse = (shown: ShownVersion | undefined) => {
  let used = false;
  return {
    onShownVersionRead: () => {
      used = true;
    },
    versionMetadata: (): Pick<ChatMessageMetadata, "answeredFromVersion"> =>
      used && shown?.type === "earlier"
        ? { answeredFromVersion: shown.versionNumber }
        : {},
  };
};
