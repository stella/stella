import { panic } from "better-result";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { valkeyChannel } from "@stll/redis-config/channels";
import { deferred } from "@stll/test-kit";

import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import {
  createLocalKeyedBell,
  createRedisKeyedBell,
} from "@/api/lib/queue/keyed-bell";
import { REDIS_CLIENT_CONNECT_TIMEOUT_LABEL } from "@/api/lib/redis-client";
import {
  installRecordingAnalytics,
  installRecordingLogger,
  type RecordingAnalytics,
  type RecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type KeyedBellClient = ReturnType<
  Parameters<typeof createRedisKeyedBell>[0]["createClient"]
>;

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

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
};

const LONG_MS = 60_000;

describe("a keyed bell", () => {
  test("wakes a reader of any of its keys", async () => {
    const bell = createLocalKeyedBell();
    const listener = bell.listen(["run-1", "run-2"]);
    const woken = listener.wait({
      timeoutMs: LONG_MS,
      signal: new AbortController().signal,
    });
    bell.ring("run-2");
    await woken;
    listener.close();
  });

  test("keeps a ring that lands between two waits", async () => {
    const bell = createLocalKeyedBell();
    const listener = bell.listen(["run-1"]);
    bell.ring("run-1");
    // The ring is delivered on the next microtask; the wait then sees it.
    await Promise.resolve();
    await listener.wait({
      timeoutMs: LONG_MS,
      signal: new AbortController().signal,
    });
    listener.close();
  });

  test("ignores rings of other keys until its bound", async () => {
    const bell = createLocalKeyedBell();
    const listener = bell.listen(["run-1"]);
    let woken = false;
    const waiting = (async () => {
      await listener.wait({
        timeoutMs: 20, // timeout under test
        signal: new AbortController().signal,
      });
      woken = true;
    })();
    bell.ring("run-9");
    await Promise.resolve();
    await Promise.resolve();
    expect(woken).toBe(false);
    await waiting;
    expect(woken).toBe(true);
    listener.close();
  });

  test("stops waiting when its signal aborts", async () => {
    const bell = createLocalKeyedBell();
    const listener = bell.listen(["run-1"]);
    const controller = new AbortController();
    const waiting = listener.wait({
      timeoutMs: LONG_MS,
      signal: controller.signal,
    });
    controller.abort();
    await waiting;
    listener.close();
  });
});

const TEST_CHANNEL = valkeyChannel("desktop-runner-run-events");

describe("a Redis keyed bell publisher", () => {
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

    const bell = createRedisKeyedBell({
      channel: TEST_CHANNEL,
      createClient: (options) => {
        constructed.push(options);
        return asTestRaw<KeyedBellClient>({
          connect: async () => {
            connects += 1;
            connectStarted.resolve();
            await connected.promise;
            ready = true;
          },
          onClose: () => () => undefined,
          close: () => undefined,
          publish: async (channel: string, key: string) => {
            expect(ready).toBe(true);
            published.push([channel, key]);
            return await Promise.resolve(1);
          },
          subscribe: async () => await Promise.resolve(1),
          onReconnect: () => () => undefined,
        });
      },
    });

    bell.ring("k-1");
    bell.ring("k-2");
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
    expect([await published.next(), await published.next()]).toEqual([
      [TEST_CHANNEL, "k-1"],
      [TEST_CHANNEL, "k-2"],
    ]);
    expect(connects).toBe(1);
  });

  test("recovers on the next ring after a failed connect() and after a terminal onClose", async () => {
    const published = inbox<string>();
    const closeHandlers: (() => void)[] = [];
    let attempt = 0;

    const bell = createRedisKeyedBell({
      channel: TEST_CHANNEL,
      createClient: () => {
        attempt += 1;
        const current = attempt;
        return asTestRaw<KeyedBellClient>({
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
          publish: async (_channel: string, key: string) => {
            published.push(`${current}:${key}`);
            return await Promise.resolve(1);
          },
          subscribe: async () => await Promise.resolve(1),
          onReconnect: () => () => undefined,
        });
      },
    });

    bell.ring("k-1");
    const connectFailure = await logInbox.next();
    expect(connectFailure.severityText).toBe("WARN");
    expect(analytics.exceptions()).toHaveLength(0);

    bell.ring("k-2");
    expect(await published.next()).toBe("2:k-2");

    closeHandlers.at(-1)?.();
    bell.ring("k-3");
    expect(await published.next()).toBe("3:k-3");
    expect(attempt).toBe(3);
  });

  test("classifies owned TimeoutError and RedisClientClosedError as WARN with zero captures while NOPERM stays ERROR with capture", async () => {
    const connectStarted = deferred();
    const connectFinish = deferred();
    const closeHandlers: (() => void)[] = [];
    let attempt = 0;
    let publishCall = 0;

    const bell = createRedisKeyedBell({
      channel: TEST_CHANNEL,
      createClient: () => {
        attempt += 1;
        const current = attempt;
        return asTestRaw<KeyedBellClient>({
          connect: async () => {
            if (current === 1) {
              connectStarted.resolve();
              await connectFinish.promise;
              return;
            }
            await Promise.resolve();
          },
          onClose: (handler: () => void) => {
            closeHandlers.push(handler);
            return () => undefined;
          },
          close: () => undefined,
          publish: async () => {
            publishCall += 1;
            if (publishCall === 1) {
              throw new TimeoutError({
                label: "keyed bell publish",
                message: "Redis command timed out",
                timeoutMs: 2000, // timeout under test
              });
            }
            throw Object.assign(
              new Error(
                "NOPERM this user has no permissions to run the 'publish' command",
              ),
              { code: "ERR_REDIS_SERVER_ERROR" },
            );
          },
          subscribe: async () => await Promise.resolve(1),
          onReconnect: () => () => undefined,
        });
      },
    });

    // Closing the socket during an in-flight connect() surfaces RedisClientClosedError.
    bell.ring("k-closed");
    await connectStarted.promise;
    closeHandlers[0]?.();
    connectFinish.resolve();
    const closedRecord = await logInbox.next();
    expect(closedRecord.severityText).toBe("WARN");
    expect(closedRecord.attributes).toMatchObject({
      "failure.grade": "transient",
      "failure.reason": "redis_connection",
    });
    expect(analytics.exceptions()).toHaveLength(0);

    // Owned publish TimeoutError -> WARN with zero captures.
    bell.ring("k-timeout");
    const timeoutRecord = await logInbox.next();
    expect(timeoutRecord.severityText).toBe("WARN");
    expect(timeoutRecord.attributes).toMatchObject({
      "failure.grade": "transient",
      "failure.reason": "redis_connection",
    });
    expect(analytics.exceptions()).toHaveLength(0);

    // NOPERM ACL error -> ERROR with capture.
    bell.ring("k-noperm");
    const nopermRecord = await logInbox.next();
    expect(nopermRecord.severityText).toBe("ERROR");
    expect(nopermRecord.attributes).toMatchObject({
      "failure.grade": "defect",
      "failure.reason": "redis_access_denied",
    });
    expect(analytics.exceptions()).toHaveLength(1);
  });
});
