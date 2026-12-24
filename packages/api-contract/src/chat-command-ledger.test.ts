import { describe, expect, test } from "bun:test";

import type { ChatRequestOutcome } from "./chat-command";
import { createChatCommandLedger } from "./chat-command-ledger";

const SEND = "Summarize the lease";
const TURN_ID = "turn-1";

const REFUSED: ChatRequestOutcome = { type: "refused", receipt: "none" };
const BROKEN_OFF: ChatRequestOutcome = { type: "refused", receipt: "unknown" };

const openLedger = () => {
  let ids = 0;
  return createChatCommandLedger(() => {
    ids += 1;
    return `command-${String(ids)}`;
  });
};

describe("what a command goes out under and comes to", () => {
  test("refused in every attempt, it was not sent and its next try is a new command", () => {
    const ledger = openLedger();
    const said = ledger.say(SEND);
    said.attempted();
    expect(said.conclude(REFUSED)).toEqual({
      type: "failed",
      delivery: "not_sent",
    });
    expect(ledger.say(SEND).id).not.toBe(said.id);
  });

  test("never attempted, it was not sent", () => {
    expect(openLedger().say(SEND).unanswered()).toBe("not_sent");
  });

  test.each([
    { name: "an attempt without an answer", outcome: null },
    { name: "an attempt the server broke off", outcome: BROKEN_OFF },
  ])("a later refusal says nothing of $name", ({ outcome }) => {
    const ledger = openLedger();
    const first = ledger.say(SEND);
    first.attempted();
    if (outcome === null) {
      expect(first.unanswered()).toBe("unknown");
    } else {
      expect(first.conclude(outcome)).toMatchObject({ delivery: "unknown" });
    }
    const second = ledger.say(SEND);
    second.attempted();
    expect(second.conclude(REFUSED)).toMatchObject({ delivery: "unknown" });
    expect(ledger.say(SEND).id).toBe(first.id);
  });

  test("a refusal that arrives late counts as one", () => {
    const ledger = openLedger();
    const first = ledger.say(SEND);
    first.attempted();
    first.attempted();
    expect(first.conclude(REFUSED)).toMatchObject({ delivery: "unknown" });
    first.alsoAnswered(REFUSED);
    const second = ledger.say(SEND);
    second.attempted();
    expect(second.id).toBe(first.id);
    expect(second.conclude(REFUSED)).toMatchObject({ delivery: "not_sent" });
  });

  test.each([
    { name: "a send", adds: ["message-1"] },
    { name: "an answer", adds: [] },
  ])("another command the server takes says nothing of $name", ({ adds }) => {
    const ledger = openLedger();
    const first = ledger.say(SEND);
    for (const messageId of adds) {
      first.adds(messageId);
    }
    first.attempted();
    first.unanswered();
    const other = ledger.say("Summarize the annex");
    other.adds("message-2");
    other.attempted();
    const taken = { type: "accepted", turnId: TURN_ID } as const;
    expect(other.conclude(taken)).toEqual(taken);
    ledger.stored(new Set(["message-2"]));
    expect(ledger.say(SEND).id).toBe(first.id);
  });

  test.each([
    { type: "accepted", turnId: TURN_ID },
    { type: "taken", interruptIds: [], turnId: TURN_ID },
    { type: "replayed", turnId: TURN_ID },
    { type: "given_back" },
    { type: "refused", receipt: "used" },
  ] as const)("$type spends its id", (outcome) => {
    const ledger = openLedger();
    const said = ledger.say(SEND);
    said.attempted();
    said.attempted();
    said.conclude(outcome);
    expect(ledger.say(SEND).id).not.toBe(said.id);
  });

  test("once the thread shows a message of any of its tries, the same words are a new command", () => {
    const ledger = openLedger();
    const first = ledger.say(SEND);
    first.adds("message-1");
    first.attempted();
    first.unanswered();
    const second = ledger.say(SEND);
    second.adds("message-2");
    second.attempted();
    // Read while the second try is on its way.
    ledger.stored(new Set(["message-1"]));
    expect(second.unanswered()).toBe("unknown");
    expect(ledger.say(SEND).id).not.toBe(first.id);
  });
});
