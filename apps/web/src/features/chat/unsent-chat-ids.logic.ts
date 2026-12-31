/**
 * The chats this page named and nothing was sent to yet, for a loading view:
 * it draws before the browser's storage and the app's providers may be read,
 * so it asks here rather than the lasting marks (./chat-started-here.ts). A
 * reload forgets them; the loading view then draws a conversation.
 */
const MAX_UNSENT = 100;
const unsent = new Set<string>();

export const rememberUnsentChat = (threadId: string): void => {
  unsent.add(threadId);
  const [oldest] = unsent;
  if (unsent.size > MAX_UNSENT && oldest !== undefined) {
    unsent.delete(oldest);
  }
};

export const forgetUnsentChat = (threadId: string): void => {
  unsent.delete(threadId);
};

export const isUnsentChat = (threadId: string): boolean => unsent.has(threadId);
