import { type BackendFactory, RedisQueueBackend } from "bullmq";
import { jest } from "bun:test";

/** What Bun's Valkey client raises for an error reply. */
export const reply = (message: string): Error =>
  Object.assign(new Error(message), { code: "ERR_REDIS_SERVER_ERROR" });

export const NOPERM = "NOPERM No permissions to access a key";

// A worker that refetches without waiting never yields to the timers, so it
// would hang the test rather than fail it. Past this many calls the fake
// stops answering, which ends the loop and lets the assertions report it.
const HOT_LOOP_LIMIT = 100;
const STALLED = Promise.withResolvers<never>().promise;

type Answer = "refuse" | "empty";

export type FakeBackend = {
  /** Calls the worker sent to fetch a job. */
  fetches: number;
  /** Calls the worker sent to block on the queue's marker key. */
  markerWaits: number;
  fetch: Answer;
  markerWait: Answer;
  /** The error reply a refusal carries. */
  refusal: string;
  /** Ends the marker wait in flight, as a new job's marker would. */
  releaseMarkerWait: () => void;
  readonly factory: BackendFactory<RedisQueueBackend>;
};

/**
 * A queue backend that answers the worker's fetch and marker wait as the test
 * says and every other call with nothing. The worker under test is the real
 * BullMQ fetch loop with the real `BullMqWorker` on top; only Valkey is fake.
 */
export const fakeBackend = (): FakeBackend => {
  let marker = Promise.withResolvers<undefined>();
  const state: FakeBackend = {
    fetches: 0,
    markerWaits: 0,
    fetch: "refuse",
    markerWait: "empty",
    refusal: NOPERM,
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
        throw reply(state.refusal);
      }
      return [];
    },
    moveStalledJobsToWait: async () => {
      if (state.fetch === "refuse") {
        throw reply(state.refusal);
      }
      return [];
    },
    waitForJob: async () => {
      state.markerWaits += 1;
      if (state.markerWaits > HOT_LOOP_LIMIT) {
        return await STALLED;
      }
      if (state.markerWait === "refuse") {
        throw reply(state.refusal);
      }
      // An empty queue holds the blocking wait until a marker arrives.
      await marker.promise;
      return undefined;
    },
  };
  // The traps own all state and never connect to Valkey.
  const backend = new Proxy(RedisQueueBackend.prototype, {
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
  });
  return state;
};

/** Let the worker run every continuation that is ready, without the clock. */
export const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 200; turn += 1) {
    await Promise.resolve();
  }
};

export const advance = async (milliseconds: number): Promise<void> => {
  jest.advanceTimersByTime(milliseconds);
  await settle();
};
