import { expect } from "bun:test";

import { STELLA_API_VERSION_PREFIX } from "@stll/api-contract";

import { createHttpApp } from "@/api/http/app";
import { PRIVATE_CACHE_CONTROL, responseCachePolicy } from "@/api/http/cache";
import { mount } from "@/api/http/route";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { createPublicCorpusRateLimitComposition } from "@/api/lib/rate-limit/public-corpus-rate-limit-composition";
import {
  InMemoryRateLimitContext,
  scopedGenerator,
} from "@/api/lib/rate-limit/rate-limit";
import type { createRedisRateLimit } from "@/api/lib/rate-limit/redis-context";
import { serveForTest } from "@/api/tests/helpers/test-server";

/** The address a test request stands for; all arrive from one local socket. */
const TEST_ADDRESS_HEADER = "x-test-address";

export type PublicCorpusReadOptions = { address?: string; userAgent?: string };

/**
 * Public corpus routes under the served rate limit composition, with counters
 * in memory. `charges` counts what each budget was charged, by its scope.
 */
export const servePublicCorpusRoutes = (
  collections: Parameters<typeof mount>[0],
) => {
  const charges = new Map<string, number>();
  const contexts: InMemoryRateLimitContext[] = [];
  const createRedisBinding: typeof createRedisRateLimit = (options) => {
    const context = new InMemoryRateLimitContext();
    contexts.push(context);
    return {
      context: {
        init: (configuration) => context.init(configuration),
        increment: (key, duration, requestTime) => {
          charges.set(options.scope, (charges.get(options.scope) ?? 0) + 1);
          return context.increment(key, duration, requestTime);
        },
        complete: (key) => context.complete(key),
        decrement: (key, windowStart) => context.decrement(key, windowStart),
        kill: () => context.kill(),
      },
      generator: async (incoming, server) => {
        const address = incoming.headers.get(TEST_ADDRESS_HEADER);
        const generate =
          options.counterKeyGenerator ?? scopedGenerator(options.scope);
        return await generate(
          incoming,
          address === null ? server : { requestIP: () => ({ address }) },
        );
      },
    };
  };
  const server = serveForTest(
    createHttpApp({
      middleware: [responseCachePolicy, errorBoundary],
      routes: mount(collections, {
        prefix: STELLA_API_VERSION_PREFIX,
        middleware: createPublicCorpusRateLimitComposition({
          createRedisBinding,
          // Refuse rather than wait, so no case depends on the clock.
          concurrency: { waitMsOf: () => 0 },
          verifyCrawlerAddress: async () => true,
        }),
      }),
    }),
  );
  return {
    charges,
    get: async (
      path: string,
      {
        address = "192.0.2.1",
        userAgent = "web-server",
      }: PublicCorpusReadOptions = {},
    ) =>
      await server.fetch(
        new Request(`http://localhost${STELLA_API_VERSION_PREFIX}${path}`, {
          headers: { [TEST_ADDRESS_HEADER]: address, "user-agent": userAgent },
        }),
      ),
    [Symbol.asyncDispose]: async () => {
      await server.stop();
      for (const context of contexts) {
        context.kill();
      }
    },
  };
};

/** A refusal a client may retry and no cache may keep. */
export const expectPublicCorpusRefusal = (
  response: Response,
  status: 429 | 503,
) => {
  expect(response.status).toBe(status);
  expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(response.headers.get("Cache-Control")).toBe(PRIVATE_CACHE_CONTROL);
};
