/**
 * Rate limiter cold start against a reachable Valkey.
 *
 * The limiter's client runs with the offline queue disabled, so a command
 * issued before the socket is up rejects at once. The process connects at
 * startup and no request waits for it: this suite pins that a command after
 * the startup connect is answered by the peer rather than the fallback, that
 * one during it falls back at once, and that a peer whose handshake stalled
 * is used again once it answers. `redis-outage.test.ts` covers the
 * unreachable side.
 */

import { RedisClient } from "bun";
import { afterAll, describe, expect, test } from "bun:test";

import { waitFor } from "@stll/test-kit";

import type { RateLimitOptions } from "@/api/lib/rate-limit/contracts";

// Any count the per-process fallback cannot produce on a first increment, so
// the assertion below can only pass when the reply came from the peer.
const PEER_COUNT = 7;
const PEER_TTL_MS = 60_000;

// Speaks just enough RESP to complete a handshake and answer the increment
// script with a fixed counter reply, so the client reaches a genuinely
// connected state and the limiter parses a real EVAL result.
let peerState: "answering" | "stalled" = "answering";
const peer = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data(socket, data) {
      if (peerState === "stalled") {
        return;
      }
      const isEval = data.toString().includes("EVAL");
      socket.write(
        isEval ? `*2\r\n:${PEER_COUNT}\r\n:${PEER_TTL_MS}\r\n` : "+OK\r\n",
      );
    },
  },
});

const { RedisRateLimitContext } =
  await import("@/api/lib/rate-limit/redis-context");

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_OPTIONS = {
  duration: RATE_LIMIT_WINDOW_MS,
  generator: () => "cold-start-client",
  max: 10,
  skip: () => false,
} as const satisfies Omit<RateLimitOptions, "context">;

afterAll(() => {
  peer.stop(true);
});

describe("rate limiter cold start against a reachable Valkey", () => {
  test("an increment after the startup connect is counted by the peer", async () => {
    const redisErrors: string[] = [];

    const context = new RedisRateLimitContext({
      createRedis: () => {
        // Inject the peer at the client boundary: shared-process test batches
        // may already have evaluated the validated env module for another
        // file, so mutating process.env here would depend on import order.
        const client = new RedisClient(`redis://127.0.0.1:${peer.port}`, {
          connectionTimeout: 500,
          enableOfflineQueue: false,
        });
        return {
          close: () => client.close(),
          connect: async () => await client.connect(),
          send: async (command, args): Promise<unknown> =>
            await client.send(command, args),
        };
      },
      failurePolicy: "fail_open_local",
      onRedisError: (_error, operation) => {
        redisErrors.push(operation);
      },
    });
    context.init(RATE_LIMIT_OPTIONS);
    context.connect();
    await waitFor(
      () => (context.storeStatus() === "ready" ? true : undefined),
      { description: "the startup connect completes" },
    );

    const first = await context.increment("cold-start", RATE_LIMIT_WINDOW_MS);

    expect(redisErrors).toEqual([]);
    expect(first.count).toBe(PEER_COUNT);
    context.kill();
  });

  test("a client that closed on a stalled handshake is replaced, and the peer counts again", async () => {
    peerState = "stalled";
    const closures: Promise<undefined>[] = [];
    const context = new RedisRateLimitContext({
      createRedis: () => {
        const client = new RedisClient(`redis://127.0.0.1:${peer.port}`, {
          connectionTimeout: 100,
          enableOfflineQueue: false,
        });
        const closed = Promise.withResolvers<undefined>();
        closures.push(closed.promise);
        Reflect.set(client, "onclose", () => closed.resolve(undefined));
        return {
          close: () => client.close(),
          connect: async () => await client.connect(),
          onClose: (handler) => {
            void closed.promise.then(handler);
          },
          send: async (command, args): Promise<unknown> =>
            await client.send(command, args),
        };
      },
      failurePolicy: "fail_open_local",
      onRedisError: () => undefined,
      replaceClosedAfterMs: 0,
    });
    context.init(RATE_LIMIT_OPTIONS);

    const stalled = await context.increment("stalled", RATE_LIMIT_WINDOW_MS);
    expect(stalled.count).toBe(1);

    await Promise.all(closures);
    peerState = "answering";
    // The process replaces the closed client; a request never waits for it.
    context.connect();
    expect(
      (await context.increment("stalled", RATE_LIMIT_WINDOW_MS)).count,
    ).toBe(2);
    await waitFor(
      () => (context.storeStatus() === "ready" ? true : undefined),
      { description: "the replacement client connects" },
    );
    const recovered = await context.increment("stalled", RATE_LIMIT_WINDOW_MS);
    expect(recovered.count).toBe(PEER_COUNT);
    expect(closures).toHaveLength(2);
    context.kill();
  });
});
