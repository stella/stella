import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import type { ChatRequestOutcome } from "./chat-command";
import {
  answeredChatCalls,
  createChatCommandLedger,
  shownInChatThread,
} from "./chat-command-ledger";
import { engineApprovalId } from "./tests/engine-approval-id";

const SEND = "Summarize the lease";
const TURN_ID = "turn-1";

const ACCEPTED = { type: "accepted", turnId: TURN_ID } as const;
const REFUSED: ChatRequestOutcome = { type: "refused", receipt: "none" };
const BROKEN_OFF: ChatRequestOutcome = { type: "refused", receipt: "unknown" };

const openLedger = (limit?: number) => {
  let ids = 0;
  const ledger = createChatCommandLedger({
    digest: async (content) => `digest of ${content}`,
    limit,
  });
  return {
    say: async (content: string) => {
      ids += 1;
      return await ledger.say({ content, newId: `command-${String(ids)}` });
    },
    stored: ledger.stored,
  };
};

describe("what a command goes out under and comes to", () => {
  test("refused in every attempt, it was not sent and its next try is a new command", async () => {
    const ledger = openLedger();
    const said = await ledger.say(SEND);
    said.attempted();
    expect(said.conclude(REFUSED)).toEqual({
      type: "failed",
      delivery: "not_sent",
    });
    expect((await ledger.say(SEND)).id).not.toBe(said.id);
  });

  test("never attempted, it was not sent", async () => {
    expect((await openLedger().say(SEND)).unanswered()).toBe("not_sent");
  });

  test.each([
    { name: "an attempt without an answer", outcome: null },
    { name: "an attempt the server broke off", outcome: BROKEN_OFF },
  ])("a later refusal says nothing of $name", async ({ outcome }) => {
    const ledger = openLedger();
    const first = await ledger.say(SEND);
    first.attempted();
    if (outcome === null) {
      expect(first.unanswered()).toBe("unknown");
    } else {
      expect(first.conclude(outcome)).toMatchObject({ delivery: "unknown" });
    }
    const second = await ledger.say(SEND);
    second.attempted();
    expect(second.conclude(REFUSED)).toMatchObject({ delivery: "unknown" });
    expect((await ledger.say(SEND)).id).toBe(first.id);
  });

  test("a refusal that arrives late counts as one", async () => {
    const ledger = openLedger();
    const first = await ledger.say(SEND);
    first.attempted();
    first.attempted();
    expect(first.conclude(REFUSED)).toMatchObject({ delivery: "unknown" });
    first.alsoAnswered(REFUSED);
    const second = await ledger.say(SEND);
    second.attempted();
    expect(second.id).toBe(first.id);
    expect(second.conclude(REFUSED)).toMatchObject({ delivery: "not_sent" });
  });

  test.each([ACCEPTED, { type: "replayed", turnId: TURN_ID }] as const)(
    "$type beside the refusal a try goes by keeps its id, for the next try to join the turn",
    async (outcome) => {
      const ledger = openLedger();
      const first = await ledger.say(SEND);
      first.showsAs(["message-1"]);
      first.attempted();
      first.attempted();
      first.alsoAnswered(outcome);
      expect(first.conclude(REFUSED)).toMatchObject({ delivery: "unknown" });
      expect((await ledger.say(SEND)).id).toBe(first.id);
      ledger.stored(new Set(["message-1"]));
      expect((await ledger.say(SEND)).id).not.toBe(first.id);
    },
  );

  test.each([
    { name: "a send", shown: ["message-1"] },
    { name: "an answer", shown: ["call-1", "call-2"] },
  ])(
    "another command the server takes says nothing of $name",
    async ({ shown }) => {
      const ledger = openLedger();
      const first = await ledger.say(SEND);
      first.showsAs(shown);
      first.attempted();
      first.unanswered();
      const other = await ledger.say("Summarize the annex");
      other.showsAs(["message-2"]);
      other.attempted();
      expect(other.conclude(ACCEPTED)).toEqual(ACCEPTED);
      ledger.stored(new Set(["message-2"]));
      expect((await ledger.say(SEND)).id).toBe(first.id);
    },
  );

  test.each([
    ACCEPTED,
    { type: "taken", interruptIds: [], turnId: TURN_ID },
    { type: "replayed", turnId: TURN_ID },
    { type: "given_back" },
    { type: "refused", receipt: "used" },
  ] as const)("$type spends its id", async (outcome) => {
    const ledger = openLedger();
    const said = await ledger.say(SEND);
    said.attempted();
    said.attempted();
    said.conclude(outcome);
    expect((await ledger.say(SEND)).id).not.toBe(said.id);
  });

  test("once the thread shows a message of any of its tries, the same words are a new command", async () => {
    const ledger = openLedger();
    const first = await ledger.say(SEND);
    first.showsAs(["message-1"]);
    first.attempted();
    first.unanswered();
    const second = await ledger.say(SEND);
    second.showsAs(["message-2"]);
    second.attempted();
    // Read while the second try is on its way.
    ledger.stored(new Set(["message-1"]));
    const anew = await ledger.say(SEND);
    expect(anew.id).not.toBe(first.id);
    // What becomes of the second try says nothing of the command said anew.
    expect(second.conclude(ACCEPTED)).toEqual(ACCEPTED);
    expect((await ledger.say(SEND)).id).toBe(anew.id);
  });

  test("an answer is settled once the thread shows each of its calls answered", async () => {
    const ledger = openLedger();
    const answer = await ledger.say(SEND);
    answer.showsAs(["call-1", "call-2"]);
    answer.attempted();
    answer.unanswered();
    ledger.stored(new Set(["call-1"]));
    expect((await ledger.say(SEND)).id).toBe(answer.id);
    ledger.stored(new Set(["call-1", "call-2"]));
    expect((await ledger.say(SEND)).id).not.toBe(answer.id);
  });

  test("an answer is settled by its own message, not by another whose call has the same id", async () => {
    const ledger = openLedger();
    const parts = [{ type: "tool-call", id: "call_0", output: "Yes" }];
    const answer = await ledger.say(SEND);
    answer.showsAs(answeredChatCalls({ id: "message-1", parts }));
    answer.attempted();
    answer.unanswered();
    ledger.stored(shownInChatThread([{ id: "message-2", parts }]));
    expect((await ledger.say(SEND)).id).toBe(answer.id);
    ledger.stored(shownInChatThread([{ id: "message-1", parts }]));
    expect((await ledger.say(SEND)).id).not.toBe(answer.id);
  });

  test("a command that shows as nothing in the thread is settled by no thread", async () => {
    const ledger = openLedger();
    const answer = await ledger.say(SEND);
    answer.showsAs([]);
    answer.attempted();
    answer.unanswered();
    ledger.stored(new Set(["message-1"]));
    expect((await ledger.say(SEND)).id).toBe(answer.id);
  });
});

