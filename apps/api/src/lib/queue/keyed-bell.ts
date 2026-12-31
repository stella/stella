/**
 * A keyed bell: wakes whoever waits on a key, on any API task, once someone
 * rings it. A ring carries only the key and the woken reader reads Postgres,
 * so a lost ring only delays a reader until its bounded wait times out.
 */

import { Result } from "better-result";

import { classifyFailure } from "@stll/errors";
import type { ValkeyChannel } from "@stll/redis-config/channels";

import { envBase } from "@/api/env-base";
import { detached } from "@/api/lib/analytics/capture";
import {
  RedisClientClosedError,
  TimeoutError,
} from "@/api/lib/errors/tagged-errors";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { withCommandTimeout } from "@/api/lib/rate-limit/redis-command-timeout";
import {
  createLazyRedisClient,
  createRedisClient,
  REDIS_CLIENT_CONNECT_TIMEOUT_LABEL,
} from "@/api/lib/redis-client";

type KeyedBellListener = {
  /**
   * Resolve once one of the keys rang since the previous wait, `timeoutMs`
   * passed or `signal` aborted, whichever comes first. A ring between two
   * waits is kept, so a reader that reads and then waits never misses one.
   */
  readonly wait: (options: {
    timeoutMs: number;
    signal: AbortSignal;
  }) => Promise<void>;
  readonly close: () => void;
};

export type KeyedBell = {
  readonly ring: (key: string) => void;
  /** Listen for a ring of any of `keys`. */
  readonly listen: (keys: readonly string[]) => KeyedBellListener;
};

type Waiter = { rang: boolean; wake: (() => void) | null };

/** The readers of this process, by key. */
const createWaiters = () => {
  const waiters = new Map<string, Set<Waiter>>();
  const deliver = (key: string) => {
    const forKey = waiters.get(key);
    if (forKey === undefined) {
      return;
    }
    for (const waiter of forKey) {
      waiter.rang = true;
      waiter.wake?.();
    }
  };
  const listen = (keys: readonly string[]): KeyedBellListener => {
    const waiter: Waiter = { rang: false, wake: null };
    for (const key of keys) {
      const forKey = waiters.get(key) ?? new Set<Waiter>();
      forKey.add(waiter);
      waiters.set(key, forKey);
    }
    return {
      wait: async ({ timeoutMs, signal }) => {
        if (waiter.rang || signal.aborted) {
          waiter.rang = false;
          return;
        }
        const woken = Promise.withResolvers<undefined>();
        const timer = setTimeout(() => woken.resolve(undefined), timeoutMs);
        const onAbort = () => woken.resolve(undefined);
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.wake = () => woken.resolve(undefined);
        await woken.promise;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        waiter.wake = null;
        waiter.rang = false;
      },
      close: () => {
        for (const key of keys) {
          const forKey = waiters.get(key);
          forKey?.delete(waiter);
          if (forKey?.size === 0) {
            waiters.delete(key);
          }
        }
      },
    };
  };
  return { deliver, listen };
};

/** Rings within one process: a single-task deployment's whole bell. */
export const createLocalKeyedBell = (): KeyedBell => {
  const waiters = createWaiters();
  return {
    ring: (key) => {
      queueMicrotask(() => waiters.deliver(key));
    },
    listen: waiters.listen,
  };
};

const PUBLISH_SINK = failureSink({
  event: "keyed_bell.publish_failed",
  expected: [],
});
const SUBSCRIBE_SINK = failureSink({
  event: "keyed_bell.subscribe_failed",
  expected: [],
});

const KEYED_BELL_PUBLISH_TIMEOUT_LABEL = "keyed bell publish";
const OWNED_PUBLISH_TIMEOUT_LABELS: ReadonlySet<string> = new Set([
  REDIS_CLIENT_CONNECT_TIMEOUT_LABEL,
  KEYED_BELL_PUBLISH_TIMEOUT_LABEL,
]);

