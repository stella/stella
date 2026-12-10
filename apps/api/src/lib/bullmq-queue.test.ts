import type { BackendFactory, RedisQueueBackend } from "bullmq";
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import { BullMqWorker } from "@/api/lib/bullmq-queue";
import type { BullMqWorkerErrorLog } from "@/api/lib/bullmq-queue";
import {
  REDIS_REPLY_BACKOFF_INITIAL_MS,
  REDIS_REPLY_BACKOFF_MAX_MS,
} from "@/api/lib/redis-error-classification";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

const START_MS = Date.UTC(2026, 0, 1);

/** What Bun's Valkey client raises for an error reply. */
const reply = (message: string): Error =>
  Object.assign(new Error(message), { code: "ERR_REDIS_SERVER_ERROR" });

const NOPERM = "NOPERM No permissions to access a key";

/** The waits between refused fetches, written out: doubling up to the cap. */
const LADDER = [
  REDIS_REPLY_BACKOFF_INITIAL_MS,
  2000,
  4000,
  8000,
  16_000,
  32_000,
  REDIS_REPLY_BACKOFF_MAX_MS,
  REDIS_REPLY_BACKOFF_MAX_MS,
] as const;

// A worker that refetches without waiting never yields to the timers, so it
// would hang the test rather than fail it. Past this many calls the fake
// stops answering, which ends the loop and lets the assertions report it.
const HOT_LOOP_LIMIT = 100;
const STALLED = new Promise<never>(() => {});

type Answer = "refuse" | "empty";

type FakeBackend = {
  /** Calls the worker sent to fetch a job. */
  fetches: number;
  /** Calls the worker sent to block on the queue's marker key. */
  markerWaits: number;
  fetch: Answer;
  markerWait: Answer;
  /** Ends the marker wait in flight, as a new job's marker would. */
  releaseMarkerWait: () => void;
  readonly factory: BackendFactory<RedisQueueBackend>;
};

/**
 * A queue backend that answers the worker's fetch and marker wait as the test
 * says and every other call with nothing. The worker under test is the real
 * BullMQ fetch loop with the real `BullMqWorker` on top; only Valkey is fake.
 */
const fakeBackend = (): FakeBackend => {
  let marker = Promise.withResolvers<undefined>();
  const state: FakeBackend = {
    fetches: 0,
    markerWaits: 0,
    fetch: "refuse",
    markerWait: "empty",
    releaseMarkerWait: () => {
      marker.resolve(undefined);
      marker = Promise.withResolvers<undefined>();
    },
    factory: () => backend,
  };
  const handlers: Record<string, unknown> = {
    minimumBlockTimeout: 0.001,
    maximumBlockTimeout: 10,
    closing: undefined,
    moveToActive: async () => {
      state.fetches += 1;
      if (state.fetches > HOT_LOOP_LIMIT) {
        return await STALLED;
      }
      if (state.fetch === "refuse") {
        throw reply(NOPERM);
      }
      return [];
    },
    waitForJob: async () => {
      state.markerWaits += 1;
      if (state.markerWaits > HOT_LOOP_LIMIT) {
        return await STALLED;
      }
      if (state.markerWait === "refuse") {
        throw reply(NOPERM);
      }
      // An empty queue holds the blocking wait until a marker arrives.
      await marker.promise;
      return undefined;
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fake answers the calls the fetch loop makes and every other backend call with a no-op
  const backend = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (typeof key !== "string" || key === "then") {
          return undefined;
        }
        if (Object.hasOwn(handlers, key)) {
          return handlers[key];
        }
        if (key === "on" || key === "once" || key === "removeListener") {
          return () => backend;
        }
        return async () => undefined;
      },
      // The worker wraps the marker wait to see its failures.
      set: (_target, key, value) => {
        if (typeof key !== "string") {
          return false;
        }
        handlers[key] = value;
        return true;
      },
    },
  ) as RedisQueueBackend;
  return state;
};

