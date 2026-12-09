import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import { InMemoryRateLimitContext } from "@/api/lib/rate-limit/rate-limit";
import {
  createRedisRateLimitRequestKey,
  RedisRateLimitContext,
} from "@/api/lib/rate-limit/redis-context";
import { LimiterStoreUnavailableError } from "@/api/lib/rate-limit/store-unavailable";

test("counter reads preserve quota and ignore expired local windows", () => {
  const context = new InMemoryRateLimitContext();
  context.init({ duration: 60_000 });
  try {
    expect(context.read("unused")).toBeNull();
    const original = context.increment("active");
    expect(context.read("active")).toEqual(original);
    expect(context.read("active")).toEqual(original);
    expect(context.increment("active").count).toBe(2);
    context.increment(
      "expired",
      1,
      Temporal.Now.instant().epochMilliseconds - 100,
    );
    expect(context.read("expired")).toBeNull();
  } finally {
    context.kill();
  }
});

test("a late local refund cannot decrement a successor window", () => {
  const context = new InMemoryRateLimitContext();
  context.init({ duration: 60_000 });
  try {
    const now = Temporal.Now.instant().epochMilliseconds;
    const oldReservation = context.increment("address", 1, now - 100);
    const successor = context.increment("address", 60_000, now);
    context.decrement("address", oldReservation.start);
    expect(context.read("address")?.count).toBe(1);
    context.decrement("address", successor.start);
    expect(context.read("address")?.count).toBe(0);
  } finally {
    context.kill();
  }
});

test.each(["local", "redis"] as const)(
  "a late %s reservation refund preserves the successor fallback window",
  async (initialStore) => {
    let commands = 0;
    const context = new RedisRateLimitContext({
      failurePolicy: "fail_open_local",
      createRedis: () => ({
        send: async () => {
          commands += 1;
          if (initialStore === "redis" && commands === 1) {
            return [1, 1];
          }
          throw new TypeError("unavailable");
        },
      }),
      onRedisError: () => undefined,
    });
    context.init({ duration: 60_000 });
    const oldKey = createRedisRateLimitRequestKey({
      counterKey: "address",
      requestId: "old",
    });
    const successorKey = createRedisRateLimitRequestKey({
      counterKey: "address",
      requestId: "successor",
    });
    try {
      const now = Temporal.Now.instant().epochMilliseconds;
      await context.increment(oldKey, 1, now - 100);
      await context.increment(successorKey, 60_000, now);
      await context.decrement(oldKey);
      expect((await context.read(successorKey))?.count).toBe(1);
      await context.decrement(oldKey);
      expect((await context.read(successorKey))?.count).toBe(1);
      await context.decrement(successorKey);
      expect((await context.read(successorKey))?.count).toBe(0);
    } finally {
      context.kill();
    }
  },
);

test.each([
  [0, -1],
  [0, 30_000],
  [3, 30_000],
])(
  "Redis counter read accepts count %s and TTL %s without writes",
  async (count, ttl) => {
    const commands: { command: string; args: string[] }[] = [];
    const context = new RedisRateLimitContext({
      failurePolicy: "fail_open_local",
      createRedis: () => ({
        send: async (command, args) => {
          commands.push({ command, args });
          return [count, ttl];
        },
      }),
    });
    context.init({ duration: 60_000 });
    try {
      const key = createRedisRateLimitRequestKey({
        counterKey: "address",
        requestId: "request",
      });
      const readAfter = Temporal.Now.instant().epochMilliseconds;
      const observed = await context.read(key);
      if (ttl === -1) {
        expect(observed).toBeNull();
      } else {
        expect(observed?.count).toBe(count);
        expect(observed?.nextReset.getTime()).toBeGreaterThan(readAfter);
      }
      await context.complete(key);
      expect(commands).toHaveLength(1);
      const read = commands.at(0);
      expect(read?.command).toBe("EVAL");
      expect(read?.args.at(0)).toContain("PTTL");
      expect(read?.args.at(0)).toContain("HGET");
      expect(read?.args.at(0)).not.toMatch(/HINCRBY|HSET|PEXPIRE|HDEL/u);
      expect(read?.args.at(2)).not.toContain("request");
    } finally {
      context.kill();
    }
  },
);

test.each(["fail_open_local", "fail_closed"] as const)(
  "failed counter reads preserve the %s outage policy",
  async (failurePolicy) => {
    const operations: string[] = [];
    const context = new RedisRateLimitContext({
      failurePolicy,
      createRedis: () => ({
        send: async () => {
          throw new TypeError("unavailable");
        },
      }),
      onRedisError: (_error, operation) => {
        operations.push(operation);
      },
    });
    context.init({ duration: 60_000 });
    try {
      const empty = context.read("address");
      if (failurePolicy === "fail_open_local") {
        expect(await empty).toBeNull();
        await context.increment("address");
        expect((await context.read("address"))?.count).toBe(1);
        expect((await context.read("address"))?.count).toBe(1);
      } else {
        expect(await rejectionOf(empty)).toBeInstanceOf(
          LimiterStoreUnavailableError,
        );
        expect(operations).toEqual([]);
      }
    } finally {
      context.kill();
    }
  },
);