describe("a ledger at its limit", () => {
  const LIMIT = 3;

  test("forgets the command left open the longest, and calls none unsent from then on", async () => {
    const ledger = openLedger(LIMIT);
    const open = async (content: string) => {
      const said = await ledger.say(content);
      said.attempted();
      expect(said.unanswered()).toBe("unknown");
      return said.id;
    };
    await open("first");
    const kept = await open("second");
    await open("third");
    // Said again, a command is no longer the oldest.
    const first = await open("first");
    expect(await open("fourth")).not.toBe(kept);

    expect(await open("first")).toBe(first);
    const second = await ledger.say("second");
    expect(second.id).not.toBe(kept);
    second.attempted();
    expect(second.conclude(REFUSED)).toMatchObject({ delivery: "unknown" });
  });

  const CONTENTS = ["a", "b", "c", "d", "e"] as const;
  const steps = fc.array(
    fc.record({
      content: fc.constantFrom(...CONTENTS),
      // What becomes of each attempt of one try; it goes by the last.
      attempts: fc.array(fc.constantFrom("lost", "refused"), {
        minLength: 1,
        maxLength: 3,
      }),
      after: fc.constantFrom("nothing", "accepted", "shown"),
    }),
    { maxLength: 24 },
  );

  test("says only what the server may have made of the attempts, whatever the tries", async () => {
    await assertProperty(
      "says only what the server may have made of the attempts, whatever the tries",
      fc.asyncProperty(
        steps,
        fc.constantFrom(2, CONTENTS.length),
        async (tries, limit) => {
          const ledger = openLedger(limit);
          // Attempts nobody refused, of what was said since it was last known
          // to be with the server.
          const open = new Map<string, { id: string; attempts: number }>();
          const contentOf = new Map<string, string>();
          for (const { content, attempts, after } of tries) {
            const said = await ledger.say(content);
            said.showsAs([said.id]);
            expect(contentOf.get(said.id) ?? content).toBe(content);
            contentOf.set(said.id, content);
            const before = open.get(content);
            const now = {
              id: said.id,
              attempts:
                (before?.attempts ?? 0) +
                attempts.filter((attempt) => attempt === "lost").length,
            };
            const remembersAll = limit === CONTENTS.length;
            if (remembersAll && before !== undefined) {
              expect(said.id).toBe(before.id);
            }
            for (const _ of attempts) {
              said.attempted();
            }
            for (const attempt of attempts.slice(0, -1)) {
              if (attempt === "refused") {
                said.alsoAnswered(REFUSED);
              }
            }
            const end =
              attempts.at(-1) === "refused"
                ? said.conclude(REFUSED)
                : ({ type: "failed", delivery: said.unanswered() } as const);
            const delivery = end.type === "failed" ? end.delivery : end.type;
            if (now.attempts > 0) {
              expect(delivery).toBe("unknown");
              open.set(content, now);
            } else if (remembersAll) {
              expect(delivery).toBe("not_sent");
            }
            if (after === "nothing") {
              continue;
            }
            if (after === "accepted") {
              const again = await ledger.say(content);
              again.attempted();
              again.conclude(ACCEPTED);
              contentOf.set(again.id, content);
            } else {
              ledger.stored(new Set([said.id]));
            }
            open.delete(content);
          }
        },
      ),
    );
  });
});

test("a thread shows its messages, and the calls answered in them", () => {
  const parts = [
    { type: "text", content: "Which lease?" },
    { type: "tool-call", id: "approved", approval: { approved: false } },
    { type: "tool-call", id: "asked", output: { answers: [] } },
    {
      type: "tool-call",
      id: "waiting",
      approval: { id: engineApprovalId("waiting") },
    },
    { type: "tool-call", id: "running" },
  ];
  expect(answeredChatCalls({ id: "message-2", parts })).toEqual([
    "message-2/approved",
    "message-2/asked",
  ]);
  expect(
    shownInChatThread([
      { id: "message-1", parts: [] },
      { id: "message-2", parts },
    ]),
  ).toEqual(
    new Set([
      "message-1",
      "message-2",
      "message-2/approved",
      "message-2/asked",
    ]),
  );
});
