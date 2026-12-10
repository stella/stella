import { panic, TaggedError } from "better-result";
import { expect, test } from "bun:test";

import {
  BackfillFailedError,
  BackfillHeldError,
  BackfillLockWaitError,
  BackfillStoppedError,
  type BackfillWaitRecord,
  runBackfillPass,
} from "./backfill-pass";

class DeferredPassError extends TaggedError("DeferredPassError")<{
  message: string;
}> {}

test("committed batches are observed and paced before the next step; completion never sleeps", async () => {
  const events: string[] = [];
  let batchNumber = 0;
  await runBackfillPass({
    step: async () => {
      const value = ++batchNumber;
      events.push(`step:${value}`);
      return { value, done: value === 3, sleepMs: value * 10 };
    },
    onBatch: ({ value }) => {
      events.push(`batch:${value}`);
    },
    sleep: async (milliseconds) => {
      events.push(`sleep:${milliseconds}`);
    },
  });
  expect(events).toEqual([
    "step:1",
    "batch:1",
    "sleep:10",
    "step:2",
    "batch:2",
    "sleep:20",
    "step:3",
    "batch:3",
  ]);
});

test("a governor stop ends a waiting pass at once, where a failed batch retries", async () => {
  const stop = new BackfillStoppedError({
    message: "stopped",
    cause: new Error("statement timeout"),
    reason: "statement_timeout_at_min_size",
    timeouts: 6,
    holdUntil: 1_800_000,
  });
  let steps = 0;
  const sleeps: number[] = [];
  const records: BackfillWaitRecord[] = [];
  const pass = await runBackfillPass({
    step: async () => {
      steps += 1;
      if (steps === 1) {
        throw new BackfillFailedError({
          message: "timed out",
          cause: null,
          holdUntil: null,
          heldSince: null,
        });
      }
      throw stop;
    },
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    clock: () => 0,
    maxWaitMs: 60_000,
    log: (record) => {
      records.push(record);
    },
  });
  expect(pass.isErr() && pass.error).toBe(stop);
  // The failed batch waited once; the stop never waits.
  expect(steps).toBe(2);
  expect(sleeps).toEqual([1000]);
  expect(records.map(({ reason }) => reason)).toEqual(["retry"]);
});

test("an unfinished zero-delay batch advances without calling the sleep adapter", async () => {
  const values: number[] = [];
  let steps = 0;
  let sleeps = 0;
  await runBackfillPass({
    step: async () => ({ value: ++steps, done: steps === 2, sleepMs: 0 }),
    onBatch: ({ value }) => {
      values.push(value);
    },
    sleep: async () => {
      sleeps++;
    },
  });
  expect(values).toEqual([1, 2]);
  expect(sleeps).toBe(0);
});

for (const failureAt of ["step", "observer", "sleep"] as const) {
  test(`a ${failureAt} failure propagates and starts no further batch`, async () => {
    const failure = new DeferredPassError({
      message: `deferred at ${failureAt}`,
    });
    let steps = 0;
    const pass = runBackfillPass({
      step: async () => {
        steps++;
        if (failureAt === "step") {
          throw failure;
        }
        return { value: steps, done: false, sleepMs: 10 };
      },
      onBatch: () => {
        if (failureAt === "observer") {
          throw failure;
        }
      },
      sleep: async () => {
        if (failureAt === "sleep") {
          throw failure;
        }
      },
    });
    const result = await pass;
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBe(failure);
    }
    expect(steps).toBe(1);
  });
}

test("the next step waits for the injected observer and sleep barriers", async () => {
  const observerEntered = Promise.withResolvers<undefined>();
  const releaseObserver = Promise.withResolvers<undefined>();
  const sleepEntered = Promise.withResolvers<undefined>();
  const releaseSleep = Promise.withResolvers<undefined>();
  let steps = 0;
  const pass = runBackfillPass({
    step: async () => ({ value: ++steps, done: steps === 2, sleepMs: 1 }),
    onBatch: async ({ done }) => {
      if (done) {
        return;
      }
      observerEntered.resolve(undefined);
      await releaseObserver.promise;
    },
    sleep: async () => {
      sleepEntered.resolve(undefined);
      await releaseSleep.promise;
    },
  });
  await observerEntered.promise;
  expect(steps).toBe(1);
  releaseObserver.resolve(undefined);
  await sleepEntered.promise;
  expect(steps).toBe(1);
  releaseSleep.resolve(undefined);
  await pass;
  expect(steps).toBe(2);
});

