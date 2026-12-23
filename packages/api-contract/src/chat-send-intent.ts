import { panic } from "better-result";
import * as v from "valibot";

/**
 * Whether the thread's running turn takes a message mid-turn, as the server
 * knows it from the turn's own run: `steerable` while it runs on a computer
 * whose harness reports `steer`; `not_steerable` for a cloud turn, which
 * takes nothing mid-turn, for a harness that does not report it, and for a
 * turn with no run. Clients read it, never derive it.
 */
export const CHAT_TURN_STEERING = {
  steerable: "steerable",
  notSteerable: "not_steerable",
} as const;
export type ChatTurnSteering =
  (typeof CHAT_TURN_STEERING)[keyof typeof CHAT_TURN_STEERING];

export const chatTurnSteeringSchema = v.picklist([
  CHAT_TURN_STEERING.steerable,
  CHAT_TURN_STEERING.notSteerable,
]);

/**
 * The CUSTOM stream event that says whether the turn takes a message
 * mid-turn (`ChatTurnSteering`), sent once when a read of a turn on the
 * member's computer starts. A turn that sends none (a cloud turn) takes
 * nothing mid-turn. A rejoined stream replays it from the run log; a thread
 * opened later reads it from its page (`activeTurnSteering`).
 */
export const CHAT_TURN_STEERING_EVENT = "stella.turn.steering";

export const chatTurnSteeringEventSchema = v.strictObject({
  steering: chatTurnSteeringSchema,
});
export type ChatTurnSteeringEvent = v.InferOutput<
  typeof chatTurnSteeringEventSchema
>;

/**
 * What a turn that waits on the member waits for, as far as it decides where
 * a typed message goes:
 * - `question`: one open question card whose answer the member's own words
 *   can be. A card with several questions is one only where its answer has a
 *   place for a reply to the whole card.
 * - `question_set`: several questions whose answers are keyed by question, so
 *   the words could only be given to one of them by guessing; they go to the
 *   run as a message after the options picked.
 * - `options_only`: a question that takes nothing but its options.
 * - `secret_question`: a question that asks for a secret among others or alone.
 * - `approval`: a request for permission.
 * - `other`: any other card, or several waits at once.
 */
export const CHAT_SEND_WAIT = {
  question: "question",
  questionSet: "question_set",
  optionsOnly: "options_only",
  secretQuestion: "secret_question",
  approval: "approval",
  other: "other",
} as const;
export type ChatSendWait = (typeof CHAT_SEND_WAIT)[keyof typeof CHAT_SEND_WAIT];

/**
 * What a chat thread is doing when the member sends, with whether its turn
 * takes a message mid-turn (`ChatTurnSteering`):
 * - `idle`: no turn runs.
 * - `working`: a turn answers.
 * - `waiting_on_member`: a turn stopped to wait on the member (an approval,
 *   a question).
 */
export type ChatThreadSendState =
  | { type: "idle" }
  | { type: "working"; steering: ChatTurnSteering }
  | {
      type: "waiting_on_member";
      steering: ChatTurnSteering;
      wait: ChatSendWait;
    };

/**
 * What the member did: `send` is the composer's plain send (Enter, the send
 * button, the send shown while a turn runs); `queue` is the explicit action
 * that holds a message until the turn ends (Cmd/Ctrl+Enter).
 */
export const CHAT_MEMBER_SEND_ACTION = {
  send: "send",
  queue: "queue",
} as const;
export type ChatMemberSendAction =
  (typeof CHAT_MEMBER_SEND_ACTION)[keyof typeof CHAT_MEMBER_SEND_ACTION];

/**
 * Where the message goes: `start` a new turn, `queue` it behind the turn,
 * `answer_question` the turn waits on, so it goes on at once,
 * `answer_then_steer`: answer its questions with the options picked and steer
 * the turn with the message once they are taken, or `steer` the turn with it.
 * A steer into a turn that waits on the member first declines the approval it
 * shows, so the turn goes on with the message. `enter_in_card` sends nothing:
 * the message box keeps the words, and says that the card takes the secret.
 */
export const CHAT_SEND_INTENT = {
  start: "start",
  queue: "queue",
  steer: "steer",
  answerQuestion: "answer_question",
  answerThenSteer: "answer_then_steer",
  enterInCard: "enter_in_card",
} as const;
export type ChatSendIntent =
  (typeof CHAT_SEND_INTENT)[keyof typeof CHAT_SEND_INTENT];

