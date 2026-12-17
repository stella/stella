import { Result } from "better-result";
import { RedisClient } from "bun";
import { expect, jest, spyOn, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";
import { valkeyChannel } from "@stll/redis-config/channels";
import { valkeyInfoMemoryReplyWithPolicy } from "@stll/redis-config/info-memory.test-support";
import { coordinationKey } from "@stll/redis-config/keys";
import { StoreUnavailableError } from "@stll/redis-config/store-policy";
import { waitFor } from "@stll/test-kit";

import { createFeedbackIntakeGuards } from "@/api/handlers/feedback/intake-guards";
import { createAuthRateLimitStorage } from "@/api/lib/rate-limit/auth-storage";
import {
  closeRateLimitStore,
  connectRateLimitStore,
  RedisRateLimitContext,
} from "@/api/lib/rate-limit/redis-context";
import { LimiterStoreUnavailableError } from "@/api/lib/rate-limit/store-unavailable";
import {
  createBullMqConnection,
  createRedisClient,
} from "@/api/lib/redis-client";
import { createMcpGatewayRateLimiter } from "@/api/mcp/gateway/rate-limit";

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

const key = coordinationKey({
  scope: "security-canary",
  slot: "test",
  suffix: "store-policy-test:v1",
});

const withReportedPolicy = async (run: (sent: string[]) => Promise<void>) => {
  const sent: string[] = [];
  // A connect that opens the socket, as the policy reads it.
  const connect = spyOn(RedisClient.prototype, "connect").mockImplementation(
    async function (this: RedisClient) {
      Object.defineProperty(this, "connected", {
        configurable: true,
        value: true,
      });
      await Promise.resolve();
    },
  );
  const send = spyOn(RedisClient.prototype, "send").mockImplementation(
    async (command) => {
      sent.push(command);
      return command === "INFO" ? "maxmemory_policy:allkeys-lru\r\n" : "OK";
    },
  );
  // Bun's native pub/sub methods send without going through `send`.
  const publish = spyOn(RedisClient.prototype, "publish").mockResolvedValue(1);
  try {
    await run(sent);
  } finally {
    connect.mockRestore();
    send.mockRestore();
    publish.mockRestore();
  }
};

const channel = valkeyChannel("sse-broadcast");

test("durable native methods, connection startup and duplicate clients require the policy", async () => {
  await withReportedPolicy(async (sent) => {
    const client = createRedisClient({ storeClass: "durable-coordination" });
    const clone = await client.duplicate();
    try {
      await expectStoreRefusal(client.connect());
      await expectStoreRefusal(client.send("EVAL", ["return 1", "1", key]));
      await expectStoreRefusal(client.publish(channel, "message"));
      await expectStoreRefusal(clone.send("PING", []));
      expect(sent).toEqual(["INFO", "INFO"]);
    } finally {
      client.close();
      clone.close();
    }
  });
});

test.each(["allkeys-lru", "volatile-ttl"])(
  "a connection that takes longer to open than the inspection's budget still refuses %s",
  async (reported) => {
    // A TLS connection at boot can take longer than the inspection budget;
    // the policy is still read once it is open, not reported as unknown.
    jest.useFakeTimers();
    const opening = Promise.withResolvers<undefined>();
    const connectStarted = Promise.withResolvers<undefined>();
    const connect = spyOn(RedisClient.prototype, "connect").mockImplementation(
      async () => {
        connectStarted.resolve(undefined);
        await opening.promise;
      },
    );
    const send = spyOn(RedisClient.prototype, "send").mockImplementation(
      async (command) =>
        command === "INFO" ? valkeyInfoMemoryReplyWithPolicy(reported) : "OK",
    );
    const client = createRedisClient({ storeClass: "durable-coordination" });
    try {
      const command = client.send("EVAL", ["return 1", "1", key]);
      await connectStarted.promise;
      // Past the 250 ms INFO budget, inside the connection's own budget.
      jest.advanceTimersByTime(600);
      opening.resolve(undefined);
      await expectStoreRefusal(command);
    } finally {
      jest.useRealTimers();
      client.close();
      connect.mockRestore();
      send.mockRestore();
    }
  },
);

test("cache native commands and duplicates remain available", async () => {
  await withReportedPolicy(async (sent) => {
    const client = createRedisClient({ storeClass: "cache" });
    const clone = await client.duplicate();
    try {
      expect(await client.publish(channel, "message")).toBe(1);
      expect(await clone.send("PING", [])).toBe("OK");
      expect(sent).toEqual(["PING"]);
    } finally {
      client.close();
      clone.close();
    }
  });
});

test("BullMQ refuses startup and enqueue commands through its classified raw client", async () => {
  await withReportedPolicy(async (sent) => {
    const connection = createBullMqConnection({
      storeClass: "durable-coordination",
    });
    try {
      await expectStoreRefusal(connection.connect());
      connection.defineCommand("policyTest", {
        numberOfKeys: 1,
        lua: "return 1",
      });
      await expectStoreRefusal(connection.runCommand("policyTest", [key]));
      expect(sent.every((command) => command === "INFO")).toBe(true);
      expect(sent.length).toBeGreaterThan(0);
    } finally {
      connection.disconnect();
    }
  });
});

for (const failurePolicy of ["fail_open_local", "fail_closed"] as const) {
  test(`a refused store retains the rate limiter's ${failurePolicy} policy`, async () => {
    await withReportedPolicy(async (sent) => {
      const errors: unknown[] = [];
      closeRateLimitStore();
      const context = new RedisRateLimitContext({
        failurePolicy,
        onRedisError: (error) => {
          errors.push(error);
        },
      });
      try {
        // The process connects at startup; the refused store fails it.
        connectRateLimitStore();
        await waitFor(
          () => (context.storeStatus() === "failed" ? true : undefined),
          { description: "the startup connect is refused" },
        );
        const increment = context.increment("store-policy-test");
        if (failurePolicy === "fail_open_local") {
          expect((await increment).count).toBe(1);
        } else {
          expect(await rejectionOf(increment)).toBeInstanceOf(
            LimiterStoreUnavailableError,
          );
        }
        expect(
          errors.some((error) => error instanceof StoreUnavailableError),
        ).toBe(failurePolicy === "fail_open_local");
        expect(sent).toEqual(["INFO"]);
      } finally {
        context.kill();
        closeRateLimitStore();
      }
    });
  });
}

test("auth, gateway and feedback rate limiters keep local fallback on a refused policy", async () => {
  await withReportedPolicy(async (sent) => {
    const auth = createAuthRateLimitStorage();
    expect(
      await auth.consume("policy-test", { max: 1, window: 60 }),
    ).toMatchObject({
      allowed: true,
    });
    expect(
      await auth.consume("policy-test", { max: 1, window: 60 }),
    ).toMatchObject({
      allowed: false,
    });
    const gateway = createMcpGatewayRateLimiter();
    expect(
      await gateway.consume({
        connectorSlug: "policy-test",
        userId: "user-test",
      }),
    ).toBe(true);
    const feedback = createFeedbackIntakeGuards();
    expect(
      await feedback.consumeCounter({
        bucket: "policy-test",
        key: "user-test",
        max: 1,
        windowMs: 60_000,
      }),
    ).toBe(true);
    expect(
      await feedback.consumeCounter({
        bucket: "policy-test",
        key: "user-test",
        max: 1,
        windowMs: 60_000,
      }),
    ).toBe(false);
    expect(sent).toEqual(["INFO", "INFO", "INFO"]);
  });
});
