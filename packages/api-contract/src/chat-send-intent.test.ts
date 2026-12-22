import { describe, expect, test } from "bun:test";

import {
  CHAT_MEMBER_SEND_ACTION,
  CHAT_SEND_INTENT,
  CHAT_SEND_WAIT,
  CHAT_TURN_STEERING,
  chatSendIntent,
  type ChatThreadSendState,
  isChatSendSteering,
} from "./chat-send-intent";

const STEERINGS = Object.values(CHAT_TURN_STEERING);
const WAITS = Object.values(CHAT_SEND_WAIT);
const STATES: readonly ChatThreadSendState[] = [
  { type: "idle" },
  ...STEERINGS.flatMap((steering) => [
    { type: "working", steering } satisfies ChatThreadSendState,
    ...WAITS.map(
      (wait) =>
        ({
          type: "waiting_on_member",
          steering,
          wait,
        }) satisfies ChatThreadSendState,
    ),
  ]),
];
const ACTIONS = Object.values(CHAT_MEMBER_SEND_ACTION);

const isSteerableTurn = (state: ChatThreadSendState) =>
  state.type !== "idle" && state.steering === CHAT_TURN_STEERING.steerable;

const awaitsAnswer = (state: ChatThreadSendState) =>
  state.type === "waiting_on_member" && state.wait === CHAT_SEND_WAIT.question;

const answersThenSteers = (state: ChatThreadSendState) =>
  state.type === "waiting_on_member" &&
  state.wait === CHAT_SEND_WAIT.questionSet &&
  isSteerableTurn(state);

const asksSecret = (state: ChatThreadSendState) =>
  state.type === "waiting_on_member" &&
  state.wait === CHAT_SEND_WAIT.secretQuestion;

describe("chatSendIntent", () => {
  test("a plain send while a card asks for a secret stays in the box, and only then", () => {
    for (const state of STATES) {
      for (const action of ACTIONS) {
        expect(
          chatSendIntent(state, action) === CHAT_SEND_INTENT.enterInCard,
        ).toBe(asksSecret(state) && action === CHAT_MEMBER_SEND_ACTION.send);
      }
    }
  });

  test("a plain send answers an open question, and nothing else a turn waits on", () => {
    for (const state of STATES) {
      for (const action of ACTIONS) {
        expect(
          chatSendIntent(state, action) === CHAT_SEND_INTENT.answerQuestion,
        ).toBe(awaitsAnswer(state) && action === CHAT_MEMBER_SEND_ACTION.send);
      }
    }
  });

  test("a plain send to several questions answers and steers, only where the turn takes messages", () => {
    for (const state of STATES) {
      for (const action of ACTIONS) {
        expect(
          chatSendIntent(state, action) === CHAT_SEND_INTENT.answerThenSteer,
        ).toBe(
          answersThenSteers(state) && action === CHAT_MEMBER_SEND_ACTION.send,
        );
      }
    }
  });

  test("starts a turn on an idle thread, and only there", () => {
    for (const state of STATES) {
      for (const action of ACTIONS) {
        expect(chatSendIntent(state, action) === CHAT_SEND_INTENT.start).toBe(
          state.type === "idle",
        );
      }
    }
  });

  test("the queue action queues behind any turn", () => {
    for (const state of STATES) {
      if (state.type !== "idle") {
        expect(chatSendIntent(state, CHAT_MEMBER_SEND_ACTION.queue)).toBe(
          CHAT_SEND_INTENT.queue,
        );
      }
    }
  });

  test("a plain send steers a turn that takes messages, unless it answers the turn's question or may be a secret", () => {
    for (const state of STATES) {
      expect(
        chatSendIntent(state, CHAT_MEMBER_SEND_ACTION.send) ===
          CHAT_SEND_INTENT.steer,
      ).toBe(
        isSteerableTurn(state) &&
          !asksSecret(state) &&
          !awaitsAnswer(state) &&
          !answersThenSteers(state),
      );
    }
  });

  test("a turn that takes no message mid-turn is never steered; a plain send waits for its end", () => {
    for (const state of STATES) {
      if (state.type !== "idle" && !isSteerableTurn(state)) {
        for (const action of ACTIONS) {
          expect(chatSendIntent(state, action)).not.toBe(
            CHAT_SEND_INTENT.steer,
          );
        }
      }
    }
  });

  test("a plain send steers, answers or stays exactly where the queue action differs from it", () => {
    for (const state of STATES) {
      expect(
        isChatSendSteering(state) ||
          asksSecret(state) ||
          awaitsAnswer(state) ||
          answersThenSteers(state),
      ).toBe(
        chatSendIntent(state, CHAT_MEMBER_SEND_ACTION.queue) !==
          chatSendIntent(state, CHAT_MEMBER_SEND_ACTION.send),
      );
    }
  });
});
