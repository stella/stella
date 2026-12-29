import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  propertyTestDefaultTimeout,
} from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { createTestClock, deferred } from "@stll/test-kit";

import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import {
  createProgressWatchdog,
  enumerateInterleavings,
  withInterleaving,
} from "./transaction-interleaving";

test("enumeration contains every shuffle once and preserves both participant orders", () => {
  const schedules = enumerateInterleavings(
    ["read", "write", "commit"],
    ["read", "write", "commit"],
  );
  expect(schedules).toHaveLength(20);
  expect(new Set(schedules.map((schedule) => schedule.join(","))).size).toBe(
    20,
  );
  for (const schedule of schedules) {
    for (const actor of ["a", "b"] as const) {
      expect(schedule.filter((token) => token.startsWith(`${actor}.`))).toEqual(
        [`${actor}.read`, `${actor}.write`, `${actor}.commit`],
      );
    }
  }
  expect(enumerateInterleavings([], ["commit"])).toEqual([["b.commit"]]);
});

const WINDOW_MS = 100;

test(
  "progress within every window never stalls, and a whole window without it always does",
  async () => {
    await assertProperty(
      "progress within every window never stalls, and a whole window without it always does",
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: WINDOW_MS - 1 }), { maxLength: 30 }),
        async (gaps) => {
          const clock = createTestClock();
          const stalled = new Error("No progress");
          const stalls: number[] = [];
          const watchdog = createProgressWatchdog({
            windowMs: WINDOW_MS,
            clock,
            onStall: () => {
              stalls.push(clock.monotonic());
              return stalled;
            },
          });
          const work = Promise.withResolvers<never>();
          const failure = rejectionOf(watchdog.bounded(work.promise));
          for (const gap of gaps) {
            await clock.advance(gap);
            watchdog.progress();
          }
          const lastProgressMs = clock.monotonic();
          await clock.advance(WINDOW_MS - 1);
          expect(stalls).toEqual([]);
          await clock.advance(1);
          expect(stalls).toEqual([lastProgressMs + WINDOW_MS]);
          expect(await failure).toBe(stalled);
          await watchdog.stop();
          expect(clock.pendingSleepers()).toBe(0);
        },
      ),
      // Test clock only; the file names a database URL for its refusals.
      { numRuns: 100 },
    );
  },
  propertyTestDefaultTimeout(),
);

test("a stopped watchdog leaves no sleeper and never stalls", async () => {
  const clock = createTestClock();
  let stalls = 0;
  const watchdog = createProgressWatchdog({
    windowMs: WINDOW_MS,
    clock,
    onStall: () => {
      stalls += 1;
      return new Error("No progress");
    },
  });
  expect(await watchdog.bounded(Promise.resolve("done"))).toBe("done");
  await watchdog.stop();
  expect(clock.pendingSleepers()).toBe(0);
  await clock.advance(WINDOW_MS * 2);
  expect(stalls).toBe(0);
});

// Nobody waits on the watchdog when it stalls: an unhandled rejection would
// fail this test on its own.
test("a stall nobody waits on is raised by the next wait, even over finished work", async () => {
  const clock = createTestClock();
  const stalled = new Error("No progress");
  const watchdog = createProgressWatchdog({
    windowMs: WINDOW_MS,
    clock,
    onStall: () => stalled,
  });
  await clock.advance(WINDOW_MS);
  expect(await rejectionOf(watchdog.bounded(Promise.resolve("done")))).toBe(
    stalled,
  );
  await watchdog.stop();
});

test("a schedule that ends early stops its watch before it waits for the other participant", async () => {
  const clock = createTestClock();
  const refusal = new Error("The transaction did not open");
  const otherStarted = deferred();
  const releaseOther = deferred();
  const running = rejectionOf(
    withInterleaving({
      clock,
      // Neither participant runs a statement, so nothing connects.
      databaseUrl: "postgres://invalid.test/unused",
      timeoutMs: HAPPY_PATH_TIMEOUT_MS,
      a: {
        steps: [],
        transaction: async () => await Promise.reject(refusal),
      },
      b: {
        steps: [],
        transaction: async () => {
          otherStarted.resolve();
          await releaseOther.promise;
          return await Promise.reject(refusal);
        },
      },
      reset: async () => {},
      readState: async () => null,
      invariant: () => panic("A refused schedule must not complete"),
    }),
  );
  await otherStarted.promise;
  // Lets the refusal reach the cleanup, which now waits for the other one.
  await clock.advance(0);
  expect(clock.pendingSleepers()).toBe(0);
  releaseOther.resolve();
  // The refusal itself, not a stall.
  expect(await running).toEqual(expect.objectContaining({ cause: refusal }));
});

test("a step name or schedule token that spans lines is refused", async () => {
  const step = (name: string) => ({ name, run: async () => {} });
  const options = {
    databaseUrl: "postgres://invalid.test/unused",
    b: { steps: [] },
    reset: async () => {},
    readState: async () => null,
    invariant: () => {},
  };
  for (const lineBreak of ["\n", "\r", String.fromCodePoint(0x20_28)]) {
    expect(
      await rejectionOf(
        withInterleaving({
          ...options,
          a: { steps: [step(`read${lineBreak}a.write`)] },
        }),
      ),
    ).toMatchObject({ message: expect.stringContaining("on one line") });
    // Joined into text, this token would pass for the two steps it names.
    expect(
      await rejectionOf(
        withInterleaving({
          ...options,
          a: { steps: [step("read"), step("write")] },
          schedules: [
            [`a.read${lineBreak}a.write`, "a.commit", "b.commit", "b.commit"],
          ],
        }),
      ),
    ).toMatchObject({ message: expect.stringContaining("on one line") });
  }
});

test("invalid and empty schedule selections fail before opening a database", async () => {
  const options = {
    databaseUrl: "postgres://invalid.test/unused",
    a: { steps: [] },
    b: { steps: [] },
    reset: async () => {},
    readState: async () => null,
    invariant: () => {},
  };
  expect(
    await rejectionOf(withInterleaving({ ...options, schedules: [] })),
  ).toMatchObject({ message: "Interleaving requires at least one schedule" });
  expect(
    await rejectionOf(
      withInterleaving({
        ...options,
        schedules: [["b.commit", "a.commit", "a.extra"]],
      }),
    ),
  ).toMatchObject({ message: "Schedule contains unexpected steps" });
  expect(
    await rejectionOf(
      withInterleaving({ ...options, schedules: [["a.commit", "a.commit"]] }),
    ),
  ).toMatchObject({
    message: expect.stringContaining("Schedule must contain every step"),
  });
});