const classifyPublishFailure = (error: unknown): unknown => {
  if (
    RedisClientClosedError.is(error) ||
    (TimeoutError.is(error) && OWNED_PUBLISH_TIMEOUT_LABELS.has(error.label))
  ) {
    return classifyFailure(error, "redis_connection");
  }
  return error;
};

const observePublishFailure = (error: unknown) => {
  observeFailure(classifyPublishFailure(error), { sink: PUBLISH_SINK });
};
const observeSubscribeFailure = (error: unknown) => {
  observeFailure(error, { sink: SUBSCRIBE_SINK });
};

/**
 * Run a bell operation without waiting for it. A failure is observed and
 * otherwise ignored: readers fall back to their bounded wait.
 */
const bestEffort = (
  operation: () => Promise<unknown>,
  onFailure: (error: unknown) => void,
) => {
  detached(async () => {
    const done = await Result.tryPromise({
      try: operation,
      catch: (error: unknown) => error,
    });
    if (done.isErr()) {
      onFailure(done.error);
    }
  }, "keyed-bell.operation");
};

const PUBLISH_TIMEOUT_MS = 2000;
const CONNECT_TIMEOUT_MS = 2000;

type RedisBellClient = Pick<
  ReturnType<typeof createRedisClient>,
  "publish" | "subscribe" | "onReconnect" | "connect" | "onClose" | "close"
>;

/**
 * Rings every task over one Redis channel; each task wakes its own readers of
 * the key. Readers on the ringing task wake at once without Redis. The
 * subscription opens with the first reader and stays for the process; while
 * it is down readers fall back to their bounded wait.
 */
export const createRedisKeyedBell = ({
  channel,
  createClient,
}: {
  channel: ValkeyChannel;
  createClient: (
    options: Parameters<typeof createRedisClient>[0],
  ) => RedisBellClient;
}): KeyedBell => {
  const waiters = createWaiters();
  const publisher = createLazyRedisClient(
    () =>
      createClient({
        storeClass: "cache",
        overrides: {
          connectionTimeout: CONNECT_TIMEOUT_MS,
          enableOfflineQueue: false,
        },
      }),
    {
      connectPolicy: "once",
      connectTimeout: { timeoutMs: CONNECT_TIMEOUT_MS },
    },
  );
  let subscribed: Promise<void> | null = null;
  const subscribe = () => {
    const attempt = (async () => {
      const subscriber = createClient({ storeClass: "cache" });
      const renew = async () => {
        await subscriber.subscribe(channel, (key) => {
          waiters.deliver(key);
        });
      };
      await renew();
      // Bun reconnects a subscriber without re-issuing SUBSCRIBE.
      subscriber.onReconnect(() => {
        bestEffort(renew, observeSubscribeFailure);
      });
    })();
    subscribed = attempt;
    bestEffort(
      async () => await attempt,
      (error) => {
        // A failed subscribe is retried by the next reader.
        subscribed = null;
        observeSubscribeFailure(error);
      },
    );
  };
  return {
    ring: (key) => {
      queueMicrotask(() => waiters.deliver(key));
      bestEffort(async () => {
        const client = await publisher.ready();
        await withCommandTimeout({
          command: client.publish(channel, key),
          commandTimeoutMs: PUBLISH_TIMEOUT_MS,
          label: KEYED_BELL_PUBLISH_TIMEOUT_LABEL,
        });
      }, observePublishFailure);
    },
    listen: (keys) => {
      if (subscribed === null) {
        subscribe();
      }
      return waiters.listen(keys);
    },
  };
};

const bells = new Map<ValkeyChannel, KeyedBell>();

/**
 * This process's bell on `channel`. Without Redis the API runs as one task,
 * so rings never leave the process.
 */
export const keyedBell = (channel: ValkeyChannel): KeyedBell => {
  const existing = bells.get(channel);
  if (existing !== undefined) {
    return existing;
  }
  const bell =
    envBase.REDIS_URL === undefined
      ? createLocalKeyedBell()
      : createRedisKeyedBell({ channel, createClient: createRedisClient });
  bells.set(channel, bell);
  return bell;
};
