import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { deferred } from "@stll/test-kit";

import {
  createRedisDoorbell,
  createRedisRunBell,
} from "@/api/lib/desktop-runner/doorbell";
import {
  RedisClientClosedError,
  TimeoutError,
} from "@/api/lib/errors/tagged-errors";
import { REDIS_CLIENT_CONNECT_TIMEOUT_LABEL } from "@/api/lib/redis-client";
import {
  installRecordingAnalytics,
  installRecordingLogger,
  type RecordingAnalytics,
  type RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type DoorbellClient = ReturnType<
  Parameters<typeof createRedisDoorbell>[0]["createClient"]
>;

/** Values in arrival order; `next` waits for one not yet taken. */
const inbox = <T>() => {
  const items: T[] = [];
  const waiting: ((value: T) => void)[] = [];
  return {
    push: (value: T) => {
      const waiter = waiting.shift();
      if (waiter === undefined) {
        items.push(value);
      } else {
        waiter(value);
      }
    },
    next: async (): Promise<T> => {
      if (items.length > 0) {
        const [value] = items.splice(0, 1);
        return value ?? panic("an inbox item went missing");
      }
      const arrived = Promise.withResolvers<T>();
      waiting.push(arrived.resolve);
      return await arrived.promise;
    },
  };
};

type Attempt = { outcome: "refused" | "subscribed" };
type Retry = { ms: number; run: () => void; cancelled: () => boolean };

/** A subscriber whose connection stays up while its first SUBSCRIBEs fail. */
const flakySubscriber = (failures: number) => {
  const calls = { subscribe: 0, unsubscribe: 0 };
  const listeners = new Map<string, (message: string) => void>();
  const reconnects = new Set<() => void>();
  const attempts = inbox<Attempt>();
  const retries = inbox<Retry>();
  const client = {
    publish: async () => await Promise.resolve(0),
    subscribe: async (channel: string, listener: (message: string) => void) => {
      calls.subscribe += 1;
      if (calls.subscribe <= failures) {
        attempts.push({ outcome: "refused" });
        throw new Error("SUBSCRIBE refused");
      }
      listeners.set(channel, listener);
      attempts.push({ outcome: "subscribed" });
      return await Promise.resolve(1);
    },
    unsubscribe: async (channel: string) => {
      calls.unsubscribe += 1;
      listeners.delete(channel);
      await Promise.resolve();
    },
    onReconnect: (handler: () => void) => {
      reconnects.add(handler);
      return () => {
        reconnects.delete(handler);
      };
    },
    connect: async () => await Promise.resolve(),
    onClose: () => () => undefined,
    close: () => undefined,
  };
  const doorbell = createRedisDoorbell({
    createClient: () => asTestRaw<DoorbellClient>(client),
    scheduleRetry: (run, ms) => {
      const state = { cancelled: false };
      retries.push({ ms, run, cancelled: () => state.cancelled });
      return () => {
        state.cancelled = true;
      };
    },
  });
  const reconnect = () => {
    for (const handler of reconnects) {
      handler();
    }
  };
  return { doorbell, calls, listeners, attempts, retries, reconnect };
};

describe("redis doorbell subscription", () => {
  test("a SUBSCRIBE that fails while the connection stays up is retried with backoff until it holds", async () => {
    const subscriber = flakySubscriber(2);
    const rings: string[] = [];
    const stop = await subscriber.doorbell.listen("api-one", (sessionId) => {
      rings.push(sessionId);
    });
    expect(await subscriber.attempts.next()).toEqual({ outcome: "refused" });
    const firstRetry = await subscriber.retries.next();
    firstRetry.run();
    expect(await subscriber.attempts.next()).toEqual({ outcome: "refused" });
    const secondRetry = await subscriber.retries.next();
    expect([firstRetry.ms, secondRetry.ms]).toEqual([1000, 2000]);
    secondRetry.run();
    expect(await subscriber.attempts.next()).toEqual({
      outcome: "subscribed",
    });
    subscriber.listeners.get("desktop-runner:api-one")?.("session-1");
    expect(rings).toEqual(["session-1"]);
    // A genuine reconnect renews the one subscription it replaces.
    subscriber.reconnect();
    expect(await subscriber.attempts.next()).toEqual({
      outcome: "subscribed",
    });
    expect(subscriber.calls).toEqual({ subscribe: 4, unsubscribe: 3 });
    expect(subscriber.listeners.size).toBe(1);
    await stop();
  });

  test("stopping during the retry wait cancels the retry", async () => {
    const subscriber = flakySubscriber(Number.POSITIVE_INFINITY);
    const stop = await subscriber.doorbell.listen("api-two", () => undefined);
    expect(await subscriber.attempts.next()).toEqual({ outcome: "refused" });
    const retry = await subscriber.retries.next();
    expect(retry.cancelled()).toBe(false);
    await stop();
    expect(retry.cancelled()).toBe(true);
  });
});

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

describe("redis doorbell publisher", () => {
  let analytics: RecordingAnalytics;
  let logs: RecordingLogger;
  let logInbox: ReturnType<typeof inbox<RecordingLogger["records"][number]>>;

  beforeEach(() => {
    analytics = installRecordingAnalytics();
    logInbox = inbox();
    logs = installRecordingLogger((record) => {
      logInbox.push(record);
    });
  });

  afterEach(() => {
    analytics.restore();
    logs.restore();
  });

  test("concurrent cold rings share one connect() and publish only after readiness", async () => {
    const constructed: unknown[] = [];
    const connected = deferred();
    const connectStarted = deferred();
    const published = inbox<readonly [string, string]>();
    let connects = 0;
    let ready = false;

    const doorbell = createRedisDoorbell({
      createClient: (options) => {
        constructed.push(options);
        return asTestRaw<DoorbellClient>({
          connect: async () => {
            connects += 1;
            connectStarted.resolve();
            await connected.promise;
            ready = true;
          },
          onClose: () => () => undefined,
          close: () => undefined,
          publish: async (channel: string, message: string) => {
            expect(ready).toBe(true);
            published.push([channel, message]);
            return await Promise.resolve(1);
          },
          subscribe: async () => await Promise.resolve(1),
          unsubscribe: async () => await Promise.resolve(),
          onReconnect: () => () => undefined,
        });
      },
    });

    doorbell.ring({ instanceId: "api-a", sessionId: "s-1" });
    doorbell.ring({ instanceId: "api-b", sessionId: "s-2" });
    await connectStarted.promise;
    await flushMicrotasks();
    expect(connects).toBe(1);
    expect(constructed).toEqual([
      {
        storeClass: "cache",
        overrides: { connectionTimeout: 2000, enableOfflineQueue: false },
      },
    ]);

    connected.resolve();
    const first = await published.next();
    const second = await published.next();
    expect([first, second]).toEqual([
      ["desktop-runner:api-a", "s-1"],
      ["desktop-runner:api-b", "s-2"],
    ]);
    expect(connects).toBe(1);
  });

  test("recovers on the next ring after a failed connect() and after a terminal onClose", async () => {
    const published = inbox<string>();
    const closeHandlers: (() => void)[] = [];
    let attempt = 0;

    const doorbell = createRedisDoorbell({
      createClient: () => {
        attempt += 1;
        const current = attempt;
        return asTestRaw<DoorbellClient>({
          connect: async () => {
            if (current === 1) {
              throw new TimeoutError({
                label: REDIS_CLIENT_CONNECT_TIMEOUT_LABEL,
                message: "Redis command timed out",
                timeoutMs: 2000, // timeout under test
              });
            }
            await Promise.resolve();
          },
          onClose: (handler: () => void) => {
            closeHandlers.push(handler);
            return () => undefined;
          },
          close: () => undefined,
          publish: async (_channel: string, message: string) => {
            published.push(`${current}:${message}`);
            return await Promise.resolve(1);
          },
          subscribe: async () => await Promise.resolve(1),
          unsubscribe: async () => await Promise.resolve(),
          onReconnect: () => () => undefined,
        });
      },
    });

    // First ring fails connect(); error is logged as transient WARN.
    doorbell.ring({ instanceId: "api-remote", sessionId: "s-1" });
    const connectFailure = await logInbox.next();
    expect(connectFailure.severityText).toBe("WARN");
    expect(analytics.exceptions()).toHaveLength(0);

    // Second ring recovers with a fresh client.
    doorbell.ring({ instanceId: "api-remote", sessionId: "s-2" });
    expect(await published.next()).toBe("2:s-2");

    // Terminal close discards the second client; third ring builds a fresh one.
    closeHandlers.at(-1)?.();
    doorbell.ring({ instanceId: "api-remote", sessionId: "s-3" });
    expect(await published.next()).toBe("3:s-3");
    expect(attempt).toBe(3);
  });

  test("stopping during an in-flight connect() never publishes through the abandoned client", async () => {
    const connectStarted = deferred();
    const connectFinish = deferred();
    let publishes = 0;
    let publisherClosed = 0;
    let clientCount = 0;

    const doorbell = createRedisDoorbell({
      createClient: () => {
        clientCount += 1;
        const isSubscriber = clientCount === 1;
        return asTestRaw<DoorbellClient>({
          connect: async () => {
            connectStarted.resolve();
            await connectFinish.promise;
          },
          onClose: () => () => undefined,
          close: () => {
            if (!isSubscriber) {
              publisherClosed += 1;
            }
          },
          publish: async () => {
            publishes += 1;
            return await Promise.resolve(1);
          },
          subscribe: async () => await Promise.resolve(1),
          unsubscribe: async () => await Promise.resolve(),
          onReconnect: () => () => undefined,
        });
      },
    });

    const stop = await doorbell.listen("api-local", () => undefined);
    doorbell.ring({ instanceId: "api-remote", sessionId: "s-1" });
    await connectStarted.promise;

    await stop();
    connectFinish.resolve();
    const record = await logInbox.next();
    await flushMicrotasks();

    expect(publisherClosed).toBe(1);
    expect(publishes).toBe(0);
    expect(record.severityText).toBe("WARN");
    expect(record.attributes).toMatchObject({
      "failure.grade": "transient",
      "failure.reason": "redis_connection",
    });
    expect(analytics.exceptions()).toHaveLength(0);
  });

  test("classifies owned TimeoutError and RedisClientClosedError as WARN with zero captures while NOPERM stays ERROR with capture", async () => {
    const errors = [
      new TimeoutError({
        label: "desktop runner doorbell publish",
        message: "Redis command timed out",
        timeoutMs: 2000, // timeout under test
      }),
      new RedisClientClosedError({
        message: "Redis client closed while connecting",
      }),
      Object.assign(
        new Error(
          "NOPERM this user has no permissions to run the 'publish' command",
        ),
        { code: "ERR_REDIS_SERVER_ERROR" },
      ),
    ];
    let index = 0;

    const doorbell = createRedisDoorbell({
      createClient: () =>
        asTestRaw<DoorbellClient>({
          connect: async () => await Promise.resolve(),
          onClose: () => () => undefined,
          close: () => undefined,
          publish: async () => {
            const error =
              errors[index] ?? panic("unexpected publish call in test");
            index += 1;
            return await Promise.reject(error);
          },
          subscribe: async () => await Promise.resolve(1),
          unsubscribe: async () => await Promise.resolve(),
          onReconnect: () => () => undefined,
        }),
    });

    doorbell.ring({ instanceId: "api-remote", sessionId: "s-1" });
    const timeoutRecord = await logInbox.next();
    expect(timeoutRecord.severityText).toBe("WARN");
    expect(timeoutRecord.attributes).toMatchObject({
      "failure.grade": "transient",
      "failure.reason": "redis_connection",
    });
    expect(analytics.exceptions()).toHaveLength(0);

    doorbell.ring({ instanceId: "api-remote", sessionId: "s-2" });
    const closedRecord = await logInbox.next();
    expect(closedRecord.severityText).toBe("WARN");
    expect(closedRecord.attributes).toMatchObject({
      "failure.grade": "transient",
      "failure.reason": "redis_connection",
    });
    expect(analytics.exceptions()).toHaveLength(0);

    doorbell.ring({ instanceId: "api-remote", sessionId: "s-3" });
    const nopermRecord = await logInbox.next();
    expect(nopermRecord.severityText).toBe("ERROR");
    expect(nopermRecord.attributes).toMatchObject({
      "failure.grade": "defect",
      "failure.reason": "redis_access_denied",
    });
    expect(analytics.exceptions()).toHaveLength(1);
  });

  test("run bell shares one lazy connect() across concurrent rings and classifies publish timeout as WARN", async () => {
    const connected = deferred();
    const connectStarted = deferred();
    const published = inbox<string>();
    let connects = 0;
    let ready = false;
    let shouldTimeout = false;

    const bell = createRedisRunBell({
      createClient: () =>
        asTestRaw<DoorbellClient>({
          connect: async () => {
            connects += 1;
            connectStarted.resolve();
            await connected.promise;
            ready = true;
          },
          onClose: () => () => undefined,
          close: () => undefined,
          publish: async (_channel: string, runId: string) => {
            expect(ready).toBe(true);
            if (shouldTimeout) {
              throw new TimeoutError({
                label: "desktop runner run bell publish",
                message: "Redis command timed out",
                timeoutMs: 2000, // timeout under test
              });
            }
            published.push(runId);
            return await Promise.resolve(1);
          },
          subscribe: async () => await Promise.resolve(1),
          unsubscribe: async () => await Promise.resolve(),
          onReconnect: () => () => undefined,
        }),
    });

    bell.ring("run-1");
    bell.ring("run-2");
    await connectStarted.promise;
    await flushMicrotasks();
    expect(connects).toBe(1);

    connected.resolve();
    expect([await published.next(), await published.next()]).toEqual([
      "run-1",
      "run-2",
    ]);

    shouldTimeout = true;
    bell.ring("run-3");
    const record = await logInbox.next();
    expect(record.severityText).toBe("WARN");
    expect(record.attributes).toMatchObject({
      "failure.grade": "transient",
      "failure.reason": "redis_connection",
    });
    expect(analytics.exceptions()).toHaveLength(0);
  });
});
