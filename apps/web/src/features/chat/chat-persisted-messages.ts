import type { ChatPersistedState, UIMessage } from "@tanstack/ai-client";
import { panic } from "better-result";

import { chatLocalRunRequestsOf } from "@stll/api-contract/chat-local-run-request";
import { chatLocalRunFilePartsOf } from "@stll/api-contract/chat-run-target";

import type {
  ChatClientTools,
  PersistedChatMessage,
} from "@/components/chat/chat-ui-tools-types";
import { localRunApprovalDrawing } from "@/components/chat/local-run-request.logic";

type ChatMessagesState = Pick<ChatPersistedState<ChatClientTools>, "messages">;

/** The SDK applies an async persistence read in a later microtask. Read the
 * page's held transcript at that application boundary, not at probe completion. */
export const withCurrentChatMessages = <State extends ChatMessagesState>(
  state: State,
  readMessages: () => PersistedChatMessage[],
): Omit<State, "messages"> & ChatMessagesState => ({
  ...state,
  get messages() {
    return readMessages();
  },
});

type ClientPart = UIMessage<ChatClientTools>["parts"][number];

const isBlankText = (part: ClientPart): boolean =>
  part.type === "text" && part.content.trim().length === 0;

/**
 * A file a local run handed back rides the live stream as the answer's
 * metadata and is stored as a part. The page reads parts only, so the chip is
 * the same one live, on a rejoin and after a reload.
 */
const withLocalRunFileParts = (
  message: PersistedChatMessage,
): PersistedChatMessage => {
  if (message.role !== "assistant") {
    return message;
  }
  const files = chatLocalRunFilePartsOf(message.metadata, message.parts);
  return files.length === 0
    ? message
    : { ...message, parts: [...message.parts, ...files] };
};

const withoutDroppedParts = (
  message: UIMessage<ChatClientTools>,
  isDropped: (part: ClientPart) => boolean,
): PersistedChatMessage => {
  if (message.role !== "assistant" || !message.parts.some(isDropped)) {
    return message;
  }
  // RUN_ERROR can leave whitespace parts that server finalization drops.
  return {
    ...message,
    parts: message.parts.filter((part) => !isDropped(part)),
  };
};

/**
 * A step a run on the member's computer asked the member to approve rides
 * the answer's metadata as a request (`localRunRequests`); its card is the
 * approval drawn on the step's call (`localRunApprovalDrawing`), the same
 * live, on a rejoin and after a reload. The client's own message keeps the
 * call as the stream wrote it.
 */
const withLocalRunApprovals = (
  message: UIMessage<ChatClientTools>,
): UIMessage<ChatClientTools> => {
  // Only an answer whose run asked something reads its parts again.
  if (
    message.role !== "assistant" ||
    chatLocalRunRequestsOf(message.metadata).length === 0
  ) {
    return message;
  }
  const parts = message.parts.map((part) => {
    if (part.type !== "tool-call") {
      return part;
    }
    const drawing = localRunApprovalDrawing(part, message.metadata);
    if (drawing === null) {
      return part;
    }
    return {
      ...part,
      ...(drawing.state === null ? {} : { state: drawing.state }),
      approval: drawing.approval,
    };
  });
  return parts.some((part, index) => part !== message.parts[index])
    ? { ...message, parts }
    : message;
};

/** One client message as the page holds it, computed afresh. */
export const toPersistedChatMessage = (
  message: UIMessage<ChatClientTools>,
): PersistedChatMessage =>
  withLocalRunFileParts(
    withoutDroppedParts(withLocalRunApprovals(message), isBlankText),
  );

/**
 * The client never changes a message or part object in place: it replaces
 * the object. Each projection is therefore remembered per object. A message
 * the client hands back unchanged keeps its page message, so memoized rows
 * skip it; a message the client rebuilt around the same parts (a tool
 * result, an approval, a snapshot) costs one lookup per part and reads none.
 */
const droppedByPart = new WeakMap<ClientPart, boolean>();

const isDroppedPart = (part: ClientPart): boolean => {
  const known = droppedByPart.get(part);
  if (known !== undefined) {
    return known;
  }
  const dropped = isBlankText(part);
  droppedByPart.set(part, dropped);
  return dropped;
};

declare const shownChatMessageBrand: unique symbol;

/**
 * A message as the page draws it. Only `toPersistedChatMessages` makes one,
 * so a transcript the page shows, streamed, stored or reloaded, has been
 * through the same projection: a stored answer draws the cards its stream
 * drew instead of reading them from its parts alone.
 */
export type ShownChatMessage = PersistedChatMessage & {
  readonly [shownChatMessageBrand]: true;
};

/** Every message the projection below returned, and nothing else. */
const projectedMessages = new WeakSet<PersistedChatMessage>();

const isShownChatMessage = (
  message: PersistedChatMessage,
): message is ShownChatMessage => projectedMessages.has(message);

const persistedByClientMessage = new WeakMap<
  UIMessage<ChatClientTools>,
  ShownChatMessage
>();

export const toPersistedChatMessages = (
  messages: readonly UIMessage<ChatClientTools>[],
): ShownChatMessage[] =>
  messages.map((message) => {
    const known = persistedByClientMessage.get(message);
    if (known !== undefined) {
      return known;
    }
    // The brand's one producer: every message passed the projection above.
    const persisted = withLocalRunFileParts(
      withoutDroppedParts(withLocalRunApprovals(message), isDroppedPart),
    );
    projectedMessages.add(persisted);
    if (!isShownChatMessage(persisted)) {
      return panic("A projected message is always recorded as shown");
    }
    persistedByClientMessage.set(message, persisted);
    return persisted;
  });
