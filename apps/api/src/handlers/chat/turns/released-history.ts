import { servedHistoryReader } from "@/api/handlers/chat/message-page";
import type { StoredHistory } from "@/api/handlers/chat/stream-message-identity";
import type { StreamedTurnSettlementContext } from "@/api/handlers/chat/turns/settle";
import type { PersistableChatMessage } from "@/api/handlers/chat/types";

/** The answer accepting the turn's question cut short, when it did: the one
 *  before the question that the turn's own answer follows. */
const supersededBefore = (
  messages: readonly PersistableChatMessage[],
  answerId: string | undefined,
): PersistableChatMessage[] => {
  const answerAt = messages.findIndex(({ id }) => id === answerId);
  const questionAt = messages
    .slice(0, answerAt === -1 ? undefined : answerAt)
    .findLastIndex(({ role }) => role === "user");
  const before = questionAt < 1 ? undefined : messages.at(questionAt - 1);
  const outcome = before?.metadata?.turnOutcome;
  return before !== undefined &&
    outcome?.type === "cancelled" &&
    outcome.reason === "superseded"
    ? [before]
    : [];
};

/**
 * What the viewers of a released turn are shown of its history once another
 * task reads on: what the send that started the turn showed them, read as the
 * member proved again now.
 */
export const releasedTurnHistory = ({
  history: { messages },
  member: { safeDb },
  turn: { owningAssistantMessage, threadId },
}: Pick<
  StreamedTurnSettlementContext,
  "history" | "member" | "turn"
>): StoredHistory => ({
  loadServed: servedHistoryReader({
    historyIds: messages.flatMap(({ id }) =>
      id === owningAssistantMessage?.id ? [] : [id],
    ),
    safeDb,
    threadId,
  }),
  rewrittenBefore: supersededBefore(messages, owningAssistantMessage?.id).map(
    ({ id }) => id,
  ),
  rewrittenOnAcceptance: [],
});