/**
 * What a plain send does while a turn works: a turn that takes a message
 * mid-turn is steered with it; any other turn (a cloud turn among them)
 * keeps the message until its end.
 */
const PLAIN_SEND_WHILE_WORKING = {
  steerable: CHAT_SEND_INTENT.steer,
  not_steerable: CHAT_SEND_INTENT.queue,
} as const satisfies Record<ChatTurnSteering, ChatSendIntent>;

/**
 * What a plain send does while a turn waits on something a message does not
 * answer: a turn that takes a message mid-turn has the shown approval
 * declined and goes on with the message (a client never dismisses a question
 * for it, since that stops the turn; the message then waits behind the
 * question); any other turn keeps what it asked, and the message waits until
 * the member answers and the turn ends, so nothing is declined for a message
 * the turn could not take.
 */
const PLAIN_SEND_WHILE_WAITING = {
  steerable: CHAT_SEND_INTENT.steer,
  not_steerable: CHAT_SEND_INTENT.queue,
} as const satisfies Record<ChatTurnSteering, ChatSendIntent>;

/**
 * What a plain send does by what the turn waits on. Words typed into the
 * composer are never consent to a permission request. While a card asks for a
 * secret they may be that secret, which a queue or a steer would show in the
 * conversation, so they stay where they are. A set of questions is answered only where
 * the turn then takes the words mid-turn; elsewhere they wait behind it.
 */
const PLAIN_SEND_WHILE_WAITING_ON = {
  question: {
    steerable: CHAT_SEND_INTENT.answerQuestion,
    not_steerable: CHAT_SEND_INTENT.answerQuestion,
  },
  question_set: {
    steerable: CHAT_SEND_INTENT.answerThenSteer,
    not_steerable: CHAT_SEND_INTENT.queue,
  },
  options_only: PLAIN_SEND_WHILE_WAITING,
  secret_question: {
    steerable: CHAT_SEND_INTENT.enterInCard,
    not_steerable: CHAT_SEND_INTENT.enterInCard,
  },
  approval: PLAIN_SEND_WHILE_WAITING,
  other: PLAIN_SEND_WHILE_WAITING,
} as const satisfies Record<
  ChatSendWait,
  Record<ChatTurnSteering, ChatSendIntent>
>;

const plainSendIntent = (state: ChatThreadSendState): ChatSendIntent => {
  switch (state.type) {
    case "idle":
      return CHAT_SEND_INTENT.start;
    case "working":
      return PLAIN_SEND_WHILE_WORKING[state.steering];
    case "waiting_on_member":
      return PLAIN_SEND_WHILE_WAITING_ON[state.wait][state.steering];
    default:
      state satisfies never;
      return panic("Unhandled thread send state");
  }
};

/**
 * Where a member's message goes, by what the thread is doing and what the
 * member did. Every client reads its send routing from here.
 *
 * On an idle thread every message starts a turn; nothing runs to queue
 * behind. Otherwise the queue action always queues, and a plain send goes
 * where `PLAIN_SEND_WHILE_WORKING` and `PLAIN_SEND_WHILE_WAITING_ON` say.
 * Only a message of words alone answers a question; one with files, or sent anonymized, waits behind it.
 */
export const chatSendIntent = (
  state: ChatThreadSendState,
  action: ChatMemberSendAction,
): ChatSendIntent => {
  switch (action) {
    case CHAT_MEMBER_SEND_ACTION.send:
      return plainSendIntent(state);
    case CHAT_MEMBER_SEND_ACTION.queue:
      return state.type === "idle"
        ? CHAT_SEND_INTENT.start
        : CHAT_SEND_INTENT.queue;
    default:
      action satisfies never;
      return panic(`Unhandled send action: ${String(action)}`);
  }
};

/**
 * Whether a plain send steers the running turn in this state, which is
 * exactly where the explicit queue action does something a plain send does
 * not. The composer names its send by it.
 */
export const isChatSendSteering = (state: ChatThreadSendState): boolean =>
  chatSendIntent(state, CHAT_MEMBER_SEND_ACTION.send) ===
  CHAT_SEND_INTENT.steer;
