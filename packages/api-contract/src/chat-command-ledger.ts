import * as v from "valibot";

import { chatRequestEndOf } from "./chat-command";
import type {
  ChatRequestEnd,
  ChatRequestOutcome,
  ChatUndelivered,
} from "./chat-command";

/** A command over all the member's tries of it. */
type SentChatCommand = {
  readonly id: string;
  /** For each way a try may show in the thread, the ids shown there then. */
  readonly evidence: (readonly string[])[];
  /** How many of its attempts, whichever try made them, the server may accept
   *  still or has accepted: all but those it refused. */
  open: number;
};

/** One try of a command (a send, an answer): one attempt or more. */
export type ChatCommandTry = {
  /** The id every attempt goes out under (`CHAT_COMMAND_ID_HEADER`). */
  readonly id: string;
  /** Once the server has this try, the thread shows every one of `ids`: the
   *  message it adds, or the calls it answers (`answeredChatCalls`). */
  readonly showsAs: (ids: readonly string[]) => void;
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

/** What the member says, and the id it goes out under when they say it for the
 *  first time. */
type SaidChatCommand = {
  /**
   * What goes out, all of it but what another try of the same has others of
   * (its ids, where the page stood). Two that differ are two commands.
   */
  readonly content: string;
  readonly newId: string;
};

type ChatCommandLedgerOptions = {
  /** A collision-free digest. The ledger keeps it in place of the content,
   *  which holds the member's words and whole files. */
  readonly digest: (content: string) => Promise<string>;
  /** How many commands whose outcome is open it holds. */
  readonly limit?: number | undefined;
};

/** More than a member leaves open in one session, for a few hundred bytes
 *  each. */
const OPEN_CHAT_COMMAND_LIMIT = 500;

/**
 * The commands of a client whose outcome is open, over the member's tries of
 * them: the one place that decides what a command goes out under and whether
 * the server may have one that failed.
 *
 * A command failed as `not_sent` only when the server refused every attempt
 * of it. An attempt that got no answer of the server's own (its connection
 * was lost, or something before the server gave up on it) runs on there and
 * may be accepted at any time, also after the server refused a later one. The
 * command is then `unknown` and keeps its id, so the member's next try of the
 * same is a replay if an earlier one was accepted after all. It keeps the id
 * until the member is shown that the server has it: the answer the try goes by
 * names its turn, or the thread shows it (`stored`). An acceptance that comes
 * beside that answer (`alsoAnswered`) shows them nothing, so it leaves the id:
 * their next try of the same joins the accepted turn. What becomes of another
 * command says nothing of it.
 *
 * At its limit the ledger forgets the command left open the longest: the same
 * said once more goes out under another id. It can then not tell whether a
 * command it does not hold was said before, so one said from there on never
 * fails as `not_sent`, for as long as the ledger lives. One it already held
 * still can.
 */
export const createChatCommandLedger = ({
  digest,
  limit = OPEN_CHAT_COMMAND_LIMIT,
}: ChatCommandLedgerOptions) => {
  /** The commands not known to be with the server, by the digest of what they
   *  say, the one said last at the end. */
  const unsettled = new Map<string, SentChatCommand>();
  /** The attempts of commands forgotten, which any new one may be. */
  let openOfForgotten = 0;

  /** The member says `content`. The same again, while the command is
   *  unsettled, is another try of it. */
  const say = async ({
    content,
    newId,
  }: SaidChatCommand): Promise<ChatCommandTry> => {
    const key = await digest(content);
    const sent: SentChatCommand = unsettled.get(key) ?? {
      id: newId,
      evidence: [],
      open: openOfForgotten,
    };
    unsettled.delete(key);
    unsettled.set(key, sent);
    if (unsettled.size > limit) {
      const [oldest] = unsettled.keys();
      if (oldest !== undefined) {
        unsettled.delete(oldest);
        openOfForgotten = 1;
      }
    }
    // The thread may have shown it meanwhile, and the same been said anew.
    const settle = (): void => {
      if (unsettled.get(key) === sent) {
        unsettled.delete(key);
      }
    };
    const answered = (outcome: ChatRequestOutcome): void => {
      if (outcome.type === "refused" && outcome.receipt !== "unknown") {
        sent.open -= 1;
      }
    };
    const unanswered = (): ChatUndelivered => {
      if (sent.open > 0) {
        return "unknown";
      }
      settle();
      return "not_sent";
    };
    return {
      id: sent.id,
      showsAs: (ids) => {
        const isKnown = sent.evidence.some(
          (known) =>
            known.length === ids.length &&
            known.every((id, index) => id === ids[index]),
        );
        // Nothing to look for would be found in every thread.
        if (ids.length > 0 && !isKnown) {
          sent.evidence.push(ids);
        }
      },
      attempted: () => {
        sent.open += 1;
      },
      alsoAnswered: answered,
      conclude: (outcome) => {
        answered(outcome);
        // Its receipt is stored, so the id is spent.
        if (outcome.type !== "refused" || outcome.receipt === "used") {
          settle();
          return chatRequestEndOf(outcome);
        }
        return { type: "failed", delivery: unanswered() };
      },
      unanswered,
    };
  };

  /**
   * Tells the ledger what a thread read from the server shows
   * (`shownInChatThread`): the commands seen there were accepted, and the same
   * said from now on is a command of its own.
   */
  const stored = (shown: ReadonlySet<string>): void => {
    for (const [key, { evidence }] of unsettled) {
      if (evidence.some((ids) => ids.every((id) => shown.has(id)))) {
        unsettled.delete(key);
      }
    }
  };

  return { say, stored };
};

export type ChatCommandLedger = ReturnType<typeof createChatCommandLedger>;

/** A call that holds the member's decision or an output. */
const answeredCallSchema = v.pipe(
  v.object({
    type: v.literal("tool-call"),
    id: v.string(),
    approval: v.optional(v.object({ approved: v.optional(v.boolean()) })),
    output: v.optional(v.unknown()),
  }),
  v.check(
    ({ approval, output }) =>
      approval?.approved !== undefined || output !== undefined,
  ),
);

type ShownChatMessage = {
  readonly id: string;
  readonly parts: readonly unknown[];
};

/**
 * The answered calls of a message, each named together with the message: a
 * model's server may use the same call ids again, in another turn or thread.
 */
export const answeredChatCalls = ({ id, parts }: ShownChatMessage): string[] =>
  parts.flatMap((part) => {
    const call = v.safeParse(answeredCallSchema, part);
    return call.success ? [`${id}/${call.output.id}`] : [];
  });

/** What a thread's stored `messages` show a ledger: the messages themselves
 *  and the calls answered in them. */
export const shownInChatThread = (
  messages: readonly ShownChatMessage[],
): ReadonlySet<string> =>
  new Set(
    messages.flatMap((message) => [message.id, ...answeredChatCalls(message)]),
  );
