import { create } from "zustand";

import {
  expectedThreadOf,
  isMissingThreadGone,
} from "@stll/api-contract/chat-thread-state";
import type { ChatThreadExpectation } from "@stll/api-contract/chat-thread-state";

import {
  chatAcceptedByServer,
  forgetHeldChatsForTests,
  isChatStartedHere,
} from "@/features/chat/chat-started-here";
import {
  followStorageOwner,
  isCurrentStorageOwner,
  storageOwner,
} from "@/lib/account/user-scoped-storage";
import type { ChatThreadId } from "@/lib/chat-thread-ref";

/**
 * The chats the server no longer finds for the member: deleted, or no longer
 * theirs to open. The server says the same for both, and so does the page.
 */
const useGoneChats = create<{
  byThreadId: Readonly<Record<string, true | undefined>>;
}>(() => ({ byThreadId: {} }));
followStorageOwner(useGoneChats);

export const isChatThreadGone = (threadId: string): boolean =>
  useGoneChats.getState().byThreadId[threadId] === true;

const setGone = (threadId: string, gone: boolean): void => {
  if (isChatThreadGone(threadId) === gone) {
    return;
  }
  useGoneChats.setState(({ byThreadId }) => {
    const { [threadId]: _previous, ...others } = byThreadId;
    return { byThreadId: gone ? { ...others, [threadId]: true } : others };
  });
};

type ChatThreadFound = {
  threadExists: boolean;
  messages: readonly unknown[];
};

/**
 * A read of the chat sets out; the result hears what it found. Whether the
 * chat was started here counts from now: its first message may be accepted
 * before this read lands without it.
 */
export const watchChatThreadRead = (threadId: ChatThreadId) => {
  const owner = storageOwner();
  const startedHere = isChatStartedHere(threadId);
  return ({ messages, threadExists }: ChatThreadFound): void => {
    if (threadExists && messages.length > 0) {
      // Also how a first message whose answer was lost counts as accepted. A
      // chat without one may still go with its refused message.
      chatAcceptedByServer(threadId, owner);
    }
    if (isCurrentStorageOwner(owner)) {
      setGone(threadId, !threadExists && isMissingThreadGone({ startedHere }));
    }
  };
};

/** What every write to the chat tells the server this browser holds of it. */
export const expectedChatThread = (threadId: string): ChatThreadExpectation =>
  expectedThreadOf({ startedHere: isChatStartedHere(threadId) });

export const useChatThreadGone = (threadId: string): boolean =>
  useGoneChats(({ byThreadId }) => byThreadId[threadId] === true);

/** Tests reuse chat ids, which no tab does. */
export const resetChatThreadPresenceForTests = (): void => {
  useGoneChats.setState(useGoneChats.getInitialState(), true);
  forgetHeldChatsForTests();
};