test("a pass without an observer still advances each committed batch", async () => {
  let steps = 0;
  let paced = 0;
  await runBackfillPass({
    step: async () => ({ value: ++steps, done: steps === 2, sleepMs: 7 }),
    sleep: async (milliseconds) => {
      paced += milliseconds;
    },
  });
  expect(steps).toBe(2);
  expect(paced).toBe(7);
});

for (const reason of ["hold", "retry"] as const) {
  test(`${reason} waits with logged numbers then resumes the same checkpoint`, async () => {
    let now = 100;
    let attempts = 0;
    let checkpoint = "saved-cursor";
    const waits: number[] = [];
    const records: unknown[] = [];
    const result = await runBackfillPass({
      clock: () => now,
      sleep: async (milliseconds) => {
        waits.push(milliseconds);
        now += milliseconds;
      },
      log: (record) => {
        records.push(record);
      },
      step: async () => {
        attempts++;
        if (attempts === 1) {
          throw reason === "hold"
            ? new BackfillHeldError({
                message: "deferred",
                holdUntil: 5100,
                heldSince: 100,
              })
            : new BackfillHeldError({
                message: "deferred",
                holdUntil: null,
                heldSince: null,
              });
        }
        expect(checkpoint).toBe("saved-cursor");
        checkpoint = "finished";
        return { done: true, sleepMs: 0, value: checkpoint };
      },
    });
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value.status).toBe("complete");
    }
    expect(attempts).toBe(2);
    expect(waits).toEqual([reason === "hold" ? 5000 : 1000]);
    expect(records).toEqual([
      expect.objectContaining({
        action: "wait",
        reason,
        now: 100,
        sleepMs: waits.at(0),
        waitedMs: 0,
        maxWaitMs: null,
      }),
    ]);
    expect(checkpoint).toBe("finished");
  });
}

test("a maximum wait exits cleanly with resume instructions and leaves the checkpoint intact", async () => {
  let now = 0;
  const checkpoint = { cursor: "saved", writes: 7 };
  const records: { action: string; message: string }[] = [];
  let attempts = 0;
  const result = await runBackfillPass({
    maxWaitMs: 1500,
    clock: () => now,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
    log: (record) => {
      records.push(record);
    },
    step: async () => {
      attempts++;
      throw new BackfillFailedError({
        message: "retry",
        cause: { code: "57014" },
        holdUntil: null,
        heldSince: null,
      });
    },
  });
  expect(result.isOk()).toBe(true);
  if (result.isOk()) {
    expect(result.value).toEqual({
      status: "paused",
      holdUntil: null,
      waitedMs: 1000,
    });
  }
  expect(attempts).toBe(2);
  expect(checkpoint).toEqual({ cursor: "saved", writes: 7 });
  expect(records.map(({ action }) => action)).toEqual(["wait", "paused"]);
  expect(records.at(-1)?.message).toContain("rerun the same command to resume");
});

test("a hold beyond the caller's wait budget exits before sleeping or stepping again", async () => {
  let sleeps = 0;
  const records: unknown[] = [];
  const result = await runBackfillPass({
    maxWaitMs: 10,
    clock: () => 0,
    sleep: async () => {
      sleeps++;
    },
    log: (record) => {
      records.push(record);
    },
    step: async () => {
      throw new BackfillHeldError({
        message: "held",
        holdUntil: 100,
        heldSince: 0,
      });
    },
  });
  expect(result.isOk()).toBe(true);
  if (result.isOk()) {
    expect(result.value).toEqual({
      status: "paused",
      holdUntil: 100,
      waitedMs: 0,
    });
  }
  expect(sleeps).toBe(0);
  expect(records).toEqual([
    expect.objectContaining({ action: "paused", reason: "hold", sleepMs: 100 }),
  ]);
});

for (const reason of ["hold", "retry"] as const) {
  test(`online ${reason} propagates without waiting or advancing another batch`, async () => {
    const databaseError = { code: "57014" };
    const failure =
      reason === "hold"
        ? new BackfillHeldError({
            message: "repair pending",
            holdUntil: 5100,
            heldSince: 100,
          })
        : new BackfillFailedError({
            message: "repair pending",
            cause: databaseError,
            holdUntil: null,
            heldSince: null,
          });
    let attempts = 0;
    let sleeps = 0;
    const result = await runBackfillPass({
      holdPolicy: "propagate",
      clock: () => 100,
      step: async () => {
        attempts++;
        throw failure;
      },
      sleep: async () => {
        sleeps++;
        throw new DeferredPassError({ message: "online repair must defer" });
      },
    });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toBe(failure);
      if (result.error instanceof BackfillFailedError) {
        expect(result.error.cause).toBe(databaseError);
      }
    }
    expect(attempts).toBe(1);
    expect(sleeps).toBe(0);
  });
}

