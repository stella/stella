import { describe, expect, spyOn, test } from "bun:test";
import fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { awaitBesideInOrder, timeArm } from "./search-telemetry";

type Ending = { ok: true; value: number } | { ok: false; reason: string };

type Answer =
  | { type: "values"; values: [number, number] }
  | { type: "failed"; reason: unknown };

const endingArbitrary: fc.Arbitrary<Ending> = fc.oneof(
  fc.record({ ok: fc.constant(true as const), value: fc.integer() }),
  fc.record({
    ok: fc.constant(false as const),
    reason: fc.constantFrom("first refused", "second refused", "thrown"),
  }),
);

const settled = (ending: Ending): Promise<number> =>
  ending.ok
    ? Promise.resolve(ending.value)
    : Promise.reject(new Error(ending.reason));

const answerOf = async (read: Promise<[number, number]>): Promise<Answer> => {
  try {
    return { type: "values", values: await read };
  } catch (error) {
    return { type: "failed", reason: error };
  }
};

/** A read the test settles by hand, and whether it has. */
const deferred = (ending: Ending) => {
  let settle = () => {};
  let done = false;
  const promise = new Promise<number>((resolve, reject) => {
    settle = () => {
      done = true;
      if (ending.ok) {
        resolve(ending.value);
      } else {
        reject(new Error(ending.reason));
      }
    };
  });
  return { promise, settle: () => settle(), done: () => done };
};

describe("two reads beside each other", () => {
  test("two reads awaited beside each other answer as the same reads one after the other", async () => {
    await assertProperty(
      "two reads awaited beside each other answer as the same reads one after the other",
      fc.asyncProperty(
        endingArbitrary,
        endingArbitrary,
        fc.boolean(),
        async (firstEnding, secondEnding, secondSettlesFirst) => {
          // The serial read, kept as the oracle: the second read only after
          // the first answered.
          const serial = await answerOf(
            (async (): Promise<[number, number]> => {
              const first = await settled(firstEnding);
              const second = await settled(secondEnding);
              return [first, second];
            })(),
          );

          const first = deferred(firstEnding);
          const second = deferred(secondEnding);
          let bothDoneWhenAnswered = false;
          const answering = answerOf(
            awaitBesideInOrder(first.promise, second.promise).finally(() => {
              bothDoneWhenAnswered = first.done() && second.done();
            }),
          );
          const [earlier, later] = secondSettlesFirst
            ? [second, first]
            : [first, second];
          earlier.settle();
          await Promise.resolve();
          later.settle();
          const beside = await answering;

          // The same answer, and a failure is the first read's before the
          // second's whichever settled first.
          if (serial.type === "failed" && beside.type === "failed") {
            expect(String(beside.reason)).toBe(String(serial.reason));
          } else {
            expect(beside).toEqual(serial);
          }
          // Nothing is left running once it answers.
          expect(bothDoneWhenAnswered).toBe(true);
        },
      ),
    );
  });
});

describe("an arm's own time", () => {
  test("is recorded once when its read settles, answered or refused", async () => {
    let nowMs = 1000;
    const clock = spyOn(performance, "now").mockImplementation(() => nowMs);
    const recorded: number[] = [];
    try {
      const answered = deferred({ ok: true, value: 1 });
      const refused = deferred({ ok: false, reason: "refused" });
      const answeredArm = timeArm(answered.promise, (ms) => recorded.push(ms));
      const refusedArm = timeArm(refused.promise, (ms) => recorded.push(ms));
      nowMs += 12;
      answered.settle();
      expect(await answeredArm).toBe(1);
      nowMs += 5;
      refused.settle();
      expect(
        await answerOf(refusedArm.then((value) => [value, value])),
      ).toEqual({ type: "failed", reason: new Error("refused") });
    } finally {
      clock.mockRestore();
    }
    expect(recorded).toEqual([12, 17]);
  });
});
