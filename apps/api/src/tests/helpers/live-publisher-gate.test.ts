import { afterAll, beforeAll, expect, test } from "bun:test";

import { reservePublisherGateSlot } from "@stll/case-law-adapters/publisher-policy";
import { PUBLISHER_GATES } from "@stll/case-law-ingestion-core/publisher-gates";
import {
  getPublisherRequestGate,
  registerPublisherRequestGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { UNPACED_PUBLISHER_GATE } from "@stll/case-law-ingestion-core/test-fixtures/unpaced-publisher-gate";

import { withPublisherGateFixture } from "@/api/lib/rate-limit/publisher-request-gate";
import { registerLivePublisherGate } from "@/api/tests/helpers/live-publisher-gate";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";

beforeAll(() => {
  registerLivePublisherGate();
});
afterAll(() => {
  registerPublisherRequestGate(UNPACED_PUBLISHER_GATE);
});

test("live requests of a test run wait for the publisher's interval", async () => {
  // Outside any fixture, where the shared gate reserves nothing in a test run.
  expect(getPublisherRequestGate().publisherGateReserves()).toBe(true);

  let now = 0;
  const store = publisherGateRedisFixture(() => now);
  const sentAt: number[] = [];
  await withPublisherGateFixture(
    {
      redis: () => store.redis,
      sleep: async (durationMs) => {
        now += durationMs;
        await Promise.resolve();
      },
    },
    async () => {
      for (let request = 0; request < 3; request += 1) {
        await reservePublisherGateSlot("cellar-eu");
        sentAt.push(now);
      }
    },
  );
  const { intervalMs } = PUBLISHER_GATES["cellar-eu"];
  expect(sentAt).toEqual([0, intervalMs, 2 * intervalMs]);
});
