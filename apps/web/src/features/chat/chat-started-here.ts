import { Temporal } from "@stll/time";

import { browserStateStorage } from "@/lib/account/browser-storage";
import { createOwnerScopedState } from "@/lib/account/owner-scoped-state";
import {
  storageOwner,
  userStorageKey,
} from "@/lib/account/user-scoped-storage";
import type { StorageOwner } from "@/lib/account/user-scoped-storage";
import { createChatThreadId } from "@/lib/chat-thread-ref";
import type { ChatThreadId } from "@/lib/chat-thread-ref";

import { forgetUnsentChat, rememberUnsentChat } from "./unsent-chat-ids.logic";

/**
 * The chats this browser named and the server has not accepted a message for.
 * Only such a chat may be stored by a write to it; any other id came from the
 * server, so a write to it reaches that chat or nothing. A path that forgets
 * the mark is therefore refused instead of storing a deleted chat again.
 *
 * One entry per chat, read from the browser each time: a reload and a second
 * tab on the same draft see the same mark, and see it go.
 */
const MARK_PREFIX = "stella.chat.startedHere:";

/** Most named chats are never written to; a member's oldest marks go first. */
export const MAX_STARTED_CHATS = 1000;

const storage = () => browserStateStorage("local");

/** Marks the browser would not keep (site data blocked or full). */
const unkeptMarks = createOwnerScopedState<readonly string[]>({
  getDefaultValue: () => [],
  read: () => [],
});

/**
 * The chats this page knows the server to hold. None of them is new again
 * here, also when another tab on the same draft names it anew.
 */
const heldChats = createOwnerScopedState<readonly string[]>({
  getDefaultValue: () => [],
  read: () => [],
});

const isHeld = (threadId: string): boolean =>
  heldChats.getSnapshot().value.includes(threadId);

const markKey = (threadId: string, owner?: StorageOwner): string =>
  userStorageKey(`${MARK_PREFIX}${threadId}`, owner);

const dropOldestMarks = () => {
  const area = storage();
  // Whose marks: the others' wait for them.
  const ownerSuffix = markKey("").slice(MARK_PREFIX.length);
  const marks: { key: string; markedAt: string }[] = [];
  for (let index = 0; index < area.length; index += 1) {
    const key = area.key(index);
    if (key?.startsWith(MARK_PREFIX) && key.endsWith(ownerSuffix)) {
      marks.push({ key, markedAt: area.getItem(key) ?? "" });
    }
  }
  if (marks.length <= MAX_STARTED_CHATS) {
    return;
  }
  // Instants of one width, so their text sorts as they do.
  marks.sort((one, other) => (one.markedAt < other.markedAt ? -1 : 1));
  for (const { key } of marks.slice(0, marks.length - MAX_STARTED_CHATS)) {
    area.removeItem(key);
  }
};

export const markChatStartedHere = (threadId: ChatThreadId): void => {
  if (isHeld(threadId)) {
    return;
  }
  const key = markKey(threadId);
  storage().setItem(
    key,
    Temporal.Now.instant().toString({ smallestUnit: "millisecond" }),
  );
  if (storage().getItem(key) === null) {
    unkeptMarks.updateValue(storageOwner(), (threadIds) =>
      [...threadIds, threadId].slice(-MAX_STARTED_CHATS),
    );
  }
  dropOldestMarks();
};

/** Names a new chat, which its first accepted message stores. */
export const startChatThread = (): ChatThreadId => {
  const threadId = createChatThreadId();
  markChatStartedHere(threadId);
  rememberUnsentChat(threadId);
  return threadId;
};

export const isChatStartedHere = (threadId: string): boolean =>
  !isHeld(threadId) &&
  (storage().getItem(markKey(threadId)) !== null ||
    unkeptMarks.getSnapshot().value.includes(threadId));

/**
 * The server holds the chat for good. `owner` is whose request learned it: an
 * answer that lands after they left ends their own mark, which waits for them,
 * and touches nobody else's.
 */
export const chatAcceptedByServer = (
  threadId: string,
  owner: StorageOwner,
): void => {
  forgetUnsentChat(threadId);
  storage().removeItem(markKey(threadId, owner));
  heldChats.updateValue(owner, (threadIds) =>
    threadIds.includes(threadId)
      ? threadIds
      : [...threadIds, threadId].slice(-MAX_STARTED_CHATS),
  );
  unkeptMarks.updateValue(owner, (threadIds) =>
    threadIds.includes(threadId)
      ? threadIds.filter((other) => other !== threadId)
      : threadIds,
  );
};

/** Tests reuse chat ids, which no tab does. */
export const forgetHeldChatsForTests = (): void => {
  heldChats.updateValue(storageOwner(), () => []);
};
