import { describe, expect, test } from "bun:test";

import { CHAT_COMMAND_ERROR_CODE, chatRequestOutcomeOf } from "./chat-command";
import { CHAT_RESPONSE_HEADER } from "./chat-response-headers";

const COMMAND_ID = "0198c0de-0000-7000-8000-0000000000c1";
const OTHER_COMMAND_ID = "0198c0de-0000-7000-8000-0000000000c2";
const TURN_ID = "0198c0de-0000-7000-8000-000000000001";

type Answer = {
  code?: string | undefined;
  commandId?: string | null;
  interruptsCommitted?: string;
  notAccepted?: string | null;
  resumed?: readonly string[];
  status: number;
  turnId?: string;
};

const outcomeOf = ({
  code,
  commandId = COMMAND_ID,
  interruptsCommitted,
  notAccepted = null,
  resumed = [],
  status,
  turnId,
}: Answer) => {
  const headers = new Headers();
  for (const [name, value] of [
    [CHAT_RESPONSE_HEADER.turnId, turnId],
    [CHAT_RESPONSE_HEADER.interruptsCommitted, interruptsCommitted],
    [CHAT_RESPONSE_HEADER.commandNotAccepted, notAccepted],
  ] as const) {
    if (value !== undefined && value !== null) {
      headers.set(name, value);
    }
  }
  return chatRequestOutcomeOf({
    code,
    commandId,
    headers,
    resumed: new Set(resumed),
    status,
  });
};

const FAILED_STATUSES = [400, 401, 403, 408, 409, 422, 429, 500, 502, 503];

describe("what became of any chat request whose response arrived", () => {
  test("a refusal that names a turn says that the turn has it", () => {
    for (const commandId of [COMMAND_ID, null]) {
      for (const status of FAILED_STATUSES) {
        for (const code of [undefined, "chat_turn_running"]) {
          expect(
            outcomeOf({ code, commandId, status, turnId: TURN_ID }),
          ).toEqual({ type: "taken", interruptIds: [], turnId: TURN_ID });
        }
      }
    }
  });

  test("a turn that keeps none of the answers it was given gave them back", () => {
    const answered = { resumed: ["save", "send"], turnId: TURN_ID };
    for (const status of FAILED_STATUSES) {
      expect(outcomeOf({ ...answered, status })).toEqual({
        type: "given_back",
      });
      expect(
        outcomeOf({ ...answered, interruptsCommitted: "other", status }),
      ).toEqual({ type: "given_back" });
      expect(
        outcomeOf({ ...answered, interruptsCommitted: "save,other", status }),
      ).toEqual({ type: "taken", interruptIds: ["save"], turnId: TURN_ID });
    }
  });
});

describe("what a refusal that names neither turn nor command says of its request", () => {
  test.each([
    { status: 400, receipt: "none" },
    { status: 409, receipt: "none" },
    { status: 429, receipt: "none" },
    { status: 408, receipt: "unknown" },
    { status: 500, receipt: "unknown" },
    { status: 503, receipt: "unknown" },
  ] as const)(
    "a $status leaves its receipt $receipt",
    ({ receipt, status }) => {
      for (const commandId of [COMMAND_ID, null]) {
        for (const notAccepted of [null, "", OTHER_COMMAND_ID]) {
          expect(outcomeOf({ commandId, notAccepted, status })).toEqual({
            type: "refused",
            receipt,
          });
        }
      }
    },
  );
});

describe("what became of a command whose response arrived", () => {
  test("a stream is the command accepted", () => {
    expect(outcomeOf({ status: 200, turnId: TURN_ID })).toEqual({
      type: "accepted",
      turnId: TURN_ID,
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
});
