import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { createDebouncer } from "./debouncer";

type FakeClock = {
  now: () => number;
  setTimer: (callback: () => void, delayMs: number) => number;
  clearTimer: (handle: number) => void;
  advance: (ms: number) => void;
};

const createFakeClock = (): FakeClock => {
  let time = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();

  const setTimer = (callback: () => void, delayMs: number): number => {
    const id = nextId;
    nextId += 1;
    timers.set(id, { at: time + Math.max(0, delayMs), callback });
    return id;
  };

  const clearTimer = (handle: number): void => {
    timers.delete(handle);
  };

  const advance = (ms: number): void => {
    const target = time + Math.max(0, ms);
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Number.POSITIVE_INFINITY;
      for (const [id, entry] of timers) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      time = earliestAt;
      entry?.callback();
    }
    time = target;
  };

  return { now: () => time, setTimer, clearTimer, advance };
};

describe("createDebouncer", () => {
  test("coalesces rapid calls and invokes with the latest arguments after wait", () => {
    const clock = createFakeClock();
    const seen: string[] = [];
    const debouncer = createDebouncer({
      invoke: (value: string) => {
        seen.push(value);
        return value.toUpperCase();
      },
      wait: 100,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    debouncer.call("a");
    expect(debouncer.isPending()).toBe(true);
    clock.advance(60);
    debouncer.call("b");
    clock.advance(60);
    expect(seen).toEqual([]);
    expect(debouncer.isPending()).toBe(true);
    clock.advance(40);
    expect(seen).toEqual(["b"]);
    expect(debouncer.isPending()).toBe(false);
  });

  test("enforces maxWait from the start of a burst and resets after firing or cancelling", () => {
    const clock = createFakeClock();
    const seen: number[] = [];
    const debouncer = createDebouncer({
      invoke: (n: number) => {
        seen.push(n);
      },
      wait: 100,
      maxWait: 250,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    debouncer.call(1); // t=0, burstStart=0
    clock.advance(80);
    debouncer.call(2); // t=80
    clock.advance(80);
    debouncer.call(3); // t=160
    clock.advance(80);
    debouncer.call(4); // t=240, remaining maxWait = 10
    expect(seen).toEqual([]);
    clock.advance(10); // t=250 -> fires!
    expect(seen).toEqual([4]);
    expect(debouncer.isPending()).toBe(false);

    // Next burst starts a fresh maxWait clock.
    debouncer.call(5); // t=250, burstStart=250
    clock.advance(80);
    debouncer.cancel();
    expect(debouncer.isPending()).toBe(false);
    clock.advance(500);
    expect(seen).toEqual([4]);
  });

  test("flush invokes immediately with latest args, prevents duplicate timer fire, and is a no-op when idle", () => {
    const clock = createFakeClock();
    const seen: string[] = [];
    const debouncer = createDebouncer({
      invoke: (value: string) => {
        seen.push(value);
        return `res:${value}`;
      },
      wait: 100,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    expect(debouncer.flush()).toBeUndefined();
    expect(seen).toEqual([]);

    debouncer.call("first");
    debouncer.call("second");
    expect(debouncer.flush()).toBe("res:second");
    expect(debouncer.isPending()).toBe(false);
    expect(seen).toEqual(["second"]);

    // Advancing past wait must not double-fire.
    clock.advance(200);
    expect(seen).toEqual(["second"]);

    // Subsequent flush when idle returns lastResult without invoking again.
    expect(debouncer.flush()).toBe("res:second");
    expect(seen).toEqual(["second"]);
  });

  test("leading invokes immediately on the first call of a burst and trails subsequent calls", () => {
    const clock = createFakeClock();
    const seen: string[] = [];
    const debouncer = createDebouncer({
      invoke: (value: string) => {
        seen.push(value);
        return value;
      },
      wait: 100,
      leading: true,
      maxWait: 100,
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

    expect(debouncer.call("first")).toBe("first");
    expect(seen).toEqual(["first"]);
    expect(debouncer.isPending()).toBe(false);

    clock.advance(40);
    debouncer.call("second");
    expect(debouncer.isPending()).toBe(true);
    expect(seen).toEqual(["first"]);

    clock.advance(60);
    expect(seen).toEqual(["first", "second"]);
    expect(debouncer.isPending()).toBe(false);

    // After quiet window expires, next call fires on the leading edge again.
    clock.advance(150);
    expect(debouncer.call("third")).toBe("third");
    expect(seen).toEqual(["first", "second", "third"]);
  });

  test("model property: random call/advance/flush/cancel sequences match reference oracle", async () => {
    type Op =
      | { kind: "call"; arg: number }
      | { kind: "advance"; ms: number }
      | { kind: "flush" }
      | { kind: "cancel" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("call" as const),
        arg: fc.integer({ min: 0, max: 50 }),
      }),
      fc.record({
        kind: fc.constant("advance" as const),
        ms: fc.integer({ min: 0, max: 120 }),
      }),
      fc.constant({ kind: "flush" as const }),
      fc.constant({ kind: "cancel" as const }),
    );

    await assertProperty(
      "model property: random call/advance/flush/cancel sequences match reference oracle",
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        fc.option(fc.integer({ min: 1, max: 120 }), { nil: undefined }),
        fc.array(opArb, { maxLength: 30 }),
        (wait, rawMaxWait, ops) => {
          const clock = createFakeClock();
          const actual: { at: number; arg: number }[] = [];
          const debouncer = createDebouncer({
            invoke: (arg: number) => {
              actual.push({ at: clock.now(), arg });
              return arg;
            },
            wait,
            maxWait: rawMaxWait,
            now: clock.now,
            setTimer: clock.setTimer,
            clearTimer: clock.clearTimer,
          });

          // Reference oracle
          const effectiveMaxWait =
            rawMaxWait === undefined ? undefined : Math.max(wait, rawMaxWait);
          let oracleTime = 0;
          let oraclePending: number | null = null;
          let oracleBurstStart: number | null = null;
          let oracleFireAt: number | null = null;
          const expected: { at: number; arg: number }[] = [];

          const oracleFire = (at: number): void => {
            if (oraclePending !== null) {
              expected.push({ at, arg: oraclePending });
              oraclePending = null;
              oracleBurstStart = null;
              oracleFireAt = null;
            }
          };

          for (const op of ops) {
            if (op.kind === "call") {
              debouncer.call(op.arg);
              oraclePending = op.arg;
              oracleBurstStart ??= oracleTime;
              if (
                effectiveMaxWait !== undefined &&
                oracleTime - oracleBurstStart >= effectiveMaxWait
              ) {
                oracleFire(oracleTime);
              } else {
                const deadline =
                  effectiveMaxWait !== undefined
                    ? Math.min(
                        oracleTime + wait,
                        oracleBurstStart + effectiveMaxWait,
                      )
                    : oracleTime + wait;
                oracleFireAt = deadline;
              }
            } else if (op.kind === "advance") {
              clock.advance(op.ms);
              const target = oracleTime + op.ms;
              if (oracleFireAt !== null && oracleFireAt <= target) {
                oracleFire(oracleFireAt);
              }
              oracleTime = target;
            } else if (op.kind === "flush") {
              debouncer.flush();
              oracleFire(oracleTime);
            } else {
              debouncer.cancel();
              oraclePending = null;
              oracleBurstStart = null;
              oracleFireAt = null;
            }

            expect(debouncer.isPending()).toBe(oraclePending !== null);
            expect(actual).toEqual(expected);
          }
        },
      ),
    );
  });
});
