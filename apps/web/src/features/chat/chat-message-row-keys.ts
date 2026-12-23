/**
 * Answering a question again shows its message under the new id the server
 * stores it as, and a refusal shows the old one again. Both are one row of the
 * transcript: under one key the question's card stays mounted throughout, so
 * a refused answer is still in it.
 */
const rowKeys = new Map<string, string>();

export const chatMessageRowKey = (messageId: string): string =>
  rowKeys.get(messageId) ?? messageId;

/** `messageId` takes the place of the message `replacedId` on the page. */
export const takeChatMessageRow = ({
  messageId,
  replacedId,
}: {
  messageId: string;
  replacedId: string;
}): void => {
  rowKeys.set(messageId, chatMessageRowKey(replacedId));
};