test("an operator retry retains its failure cause while waiting for a durable hold deadline", async () => {
  const cause = { code: "57014" };
  const failure = new BackfillFailedError({
    message: "statement timeout",
    cause,
    holdUntil: 5100,
    heldSince: 100,
  });
  let attempts = 0;
  const waits: number[] = [];
  const records: unknown[] = [];
  const result = await runBackfillPass({
    clock: () => 100,
    step: async () => {
      attempts += 1;
      if (attempts === 1) {
        throw failure;
      }
      return { done: true, sleepMs: 0, value: "complete" };
    },
    sleep: async (milliseconds) => {
      waits.push(milliseconds);
    },
    log: (record) => {
      records.push(record);
    },
  });
  expect(result.isOk()).toBe(true);
  expect(attempts).toBe(2);
  expect(waits).toEqual([5000]);
  expect(records).toEqual([
    expect.objectContaining({ reason: "retry", holdUntil: 5100 }),
  ]);
  expect(failure.cause).toBe(cause);
  expect(failure.cause).toMatchObject({ code: "57014" });
});

/** A pass whose steps follow `script`: "lock" loses a lock wait, "batch" and "last" commit one. */
const runScripted = async (
  script: readonly ("lock" | "batch" | "last")[],
  options: { maxLockWaitMs: number; holdPolicy?: "wait" | "propagate" },
) => {
  let now = 0;
  let index = 0;
  const steps: string[] = [];
  const records: BackfillWaitRecord[] = [];
  const lockWait = new BackfillLockWaitError({
    message: "batch waited on a lock on case_law_sources",
    relation: "case_law_sources",
    cause: { code: "55P03" },
  });
  const result = await runBackfillPass({
    ...options,
    clock: () => now,
    step: async () => {
      const next = script[index] ?? panic("the pass stepped past its script");
      index += 1;
      steps.push(next);
      // Each lost wait spends the lock timeout before it fails.
      now += 200;
      if (next === "lock") {
        throw lockWait;
      }
      return { done: next === "last", sleepMs: 0, value: next };
    },
    sleep: async (milliseconds) => {
      now += milliseconds;
      steps.push(`sleep:${String(milliseconds)}`);
    },
    log: (record) => {
      records.push(record);
    },
  });
  return { result, steps, records, lockWait };
};

test("lost lock waits back off doubling, start over after a committed batch, and the pass completes", async () => {
  const { result, steps, records } = await runScripted(
    ["lock", "lock", "batch", "lock", "last"],
    { maxLockWaitMs: 60_000 },
  );
  expect(result.isOk() && result.value.status).toBe("complete");
  expect(steps).toEqual([
    "lock",
    "sleep:1000",
    "lock",
    "sleep:2000",
    "batch",
    "lock",
    "sleep:1000",
    "last",
  ]);
  expect(
    records.map((record) =>
      record.reason === "lock_wait"
        ? `${record.action}:${String(record.relation)}:${String(record.waitedMs)}`
        : record.reason,
    ),
  ).toEqual([
    "wait:case_law_sources:0",
    "wait:case_law_sources:1200",
    "wait:case_law_sources:0",
  ]);
});

test("lock waits that outlast the patience stop the pass with the lock wait, before another sleep", async () => {
  const { result, steps, records, lockWait } = await runScripted(
    ["lock", "lock", "lock"],
    { maxLockWaitMs: 3000 },
  );
  // 0 + 1000 fits, 1200 + 2000 does not: the second loss ends the pass.
  expect(result.isErr() && result.error).toBe(lockWait);
  expect(steps).toEqual(["lock", "sleep:1000", "lock"]);
  expect(records.at(-1)).toMatchObject({
    action: "stopped",
    reason: "lock_wait",
    relation: "case_law_sources",
    waitedMs: 1200,
  });
});

test("a pass that propagates holds hands a lost lock wait to its caller at once", async () => {
  const { result, steps, lockWait } = await runScripted(["lock"], {
    maxLockWaitMs: 60_000,
    holdPolicy: "propagate",
  });
  expect(result.isErr() && result.error).toBe(lockWait);
  expect(steps).toEqual(["lock"]);
});