/** Let the worker run every continuation that is ready, without the clock. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 200; turn += 1) {
    await Promise.resolve();
  }
};

const advance = async (milliseconds: number): Promise<void> => {
  jest.advanceTimersByTime(milliseconds);
  await settle();
};

const DEFAULT_ERROR_LOG: BullMqWorkerErrorLog = {
  event: "reply_backoff.worker_error",
};

const startWorker = async (
  backend: FakeBackend,
  errorLog = DEFAULT_ERROR_LOG,
) => {
  const worker = new BullMqWorker(
    "reply-backoff",
    async () => undefined,
    {
      errorLog,
      connection: {},
      autorun: false,
      skipStalledCheck: true,
      skipLockRenewal: true,
    },
    backend.factory,
  );
  const errors: unknown[] = [];
  worker.on("error", (error) => {
    errors.push(error);
  });
  const running = worker.run();
  await settle();
  return { worker, errors, running };
};

// After a failed marker wait BullMQ pauses this long before waiting again, on
// a timer nothing can end early. A close that lands in it returns after it.
const MARKER_RETRY_PAUSE_MS = 100;

/** Close the worker, stepping the clock past BullMQ's own retry pause. */
const closeWorker = async (
  worker: { close: () => Promise<void> },
  running: Promise<void>,
): Promise<void> => {
  const closed = worker.close();
  await advance(MARKER_RETRY_PAUSE_MS);
  await closed;
  await running;
};

/**
 * Step the fake clock through `waits`, checking that the counted call happens
 * exactly when each wait ends and not a millisecond before.
 */
const expectCallsAfter = async (
  calls: () => number,
  waits: readonly number[],
): Promise<void> => {
  for (const waitMs of waits) {
    const before = calls();
    await advance(waitMs - 1);
    expect({ waitMs, calls: calls() }).toEqual({ waitMs, calls: before });
    await advance(1);
    expect({ waitMs, calls: calls() }).toEqual({ waitMs, calls: before + 1 });
  }
};

