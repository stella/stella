import { chatRequestEndOf } from "./chat-command";
import type {
  ChatRequestEnd,
  ChatRequestOutcome,
  ChatUndelivered,
} from "./chat-command";

/** A command over all the member's tries of it. */
type SentChatCommand = {
  readonly id: string;
  /** The messages its tries add to the thread, which stores one of them. */
  readonly newMessageIds: Set<string>;
  /** How many of its attempts, whichever try made them, the server may accept
   *  still or has accepted: all but those it refused. */
  open: number;
};

/** One try of a command (a send, an answer): one attempt or more. */
export type ChatCommandTry = {
  /** The id every attempt goes out under (`CHAT_COMMAND_ID_HEADER`). */
  readonly id: string;
  /** This try adds the message `messageId` to the thread. */
  readonly adds: (messageId: string) => void;
  /** Another attempt goes out. */
  readonly attempted: () => void;
  /** Another attempt was answered than the one the try goes by. */
  readonly alsoAnswered: (outcome: ChatRequestOutcome) => void;
  /** The try goes by this answer: what the command comes to. */
  readonly conclude: (outcome: ChatRequestOutcome) => ChatRequestEnd;
  /** The try ends without an answer: whether the server may have the
   *  command. */
  readonly unanswered: () => ChatUndelivered;
};

/**
 * The commands of one chat whose outcome is open, over the member's tries of
 * them: the one place that decides what a command goes out under and whether
 * the server may have one that failed.
 *
 * A command failed as `not_sent` only when the server refused every attempt
 * of it. An attempt that got no answer of the server's own (its connection
 * was lost, or something before the server gave up on it) runs on there and
 * may be accepted at any time, also after the server refused a later one. The
 * command is then `unknown` and keeps its id, so the member's next try of the
 * same is a replay if an earlier one was accepted after all. It keeps the id
 * until the server is known to have it: an answer names its turn, or the
 * thread shows its message (`stored`). What becomes of another command says
 * nothing of it.
 */
export const createChatCommandLedger = (createId: () => string) => {
  /** The commands not known to be with the server, by what they say. */
  const unsettled = new Map<string, SentChatCommand>();

  /** The member says `content`. The same again, while the command is
   *  unsettled, is another try of it. */
  const say = (content: string): ChatCommandTry => {
    const sent: SentChatCommand = unsettled.get(content) ?? {
      id: createId(),
      newMessageIds: new Set(),
      open: 0,
    };
    unsettled.set(content, sent);
    const answered = (outcome: ChatRequestOutcome): void => {
      if (outcome.type === "refused" && outcome.receipt !== "unknown") {
        sent.open -= 1;
      }
    };
    const unanswered = (): ChatUndelivered => {
      if (sent.open > 0) {
        return "unknown";
      }
      unsettled.delete(content);
      return "not_sent";
    };
    return {
      id: sent.id,
      adds: (messageId) => {
        sent.newMessageIds.add(messageId);
      },
      attempted: () => {
        sent.open += 1;
      },
      alsoAnswered: answered,
      conclude: (outcome) => {
        answered(outcome);
        // Its receipt is stored, so the id is spent.
        if (outcome.type !== "refused" || outcome.receipt === "used") {
          unsettled.delete(content);
          return chatRequestEndOf(outcome);
        }
        return { type: "failed", delivery: unanswered() };
      },
      unanswered,
    };
  };

  /**
   * Tells the ledger that the server stores the thread's messages
   * `messageIds`: the commands that added them were accepted, and the same
   * words from now on are a message of their own.
   */
  const stored = (messageIds: ReadonlySet<string>): void => {
    for (const [content, { newMessageIds }] of unsettled) {
      if ([...newMessageIds].some((id) => messageIds.has(id))) {
        unsettled.delete(content);
      }
    }
  };

  return { say, stored };
};

export type ChatCommandLedger = ReturnType<typeof createChatCommandLedger>;
