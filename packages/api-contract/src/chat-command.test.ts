import { describe, expect, test } from "bun:test";

import { CHAT_COMMAND_ERROR_CODE, chatCommandOutcomeOf } from "./chat-command";

const COMMAND_ID = "0198c0de-0000-7000-8000-0000000000c1";
const OTHER_COMMAND_ID = "0198c0de-0000-7000-8000-0000000000c2";
const TURN_ID = "0198c0de-0000-7000-8000-000000000001";

type Answer = Parameters<typeof chatCommandOutcomeOf>[0];

const outcomeOf = (answer: Partial<Answer> & Pick<Answer, "status">) =>
  chatCommandOutcomeOf({
    code: undefined,
    commandId: COMMAND_ID,
    notAccepted: null,
    turnId: null,
    ...answer,
  });

describe("what became of a command whose response arrived", () => {
  test("a stream is the command accepted", () => {
    expect(outcomeOf({ status: 200, turnId: TURN_ID })).toEqual({
      type: "accepted",
    });
  });

  test("a replay names the turn an earlier attempt started", () => {
    expect(
      outcomeOf({
        code: CHAT_COMMAND_ERROR_CODE.replayed,
        status: 409,
        turnId: TURN_ID,
      }),
    ).toEqual({ type: "replayed", turnId: TURN_ID });
  });

  test.each([
    { code: "chat_turn_running", status: 409, turnId: TURN_ID },
    { code: undefined, status: 500, turnId: TURN_ID },
    { code: CHAT_COMMAND_ERROR_CODE.replayed, status: 400, turnId: TURN_ID },
    // Its turn left the thread.
    { code: CHAT_COMMAND_ERROR_CODE.replayed, status: 409, turnId: null },
  ])("a refusal of a command that took its turn is one (%o)", (answer) => {
    expect(outcomeOf(answer)).toEqual({ type: "refused", receipt: "used" });
  });

  test.each([
    { code: CHAT_COMMAND_ERROR_CODE.conflict, status: 409 },
    { code: "chat_turn_running", status: 409 },
    { code: undefined, status: 403 },
    { code: undefined, status: 500 },
  ])(
    "a refusal that names the command holds no receipt of it (%o)",
    (answer) => {
      expect(outcomeOf({ ...answer, notAccepted: COMMAND_ID })).toEqual({
        type: "refused",
        receipt: "none",
      });
    },
  );

  test.each([401, 403, 408, 409, 422, 429, 500, 502, 503])(
    "a %d that does not name the command says nothing of its receipt",
    (status) => {
      for (const notAccepted of [null, "", OTHER_COMMAND_ID]) {
        expect(outcomeOf({ notAccepted, status })).toEqual({
          type: "refused",
          receipt: "unknown",
        });
      }
    },
  );
});
