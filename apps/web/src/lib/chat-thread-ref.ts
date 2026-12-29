import type {
  ChatThreadId,
  ChatThreadRef,
  ChatThreadRoute,
} from "@/features/chat/chat-thread-ref-types";
import { toSafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";

export type { ChatThreadId, ChatThreadRef, ChatThreadRoute };

export const getChatThreadKey = (threadRef: ChatThreadRef) =>
  threadRef.scope === "workspace"
    ? `workspace:${threadRef.workspaceId}:${threadRef.threadId}`
    : `global:${threadRef.threadId}`;

/** Whether a `getChatThreadKey` string belongs to `threadId` in any scope. */
export const matchesChatThreadKey = (
  threadKey: string,
  threadId: ChatThreadId,
): boolean =>
  threadKey === `global:${threadId}` ||
  (threadKey.startsWith("workspace:") && threadKey.endsWith(`:${threadId}`));

export const resolveChatContextMatterIds = (
  threadRef: ChatThreadRef,
  contextMatterIds: readonly string[],
): string[] => {
  if (threadRef.scope === "global") {
    return [...new Set(contextMatterIds)];
  }

  return [...new Set([threadRef.workspaceId, ...contextMatterIds])];
};

export const toChatThreadId = (value: string): ChatThreadId =>
  toSafeId<"chatThread">(value);

export const createChatThreadId = (): ChatThreadId =>
  toChatThreadId(createUuid());

export const chatThreadRoute = ({
  commentId,
  threadId,
  workspaceId,
}: {
  /** The comment to open the chat at. */
  commentId?: string | null | undefined;
  threadId: string;
  workspaceId?: string | null | undefined;
}): ChatThreadRoute => {
  const atComment = commentId ? { search: { comment: commentId } } : {};
  return workspaceId
    ? {
        to: "/chat/workspaces/$workspaceId/$threadId",
        params: { workspaceId, threadId },
        ...atComment,
      }
    : { to: "/chat/$threadId", params: { threadId }, ...atComment };
};
