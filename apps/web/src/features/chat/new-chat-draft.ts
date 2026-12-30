import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { isChatSendUnderway } from "@/features/chat/chat-runtime-registry";
import {
  isChatStartedHere,
  startChatThread,
} from "@/features/chat/chat-started-here";
import { createOwnerScopedState } from "@/lib/account/owner-scoped-state";
import { storageOwner } from "@/lib/account/user-scoped-storage";
import { isChatDraftEmpty, useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import type { ChatThreadId } from "@/lib/chat-thread-ref";

/**
 * The chat New chat last opened in each organization. The address of the
 * new-chat page does not name it. In memory only, so each tab has its own, and
 * only for the person who wrote it.
 */
const newChatDrafts = createOwnerScopedState<
  Readonly<Record<string, ChatThreadId>>
>({
  getDefaultValue: () => ({}),
  read: () => ({}),
});

const isOpenInSidePanel = (threadId: ChatThreadId): boolean =>
  useInspectorTabsStore
    .getState()
    .tabs.some((tab) => tab.type === "chat" && tab.id === threadId);

// Text or files: matters picked without either are no message to keep.
const isUnsent = (threadId: ChatThreadId): boolean =>
  isChatStartedHere(threadId) &&
  !isChatSendUnderway(threadId) &&
  !isOpenInSidePanel(threadId) &&
  !isChatDraftEmpty(
    useChatDraftStore
      .getState()
      .getDraft(getChatThreadKey({ scope: "global", threadId })),
  );

export type NewChatDraft = {
  /** `kept`: its settings are the person's choice, not yet to be filled in. */
  origin: "kept" | "new";
  threadId: ChatThreadId;
};

/**
 * The chat New chat opens: the one left there while it holds anything unsent,
 * or a new one. Asked of the chat itself each time, so a sent or cleared chat
 * needs no telling.
 */
export const openNewChatDraft = (organizationId: string): NewChatDraft => {
  const left = newChatDrafts.getSnapshot().value[organizationId];
  return left !== undefined && isUnsent(left)
    ? { origin: "kept", threadId: left }
    : { origin: "new", threadId: startChatThread() };
};

export const holdNewChatDraft = (
  organizationId: string,
  threadId: ChatThreadId,
): void => {
  newChatDrafts.updateValue(storageOwner(), (drafts) => ({
    ...drafts,
    [organizationId]: threadId,
  }));
};
