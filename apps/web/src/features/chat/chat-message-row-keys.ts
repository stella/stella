import { panic } from "better-result";

import type { ChatActivitySession } from "@/features/chat/chat-runtime";

/**
 * Answering a question again shows its message under the new id the server
 * stores it as, and a refusal shows the old one again. Both are one row of the
 * transcript: under one key the question's card stays mounted throughout, so
 * a refused answer is still in it. The keys belong to the runtime the page
 * shows the thread with and go with it; one that replaces it takes them over
 * (`keepChatMessageRows`).
 */
const rowKeysBySession = new WeakMap<
  ChatActivitySession,
  Map<string, string>
>();

export const chatMessageRowKey = (
  session: ChatActivitySession,
  messageId: string,
): string => rowKeysBySession.get(session)?.get(messageId) ?? messageId;

/** `messageId` takes the place of the message `replacedId` on the page. */
export const takeChatMessageRow = ({
  messageId,
  replacedId,
  session,
}: {
  messageId: string;
  replacedId: string;
  session: ChatActivitySession;
}): void => {
  const rowKeys = rowKeysBySession.get(session) ?? new Map<string, string>();
  rowKeys.set(messageId, chatMessageRowKey(session, replacedId));
  rowKeysBySession.set(session, rowKeys);
};

/** `session` takes over the thread from the runtimes in `replaced`, each of
 *  which was given its row keys here when it was built. */
export const keepChatMessageRows = ({
  replaced,
  session,
}: {
  replaced: readonly ChatActivitySession[];
  session: ChatActivitySession;
}): void => {
  rowKeysBySession.set(
    session,
    new Map(
      replaced.flatMap((from) => [
        ...(rowKeysBySession.get(from) ??
          panic("A replaced chat runtime has no row keys")),
      ]),
    ),
  );
};
