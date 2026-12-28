import { expect, test } from "bun:test";

import { createEventLoopSlicer, nextMacrotask } from "./event-loop";

test("nextMacrotask continues after queued macrotasks, not as a microtask", async () => {
  const order: string[] = [];
  setImmediate(() => {
    order.push("queued macrotask");
  });
  await Promise.resolve();
  order.push("microtask");
  await nextMacrotask();
  order.push("after nextMacrotask");
  expect(order).toEqual([
    "microtask",
    "queued macrotask",
    "after nextMacrotask",
  ]);
});

test("the slicer yields only once a slice has used its budget", async () => {
  let clock = 0;
  const pause = createEventLoopSlicer({ sliceMs: 10, now: () => clock });
  let queuedRan = false;
  setImmediate(() => {
    queuedRan = true;
  });
  clock = 9;
  await pause();
  expect(queuedRan).toBe(false);
  clock = 10;
  await pause();
  expect(queuedRan).toBe(true);
});

test("passes that share one pause run one after another within its slices", async () => {
  let clock = 0;
  const pause = createEventLoopSlicer({ sliceMs: 10, now: () => clock });
  let isRunning = true;
  let unitsInTurn = 0;
  let mostInOneTurn = 0;
  const startTurn = () => {
    unitsInTurn = 0;
    if (isRunning) {
      setImmediate(startTurn);
    }
  };
  setImmediate(startTurn);
  const finished: string[] = [];
  const pass = async (name: string) => {
    await nextMacrotask();
    for (let unit = 0; unit < 5; unit += 1) {
      await pause();
      clock += 5;
      unitsInTurn += 1;
      mostInOneTurn = Math.max(mostInOneTurn, unitsInTurn);
    }
    finished.push(name);
  };
  await Promise.all([pass("first"), pass("second"), pass("third")]);
  isRunning = false;
  expect(mostInOneTurn).toBe(2);
  expect(finished).toEqual(["first", "second", "third"]);
});