describe("BullMqWorker reply backoff", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START_MS });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("a refused fetch waits out an exponential backoff instead of retrying at once", async () => {
    const backend = fakeBackend();
    const { worker, errors, running } = await startWorker(backend);

    // Unpatched, BullMQ refetches in the same turn after every refusal and
    // would have hit the hot-loop limit by now.
    expect(backend.fetches).toBe(1);

    await expectCallsAfter(() => backend.fetches, LADDER);
    // One error event per fetch: the event rate is the fetch rate.
    expect(errors).toHaveLength(backend.fetches);

    await worker.close();
    await running;
  });

  test("a fetch that succeeds clears the backoff", async () => {
    const backend = fakeBackend();
    const { worker, running } = await startWorker(backend);
    await expectCallsAfter(() => backend.fetches, LADDER.slice(0, 4));

    // The grant arrives: the next fetch finds an empty queue and the worker
    // blocks on the marker key.
    backend.fetch = "empty";
    await expectCallsAfter(() => backend.fetches, [16_000]);
    expect(backend.markerWaits).toBe(1);

    // The grant goes again, and a job's marker wakes the worker: its fetch is
    // refused, and the marker wait it goes back to waits out the window.
    backend.fetch = "refuse";
    backend.markerWait = "refuse";
    backend.releaseMarkerWait();
    await settle();
    expect({
      fetches: backend.fetches,
      markerWaits: backend.markerWaits,
    }).toEqual({ fetches: 7, markerWaits: 1 });

    // The ladder restarts from the first step, not from the step after the
    // 16 s the earlier run had reached.
    await expectCallsAfter(() => backend.markerWaits, [1000, 2000, 4000]);

    await closeWorker(worker, running);
  });

  test("a refused blocking marker wait is held to the same backoff", async () => {
    const backend = fakeBackend();
    // An empty queue drains the worker, so it blocks on the marker key next.
    backend.fetch = "empty";
    backend.markerWait = "refuse";
    const { worker, running } = await startWorker(backend);

    // Without the backoff BullMQ pauses 100 ms between refused marker waits.
    expect(backend.markerWaits).toBe(1);
    await expectCallsAfter(() => backend.markerWaits, LADDER.slice(0, 5));

    await closeWorker(worker, running);
  });

  test("closing ends a pending backoff at once", async () => {
    const backend = fakeBackend();
    const { worker, running } = await startWorker(backend);
    await expectCallsAfter(() => backend.fetches, LADDER);
    const fetchesBeforeClose = backend.fetches;

    // The worker now sits in a 60 s window. The fake clock is never advanced
    // again, so a close that waited the window out would never return.
    await worker.close();
    await running;

    expect(backend.fetches - fetchesBeforeClose).toBe(0);
  });

  test("pausing ends a pending backoff and fetches nothing", async () => {
    const backend = fakeBackend();
    const { worker, running } = await startWorker(backend);
    await expectCallsAfter(() => backend.fetches, LADDER);
    const fetchesBeforePause = backend.fetches;

    // As with close, the clock stands still: a pause that waited for the
    // window would never return.
    await worker.pause();
    await advance(2 * REDIS_REPLY_BACKOFF_MAX_MS);
    expect(backend.fetches - fetchesBeforePause).toBe(0);

    await worker.close();
    await running;
  });

  test("a pause outside the fetch path keeps its own length during a backoff", async () => {
    const backend = fakeBackend();
    const { worker, running } = await startWorker(backend);
    await expectCallsAfter(() => backend.fetches, LADDER);

    // BullMQ pauses like this before retrying job completion after a
    // connection error. The open 60 s fetch window must not stretch it.
    let paused = false;
    const pauseThenMark = async (): Promise<void> => {
      await worker.delay(500);
      paused = true;
    };
    const pausing = pauseThenMark();
    await advance(500);
    expect(paused).toBe(true);
    await pausing;

    await worker.close();
    await running;
  });

  test("errors from outside the fetch path do not defer a fetch", async () => {
    const backend = fakeBackend();
    const { worker, running } = await startWorker(backend);

    // Lock renewal, the stalled check and job completion report through the
    // same event. However many there are, the ladder only counts fetches.
    for (const waitMs of LADDER.slice(0, 4)) {
      for (let sideError = 0; sideError < 5; sideError += 1) {
        worker.emit("error", reply(NOPERM));
      }
      await expectCallsAfter(() => backend.fetches, [waitMs]);
    }

    await worker.close();
    await running;
  });

  test("a refusal long after the previous window starts the ladder over", async () => {
    const backend = fakeBackend();
    backend.fetch = "empty";
    backend.markerWait = "refuse";
    const { worker, running } = await startWorker(backend);
    expect(backend.markerWaits).toBe(1);

    // The next marker wait holds without a fetch: nothing clears the count.
    backend.markerWait = "empty";
    await expectCallsAfter(
      () => backend.markerWaits,
      [REDIS_REPLY_BACKOFF_INITIAL_MS],
    );
    await advance(2 * REDIS_REPLY_BACKOFF_MAX_MS);

    // A job's marker wakes the worker into a refused fetch, then refused
    // marker waits. Without the decay the fetch would be the second refusal
    // of one run, and the first wait after it 2 s.
    backend.fetch = "refuse";
    backend.markerWait = "refuse";
    backend.releaseMarkerWait();
    await settle();
    await expectCallsAfter(() => backend.markerWaits, [1000, 2000, 4000]);

    await closeWorker(worker, running);
  });
});

describe("BullMqWorker error log", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START_MS });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("every worker logs its errors through the tallying logger", async () => {
    const logs = installRecordingLogger();
    try {
      const backend = fakeBackend();
      const { worker, running } = await startWorker(backend);
      await expectCallsAfter(() => backend.fetches, LADDER.slice(0, 4));

      // Five refusals inside one interval: the leading line only, under the
      // event the worker was built with, graded as a refused ACL user.
      expect(
        logs.records.map((record) => [record.severityText, record.message]),
      ).toEqual([["ERROR", "reply_backoff.worker_error"]]);
      expect(logs.records.at(0)?.attributes).toMatchObject({
        "failure.shadow_reason": "redis_access_denied",
      });

      await worker.close();
      await running;
    } finally {
      logs.restore();
    }
  });

  test("an error the worker claims stays out of the shared logger", async () => {
    const logs = installRecordingLogger();
    try {
      const claimed: Error[] = [];
      const backend = fakeBackend();
      const { worker, running } = await startWorker(backend, {
        event: "reply_backoff.worker_error",
        claim: (error) => {
          claimed.push(error);
          return true;
        },
      });

      expect(claimed).toHaveLength(1);
      expect(logs.records).toEqual([]);

      await worker.close();
      await running;
    } finally {
      logs.restore();
    }
  });
});
