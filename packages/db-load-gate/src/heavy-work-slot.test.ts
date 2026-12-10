import { TaggedError } from "better-result";
import { expect, test } from "bun:test";

import {
  createHeavyWorkSlot,
  type HeavyWorkSession,
  tryAcquireBackfillTransactionSlot,
  tryAcquireRefreshTransactionSlot,
} from "./heavy-work-slot";

class PriorityProbeError extends TaggedError("PriorityProbeError")<{
  message: string;
}> {}

test("a failed priority probe releases work and closing releases intent without replacing the error", async () => {
  const failure = new PriorityProbeError({
    message: "injected priority probe failure",
  });
  let workHeld = false;
  let intentHeld = false;
  let priorityProbes = 0;
  const slot = createHeavyWorkSlot({
    kind: "backfill_batch",
    session: {
      query: async (statement) => {
        if (statement.includes("pg_try_advisory_lock_shared")) {
          intentHeld = true;
          return [{ acquired: true }];
        }
        if (statement.includes("pg_try_advisory_lock(")) {
          workHeld = true;
          return [{ acquired: true }];
        }
        if (statement.includes("pg_advisory_unlock_shared")) {
          const acquired = intentHeld;
          intentHeld = false;
          return [{ acquired }];
        }
        if (statement.includes("pg_advisory_unlock(")) {
          const acquired = workHeld;
          workHeld = false;
          return [{ acquired }];
        }
        priorityProbes += 1;
        if (priorityProbes === 2) {
          expect(workHeld).toBe(true);
          expect(intentHeld).toBe(true);
          throw failure;
        }
        return [{ acquired: true }];
      },
    },
  });

  const acquisition = await slot.tryAcquire();
  expect(acquisition.isErr()).toBe(true);
  if (acquisition.isErr()) {
    expect(acquisition.error.cause).toBe(failure);
  }
  expect(priorityProbes).toBe(2);
  expect(workHeld).toBe(false);
  await slot.close();
  expect(workHeld).toBe(false);
  expect(intentHeld).toBe(false);
});

// The last release before operator jobs used this key; keep the rollout contract pinned.
const OLD_BACKFILL_INTENT_KEY = 3;

test("backfill keeps the deployed intent key while operator intent includes an old-reader alias", async () => {
  for (const [kind, expectedKeys] of [
    ["backfill_batch", [OLD_BACKFILL_INTENT_KEY]],
    ["operator_job", [4, 2]],
  ] as const) {
    const registrations: number[] = [];
    const releases: number[] = [];
    const slot = createHeavyWorkSlot({
      kind,
      session: {
        query: async (statement, parameters) => {
          const key = parameters.at(1);
          if (key === undefined) {
            throw new TypeError("missing advisory key");
          }
          if (statement.includes("pg_try_advisory_lock_shared")) {
            registrations.push(key);
          }
          if (statement.includes("pg_advisory_unlock_shared")) {
            releases.push(key);
          }
          return [{ acquired: true }];
        },
      },
    });
    expect((await slot.tryAcquire()).unwrap()).toBe(true);
    expect((await slot.tryAcquire()).unwrap()).toBe(true);
    expect(registrations).toEqual([...expectedKeys]);
    await slot.close();
    await slot.close();
    expect(releases).toEqual(expectedKeys.toReversed());
  }
});

const REFRESH_INTENT_KEY = 5;

test("a backfill yields to a registered refresh, and a refresh to index, repair and operator work", async () => {
  const probedKeys = async (
    acquire: (session: HeavyWorkSession) => Promise<boolean>,
  ) => {
    const probes: number[][] = [];
    await acquire({
      query: async (statement, parameters) => {
        if (statement.includes("pg_locks")) {
          probes.push(parameters.slice(1));
        }
        return [{ acquired: true }];
      },
    });
    return probes.at(0) ?? [];
  };
  expect(
    (await probedKeys(tryAcquireBackfillTransactionSlot)).toSorted(
      (a, b) => a - b,
    ),
  ).toEqual([1, 2, 4, REFRESH_INTENT_KEY]);
  expect(
    (
      await probedKeys(
        async (session) =>
          await tryAcquireRefreshTransactionSlot(session, {
            waitMs: 0,
            pollMs: 1,
            sleep: async () => {},
            clock: () => 0,
          }),
      )
    ).toSorted((a, b) => a - b),
  ).toEqual([1, 2, 4]);
});

