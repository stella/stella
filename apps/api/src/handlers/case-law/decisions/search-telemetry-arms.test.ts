import { describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  awaitBesideInOrder,
  beginPageDetails,
  CASE_LAW_SEARCH_STAGE,
  createCaseLawSearchTrace,
  timeArm,
} from "./search-telemetry";

type Ending = { ok: true; value: number } | { ok: false; reason: string };

type Answer<TValues = [number, number]> =
  { type: "values"; values: TValues } | { type: "failed"; reason: unknown };

const endingArbitrary: fc.Arbitrary<Ending> = fc.oneof(
  fc.record({ ok: fc.constant(true as const), value: fc.integer() }),
  fc.record({
    ok: fc.constant(false as const),
    reason: fc.constantFrom("first refused", "second refused", "thrown"),
  }),
);

const settled = async (ending: Ending): Promise<number> => {
  if (ending.ok) {
    return await Promise.resolve(ending.value);
  }
  throw new Error(ending.reason);
};

const answerOf = async <TValues>(
  read: Promise<TValues>,
): Promise<Answer<TValues>> => {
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
          let stopped: AbortSignal | undefined;
          const answering = answerOf(
            awaitBesideInOrder(first.promise, async (signal) => {
              stopped = signal;
              return await second.promise;
            }).finally(() => {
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
          // The second read is told to stop exactly when the first failed.
          expect(stopped?.aborted).toBe(!firstEnding.ok);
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
      const answeredArm = timeArm(answered.promise, (ms) => {
        recorded.push(ms);
      });
      const refusedArm = timeArm(refused.promise, (ms) => {
        recorded.push(ms);
      });
      nowMs += 12;
      answered.settle();
      expect(await answeredArm).toBe(1);
      nowMs += 5;
      refused.settle();
      expect(await answerOf(refusedArm)).toEqual({
        type: "failed",
        reason: new Error("refused"),
      });
    } finally {
      clock.mockRestore();
    }
    expect(recorded).toEqual([12, 17]);
  });
});

/** Lets every pending continuation run, so an arm records before the clock moves. */
const drain = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe("a page's alternates and words, read beside each other", () => {
  const withClock = async (
    run: (advance: (ms: number) => void) => Promise<void>,
  ) => {
    let nowMs = 1000;
    const clock = spyOn(performance, "now").mockImplementation(() => nowMs);
    try {
      await run((ms) => {
        nowMs += ms;
      });
    } finally {
      clock.mockRestore();
    }
  };

  test("the stage is the slower read, each arm its own, and the alternates a database read", async () => {
    await withClock(async (advance) => {
      const trace = createCaseLawSearchTrace("CZE");
      const alternates = deferred({ ok: true, value: 1 });
      const words = deferred({ ok: true, value: 2 });
      const details = beginPageDetails(trace);
      expect(trace.phase).toBe("page_details");
      expect(trace.stages.current()).toBe(CASE_LAW_SEARCH_STAGE.pageDetails);
      const reading = details.read(
        alternates.promise,
        async () => await words.promise,
      );
      advance(10);
      words.settle();
      await drain();
      advance(20);
      alternates.settle();
      expect(await reading).toEqual([1, 2]);

      expect(trace.stages.current()).toBe("unstaged");
      expect(trace.stages.timing().pageDetails).toBe(30);
      expect(trace.arms).toMatchObject({ alternatesMs: 30, pageWordsMs: 10 });
      expect(trace.dbTimer.timing().msByRead.alternates).toBe(30);
    });
  });

  test("a failed alternates read stops the words read and is the answer, and the stage closes", async () => {
    await withClock(async () => {
      const trace = createCaseLawSearchTrace("CZE");
      const alternates = deferred({ ok: false, reason: "alternates refused" });
      let stopped: AbortSignal | undefined;
      const reading = beginPageDetails(trace).read(
        alternates.promise,
        async (signal) => {
          stopped = signal;
          // The words read ends when it is told to stop, as the engine
          // client does with an aborted request.
          return await new Promise<number>((resolve) => {
            signal.addEventListener("abort", () => resolve(0));
          });
        },
      );
      expect(stopped?.aborted).toBe(false);
      alternates.settle();
      expect(await answerOf(reading)).toEqual({
        type: "failed",
        reason: new Error("alternates refused"),
      });
      expect(stopped?.aborted).toBe(true);
      expect(trace.stages.current()).toBe("unstaged");
    });
  });

  test("a failed words read is the answer once the alternates answered", async () => {
    await withClock(async () => {
      const trace = createCaseLawSearchTrace("CZE");
      const reading = beginPageDetails(trace).read(
        Promise.resolve(1),
        async () => await Promise.reject(new Error("words refused")),
      );
      expect(await answerOf(reading)).toEqual({
        type: "failed",
        reason: new Error("words refused"),
      });
      expect(trace.stages.current()).toBe("unstaged");
    });
  });
});
