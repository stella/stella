import { EventType } from "@tanstack/ai";
import type { StreamChunk } from "@tanstack/ai";
import { fetchServerSentEvents } from "@tanstack/ai-client";
import type { UIMessage } from "@tanstack/ai-client";
import { panic, Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db";
import { loadChatMessagePage } from "@/api/handlers/chat/message-page";
import type { ChatMessagePage } from "@/api/handlers/chat/message-page";
import type { SafeId } from "@/api/lib/branded-types";
import type { DeliveredInterrupt } from "@/api/tests/helpers/chat-live-reload-invariants";
import { loadWebChat } from "@/api/tests/helpers/chat-web-client";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";

// What the browser reads and what it holds. A response is read with the
// client package's own SSE connection adapter, and a reload is the page load
// the web app runs: the messages endpoint's page, carried over JSON, read
// back the way the web app deserializes it, then passed through the web app's
// own `sanitizeRunningToolCalls` before it seeds the runtime.

/**
 * The chunks the browser reads from a chat response, parsed by the client's
 * own SSE connection adapter. The response is consumed.
 */
export const readClientStreamChunks = async ({
  response,
  runId,
  threadId,
}: {
  response: Response;
  runId: string;
  threadId: string;
}): Promise<StreamChunk[]> => {
  let served = false;
  const connection = fetchServerSentEvents("http://localhost/v1/chat/send", {
    fetchClient: asFetchMock(async () => {
      if (served) {
        return panic("The client reconnected to a finished chat response");
      }
      served = true;
      return await Promise.resolve(response);
    }),
  });
  const chunks: StreamChunk[] = [];
  for await (const chunk of connection.connect([], {}, undefined, {
    runId,
    threadId,
  })) {
    chunks.push(chunk);
  }
  return chunks;
};

const bindingToolCallId = (metadata: unknown): string | null => {
  if (typeof metadata !== "object" || metadata === null) {
    return null;
  }
  const binding: unknown = Reflect.get(metadata, "tanstack:interruptBinding");
  if (typeof binding !== "object" || binding === null) {
    return null;
  }
  const toolCallId: unknown = Reflect.get(binding, "toolCallId");
  return typeof toolCallId === "string" ? toolCallId : null;
};

/**
 * The interrupts a response hands the page, which its runtime hydrates and
 * its cards resolve: those of the response's last interrupted run, or none
 * when the response finished without one.
 */
export const deliveredInterrupts = (
  chunks: readonly StreamChunk[],
): DeliveredInterrupt[] => {
  const finished = chunks.findLast(
    (chunk) => chunk.type === EventType.RUN_FINISHED,
  );
  if (
    finished?.type !== EventType.RUN_FINISHED ||
    finished.outcome?.type !== "interrupt"
  ) {
    return [];
  }
  // An interrupt without a tool binding stays in the list under no call, so
  // no card can match it and the actionable check reports the card.
  return finished.outcome.interrupts.map((interrupt) => ({
    interruptId: interrupt.id,
    toolCallId: bindingToolCallId(interrupt.metadata),
  }));
};

/** What a freshly loaded page seeds its runtime with. */
type ReloadPage = {
  activeTurnId: SafeId<"chatTurn"> | null;
  messages: UIMessage[];
};

type LoadReloadProps = {
  safeDb: SafeDb;
  threadId: SafeId<"chatThread">;
  userId: SafeId<"user">;
};

export const readServedChatPage = async ({
  before,
  safeDb,
  threadId,
  userId,
}: LoadReloadProps & { before?: SafeId<"chatMessage"> | undefined }) => {
  const page = await loadChatMessagePage({ safeDb, threadId, userId, before });
  if (Result.isError(page)) {
    return panic("The thread's message page failed to load", page.error);
  }
  return asTestRaw<ChatMessagePage>(await Response.json(page.value).json());
};

/**
 * What a freshly loaded page holds: the thread's first page as the messages
 * endpoint serves it (`loadChatMessagePage`, with placeholders and paging),
 * carried over JSON, read back with dates the way the web app's
 * `deserializeChatMessages` does, and sanitized by the web app's own
 * `sanitizeRunningToolCalls`, with the turn the page may stop.
 */
export const reloadFromServedChatPage = async (
  page: ChatMessagePage,
): Promise<ReloadPage> => {
  const deserialized = asTestRaw<UIMessage[]>(
    page.messages.map((message) => ({
      ...message,
      createdAt: new Date(message.createdAt),
      parts: message.parts.map((part) =>
        part.type === "tool-result" && part.createdAt !== undefined
          ? { ...part, createdAt: new Date(part.createdAt) }
          : part,
      ),
    })),
  );
  const web = await loadWebChat();
  return {
    activeTurnId: page.activeTurnId,
    messages: web.sanitizeRunningToolCalls({
      activeTurnId: page.activeTurnId,
      messages: deserialized,
    }),
  };
};

export const loadReloadPage = async (props: LoadReloadProps) =>
  await reloadFromServedChatPage(await readServedChatPage(props));