test("a refresh registers its intent first, waits out the batch in flight, and gives up after its wait", async () => {
  const run = async ({
    busyPolls,
    higher = false,
    clock = () => 0,
    onSleep = () => {},
  }: {
    busyPolls: number;
    higher?: boolean;
    clock?: () => number;
    onSleep?: () => void;
  }) => {
    const calls: string[] = [];
    let workTries = 0;
    let slept = 0;
    const acquired = await tryAcquireRefreshTransactionSlot(
      {
        query: async (statement, parameters) => {
          if (
            statement.includes("pg_try_advisory_xact_lock(") &&
            parameters.at(1) === REFRESH_INTENT_KEY
          ) {
            calls.push(`intent:${String(parameters.at(1))}`);
            return [{ acquired: true }];
          }
          if (statement.includes("pg_try_advisory_xact_lock(")) {
            workTries += 1;
            calls.push("work");
            return [{ acquired: workTries > busyPolls }];
          }
          calls.push("priority");
          return [{ acquired: !higher }];
        },
      },
      {
        waitMs: 100,
        pollMs: 10,
        sleep: async () => {
          slept += 1;
          onSleep();
        },
        clock,
      },
    );
    return { acquired, calls, slept };
  };

  const waited = await run({ busyPolls: 3 });
  expect(waited.acquired).toBe(true);
  expect(waited.calls.at(0)).toBe(`intent:${String(REFRESH_INTENT_KEY)}`);
  expect(waited.slept).toBe(3);
  // Holding the work lock ends the wait; nothing can outrank it from there.
  expect(waited.calls.at(-1)).toBe("work");

  // A batch that outlasts the wait holds this run, even on a frozen clock.
  const outlasted = await run({ busyPolls: Infinity });
  expect(outlasted.acquired).toBe(false);
  expect(outlasted.slept).toBe(10);
  let now = 0;
  const timed = await run({
    busyPolls: Infinity,
    clock: () => {
      now += 40;
      return now;
    },
  });
  expect(timed.acquired).toBe(false);
  expect(timed.slept).toBeLessThan(10);

  // A sleep that overruns the wait admits nothing, even once the batch ends.
  let late = 0;
  const overslept = await run({
    busyPolls: 1,
    clock: () => late,
    onSleep: () => {
      late = 101;
    },
  });
  expect(overslept.acquired).toBe(false);
  expect(overslept.slept).toBe(1);
  expect(overslept.calls.filter((call) => call === "work")).toHaveLength(1);

  // Higher-priority work holding the work lock is never waited on.
  const outranked = await run({ busyPolls: 0, higher: true });
  expect(outranked.acquired).toBe(false);
  expect(outranked.slept).toBe(0);
  expect(outranked.calls).not.toContain("work");
});

test("a session holding the work lock is asked again each time and releases it once outranked", async () => {
  let outranked = false;
  let workHeld = false;
  let workTakes = 0;
  const slot = createHeavyWorkSlot({
    kind: "backfill_batch",
    session: {
      query: async (statement) => {
        if (statement.includes("pg_try_advisory_lock(")) {
          workTakes += 1;
          workHeld = true;
          return [{ acquired: true }];
        }
        if (statement.includes("pg_advisory_unlock(")) {
          const acquired = workHeld;
          workHeld = false;
          return [{ acquired }];
        }
        if (statement.includes("pg_locks")) {
          return [{ acquired: !outranked }];
        }
        return [{ acquired: true }];
      },
    },
  });
  expect((await slot.tryAcquire()).unwrap()).toBe(true);
  expect((await slot.tryAcquire()).unwrap()).toBe(true);
  // Still held: the second ask kept the lock it had instead of taking it again.
  expect(workTakes).toBe(1);
  outranked = true;
  expect((await slot.tryAcquire()).unwrap()).toBe(false);
  expect(workHeld).toBe(false);
  await slot.close();
});
