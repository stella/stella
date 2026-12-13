import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";

/**
 * Names a chat as the signed-in member's reads of it are scoped: by
 * organization, member and thread. State kept for a chat is keyed by this, so
 * none of it outlives a switch of organization or account.
 */
export const useChatThreadScopeKey = (threadRef: ChatThreadRef): string => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  return [activeOrganizationId, id, getChatThreadKey(threadRef)].join(":");
};
