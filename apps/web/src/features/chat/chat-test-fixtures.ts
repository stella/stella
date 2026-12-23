import { EventType, uiMessagesToWire } from "@tanstack/ai";
import type { ModelMessage, StreamChunk, UIMessage } from "@tanstack/ai";

import type { ApprovalCeilingSource } from "@/features/chat/chat-runtime";

type MessagesSnapshotChunk = Extract<
  StreamChunk,
  { type: EventType.MESSAGES_SNAPSHOT }
>;

/** Native wire history uses the SDK serializer without interrupt-time splitting. */
export const buildWireSnapshot = (
  history: readonly (ModelMessage | UIMessage)[],
): MessagesSnapshotChunk => ({
  type: EventType.MESSAGES_SNAPSHOT,
  messages: uiMessagesToWire([...history], {
    includeSnapshotStructuredOutput: true,
  }),
});

/** An organization's permission ceiling the page has not read. */
export const UNREAD_APPROVAL_CEILING: ApprovalCeilingSource = {
  read: () => undefined,
  subscribe: () => () => undefined,
};
