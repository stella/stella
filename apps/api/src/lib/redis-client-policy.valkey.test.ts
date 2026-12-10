import { Result } from "better-result";
import { Queue } from "bullmq";
import { RedisClient } from "bun";
import { describe, expect, spyOn, test } from "bun:test";

import { valkeyChannel } from "@stll/redis-config/channels";
import { coordinationKey } from "@stll/redis-config/keys";
import { StoreUnavailableError } from "@stll/redis-config/store-policy";

import { BullMqWorker } from "@/api/lib/bullmq-queue";
import {
  createBullMqConnection,
  createRedisClient,
} from "@/api/lib/redis-client";

const expectStoreRefusal = async (command: Promise<unknown>) => {
  const result = await Result.tryPromise({
    try: async () => await command,
    catch: (error: unknown) => error,
  });
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error).toBeInstanceOf(StoreUnavailableError);
  }
};

const enabled = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";

describe.skipIf(!enabled)("classified clients over Valkey", () => {
  test("native commands, BullMQ producers and workers enforce the inspected policy", async () => {
    const key = coordinationKey({
      scope: "security-canary",
      slot: Bun.randomUUIDv7(),
      suffix: "store-policy-test:v1",
    });
    const cache = createRedisClient({ storeClass: "cache" });
    await cache.connect();
    expect(await cache.send("PING", [])).toBe("PONG");
    const originalSend = RedisClient.prototype.send;
    let reported = "noeviction";
    const inspect = spyOn(RedisClient.prototype, "send").mockImplementation(
      async function (this: RedisClient, command, args) {
        const reply: unknown = await originalSend.call(this, command, args);
        if (command === "INFO" && typeof reply === "string") {
          expect(reply).toContain("maxmemory_policy:");
          return reply.replace(
            /^maxmemory_policy:[^\r\n]+/mu,
            () => `maxmemory_policy:${reported}`,
          );
        }
        return reply;
      },
    );
    const allowed = createRedisClient({ storeClass: "durable-coordination" });
    const refused = createRedisClient({ storeClass: "durable-coordination" });
    const clone = await refused.duplicate();
    const queueConnection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const workerConnection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    const channel = valkeyChannel("sse-broadcast");
    await allowed.send("SET", [key, "allowed"]);
    expect(await allowed.send("GET", [key])).toBe("allowed");
    // Native pub/sub bypasses send internally; the factory must guard it too.
    // Another process on the same server may subscribe to the channel, so
    // the reply is any receiver count.
    const receivers = await allowed.publish(channel, "allowed");
    expect(Number.isInteger(receivers)).toBe(true);
    expect(receivers).toBeGreaterThanOrEqual(0);
    reported = "allkeys-lru";
    const queue = new Queue(`store-policy-${Bun.randomUUIDv7()}`, {
      connection: queueConnection,
    });
    let executed = 0;
    const worker = new BullMqWorker(
      queue.name,
      async () => {
        executed += 1;
      },
      {
        errorLog: { event: "test.worker_error" },
        connection: workerConnection,
        autorun: false,
      },
    );
    const errors: unknown[] = [];
    queue.on("error", (error) => {
      errors.push(error);
    });
    worker.on("error", (error) => {
      errors.push(error);
    });
    try {
      await cache.send("SET", [key, "cache"]);
      await expectStoreRefusal(refused.send("SET", [key, "refused"]));
      await expectStoreRefusal(refused.publish(channel, "refused"));
      await expectStoreRefusal(clone.send("GET", [key]));
      expect(await cache.send("GET", [key])).toBe("cache");
      await expectStoreRefusal(queue.add("policy", {}));
      await expectStoreRefusal(worker.waitUntilReady());
      expect(executed).toBe(0);
    } finally {
      // A refused readiness promise is also returned by BullMQ close.
      const closures = await Promise.all([
        Result.tryPromise({
          try: async () => await queue.close(),
          catch: (error: unknown) => error,
        }),
        Result.tryPromise({
          try: async () => await worker.close(true),
          catch: (error: unknown) => error,
        }),
      ]);
      for (const closure of closures) {
        if (Result.isError(closure)) {
          expect(closure.error).toBeInstanceOf(StoreUnavailableError);
        }
      }
      queueConnection.disconnect();
      workerConnection.disconnect();
      allowed.close();
      refused.close();
      clone.close();
      inspect.mockRestore();
      await cache.send("DEL", [key]);
      cache.close();
    }
  });
});
