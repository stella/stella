import { panic } from "better-result";

import { chatMessageFromPersisted } from "@/api/handlers/chat/chat-message-parts";
import type {
  ChatMessageRole,
  ChatTurnOutcome,
  PersistableChatMessage,
  PersistedChatMessageContent,
} from "@/api/handlers/chat/types";
import type { SafeId } from "@/api/lib/branded-types";

type PlanMessagePersistenceProps = {
  message: PersistableChatMessage;
  /** Where the message has its content from, if it is stored as a new row. */
  source: InsertedMessageSource;
  storedMessages: {
    id: SafeId<"chatMessage">;
    role: ChatMessageRole;
    content: PersistedChatMessageContent;
  }[];
  /**
   * The incoming message already exists for this thread per a targeted DB
   * check. `storedMessages` may be a bounded window that excludes an old
   * re-sent/edited id, so a window miss must not be treated as "new" and
   * drive a duplicate insert. Defaults to false (in-window behaviour).
   */
  incomingMessageExists?: boolean;
};

/**
 * Where a message that becomes a new row has its content from. A copy keeps
 * what its stored message allowed: turning memory on later never makes
 * content eligible that was stored while it was off.
 */
export type InsertedMessageSource =
  | { type: "new" }
  | { type: "stored-message"; memoryExtractionEligible: boolean };

export const NEW_MESSAGE = {
  type: "new",
} as const satisfies InsertedMessageSource;

export type MessagePersistencePlan =
  | { type: "none" }
  | {
      message: PersistableChatMessage;
      source: InsertedMessageSource;
      type: "insert";
    }
  | {
      message: PersistableChatMessage;
      messageId: SafeId<"chatMessage">;
      type: "update";
    };

type PlanMessagePersistenceResult = {
  existingIds: Set<SafeId<"chatMessage">>;
  messages: PersistableChatMessage[];
  persistencePlan: MessagePersistencePlan;
};

export const planMessagePersistence = ({
  message,
  source,
  storedMessages,
  incomingMessageExists = false,
}: PlanMessagePersistenceProps): PlanMessagePersistenceResult => {
  const existingIds = new Set(storedMessages.map((m) => m.id));
  const messages = storedMessages.map(chatMessageFromPersisted);

  // The id exists in this thread but falls outside the (possibly windowed)
  // `storedMessages`. The window cannot reconcile such a message in-memory, so
  // skip persistence rather than insert a duplicate (PK violation) or update a
  // row we never loaded.
  if (incomingMessageExists && !existingIds.has(message.id)) {
    return {
      messages,
      existingIds,
      persistencePlan: { type: "none" },
    };
  }

  if (message.role === "user") {
    if (existingIds.has(message.id)) {
      return {
        messages,
        existingIds,
        persistencePlan: { type: "none" },
      };
    }

    messages.push(message);
    existingIds.add(message.id);

    return {
      messages,
      existingIds,
      persistencePlan: { type: "insert", message, source },
    };
  }

  if (message.role !== "assistant") {
    return {
      messages,
      existingIds,
      persistencePlan: { type: "none" },
    };
  }

  const existingIndex = messages.findIndex(
    (storedMessage) => storedMessage.id === message.id,
  );

  if (existingIndex !== -1) {
    messages[existingIndex] = message;

    return {
      messages,
      existingIds,
      persistencePlan: {
        type: "update",
        messageId: message.id,
        message,
      },
    };
  }

  messages.push(message);
  existingIds.add(message.id);

  return {
    messages,
    existingIds,
    persistencePlan: { type: "insert", message, source },
  };
};

/**
 * The streaming adapter must hand persistence one explicit terminal branch.
 * Failed and interrupted messages are durable turn state, not malformed or
 * disposable content; provider projection excludes them from later model input.
 */
type ChatAssistantFinishOutcome = ChatTurnOutcome;

type PlanAssistantFinishPersistenceProps = {
  existingIds: Set<SafeId<"chatMessage">>;
  finishOutcome: ChatAssistantFinishOutcome;
  message: PersistableChatMessage;
};

export const planAssistantFinishPersistence = ({
  existingIds,
  finishOutcome,
  message,
}: PlanAssistantFinishPersistenceProps): MessagePersistencePlan => {
  if (message.role !== "assistant") {
    return { type: "none" };
  }

  switch (finishOutcome.type) {
    case "awaiting-user":
    case "cancelled":
    case "completed":
    case "failed":
    case "interrupted":
    case "paused":
      return existingIds.has(message.id)
        ? { type: "update", messageId: message.id, message }
        : { type: "insert", message, source: NEW_MESSAGE };
    default:
      finishOutcome satisfies never;
      return panic(`Unhandled finish outcome: ${String(finishOutcome)}`);
  }
};
