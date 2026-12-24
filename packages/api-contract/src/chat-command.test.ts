import { describe, expect, test } from "bun:test";

import { CHAT_COMMAND_ERROR_CODE, chatRequestOutcomeOf } from "./chat-command";

const COMMAND_ID = "0198c0de-0000-7000-8000-0000000000c1";
const OTHER_COMMAND_ID = "0198c0de-0000-7000-8000-0000000000c2";
const TURN_ID = "0198c0de-0000-7000-8000-000000000001";

type Answer = Parameters<typeof chatRequestOutcomeOf>[0];

const outcomeOf = (answer: Partial<Answer> & Pick<Answer, "status">) =>
  chatRequestOutcomeOf({
    code: undefined,
    commandId: COMMAND_ID,
    notAccepted: null,
    turnId: null,
    ...answer,
  });

const FAILED_STATUSES = [400, 401, 403, 408, 409, 422, 429, 500, 502, 503];

describe("what became of any chat request whose response arrived", () => {
  test("a refusal that names a turn says that the turn has it", () => {
    for (const commandId of [COMMAND_ID, null]) {
      for (const status of FAILED_STATUSES) {
        for (const code of [undefined, "chat_turn_running"]) {
          expect(
            outcomeOf({ code, commandId, status, turnId: TURN_ID }),
          ).toEqual({ type: "taken" });
        }
      }
    }
  });
});

describe("what became of a request that is no command", () => {
  test.each([
    { status: 400, receipt: "none" },
    { status: 409, receipt: "none" },
    { status: 429, receipt: "none" },
    { status: 408, receipt: "unknown" },
    { status: 500, receipt: "unknown" },
    { status: 503, receipt: "unknown" },
  ] as const)(
    "a $status that names no turn leaves its receipt $receipt",
    ({ receipt, status }) => {
      expect(outcomeOf({ commandId: null, status })).toEqual({
        type: "refused",
        receipt,
      });
    },
  );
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

  test("a replay whose turn has left the thread names a spent command", () => {
    expect(
      outcomeOf({ code: CHAT_COMMAND_ERROR_CODE.replayed, status: 409 }),
    ).toEqual({ type: "refused", receipt: "used" });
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

  test.each(FAILED_STATUSES)(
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
