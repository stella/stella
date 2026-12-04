import { describe, expect, test } from "bun:test";

import { createAdmissionRedis } from "@/api/lib/admission-redis";
import { createRedisClient } from "@/api/lib/redis-client";

import {
  ERU_MAX_QUEUE_WAIT_MS,
  ERU_REQUEST_SPACING_MS,
  reserveEruRequest,
} from "./eru-request-budget";

const runValkeyTests = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
const QUOTA_KEY = "api-ratelimit:{eru-lookup}:requests";

if (!runValkeyTests || !process.env["REDIS_URL"]) {
  describe.skip("energy licence request budget (valkey)", () => {
    test("requires Valkey", () => {});
  });
} else {
  describe("energy licence request budget (valkey)", () => {
    test("concurrent requests queue one spacing apart on the store's clock", async () => {
      const client = createRedisClient({ storeClass: "cache" });
      await client.connect();
      const admission = createAdmissionRedis({
        ready: async () => client,
        close: () => client.close(),
      });
      try {
        await client.send("DEL", [QUOTA_KEY]);
        const waits: number[] = [];
        const reserve = async () =>
          await reserveEruRequest({
            local: false,
            testEnvironment: false,
            connect: admission.ready,
            wait: async (ms) => {
              waits.push(ms);
            },
          });
        const queued = ERU_MAX_QUEUE_WAIT_MS / ERU_REQUEST_SPACING_MS + 1;
        const answers = await Promise.all(
          Array.from({ length: queued + 1 }, async () => await reserve()),
        );
        expect(answers.filter(({ status }) => status === "ok")).toHaveLength(
          queued,
        );
        const refused = answers.filter(({ status }) => status === "error");
        expect(refused).toHaveLength(1);
        expect(refused.at(0)).toMatchObject({
          status: "error",
          error: {
            status: 429,
            code: "rate_limited",
            retryAfterMs: expect.any(Number),
          },
        });
        // The first claim goes at once; each later one waits for its own
        // second, so no two requests leave in the same spacing.
        const sorted = waits.toSorted((left, right) => left - right);
        expect(sorted).toHaveLength(queued - 1);
        for (const [index, waited] of sorted.entries()) {
          expect(waited).toBeGreaterThan(index * ERU_REQUEST_SPACING_MS);
          expect(waited).toBeLessThanOrEqual(
            (index + 1) * ERU_REQUEST_SPACING_MS,
          );
        }
      } finally {
        await client.send("DEL", [QUOTA_KEY]);
        admission.close();
      }
    });
  });
}
