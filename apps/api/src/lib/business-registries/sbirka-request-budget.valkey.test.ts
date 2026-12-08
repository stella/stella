import { describe, expect, test } from "bun:test";

import { coordinationKey } from "@stll/redis-config/keys";
import { DAY_IN_MS } from "@stll/time";

import { publisherGateClient } from "@/api/lib/rate-limit/publisher-request-gate";
import { createRedisClient } from "@/api/lib/redis-client";

import { createSbirkaRequestBudget } from "./sbirka-request-budget";

const enabled = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";

const withLedger = async (
  run: (options: {
    createWorker: typeof createSbirkaRequestBudget;
    seedDayUsage: () => Promise<void>;
  }) => Promise<void>,
) => {
  const slot = `sbirka-${Bun.randomUUIDv7()}`;
  const client = createRedisClient({ storeClass: "cache" });
  const key = coordinationKey({
    scope: "case-law-publisher-gate",
    slot,
    suffix: "deployment",
  });
  await client.connect();
  const commands = publisherGateClient(
    async (command, args) => await client.send(command, args),
  );
  const createWorker = () =>
    createSbirkaRequestBudget({
      now: () => 0,
      slot,
      client: async () => await Promise.resolve(commands),
    });
  try {
    await run({
      createWorker,
      seedDayUsage: async () => {
        const script = `
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
for i = 1, 1500 do redis.call("ZADD", KEYS[1], now - tonumber(ARGV[1]) / 2, tostring(i)) end
return redis.call("PEXPIRE", KEYS[1], ARGV[1])
`;
        expect(
          await client.send("EVAL", [script, "1", key, String(DAY_IN_MS)]),
        ).toBe(1);
      },
    });
  } finally {
    client.close();
  }
};

describe.skipIf(!enabled)("shared Czech collection of deeds quotas", () => {
  test.each([
    { group: "user", userCount: 1, organizationCount: 32, limit: 6 },
    { group: "organization", userCount: 32, organizationCount: 1, limit: 12 },
    { group: "deployment", userCount: 32, organizationCount: 32, limit: 20 },
  ])(
    "caps concurrent reservations by $group across workers",
    async ({ userCount, organizationCount, limit }) => {
      await withLedger(async ({ createWorker }) => {
        const firstWorker = createWorker();
        const secondWorker = createWorker();
        const reservations = await Promise.all(
          Array.from({ length: 32 }, async (_, index) => {
            const worker = index % 2 === 0 ? firstWorker : secondWorker;
            return await worker.reserveRequest({
              userId: `user-${index % userCount}`,
              organizationId: `org-${index % organizationCount}`,
            });
          }),
        );
        expect(
          reservations.filter((reservation) => reservation.allowed),
        ).toHaveLength(limit);
        for (const reservation of reservations) {
          if (!reservation.allowed) {
            expect(reservation.retryAfterSeconds).toBeGreaterThan(0);
            expect(reservation.retryAfterSeconds).toBeLessThanOrEqual(60);
          }
        }
      });
    },
  );

  test("refuses an idle minute once the preceding day has spent the quota", async () => {
    await withLedger(async ({ createWorker, seedDayUsage }) => {
      await seedDayUsage();
      const reservation = await createWorker().reserveRequest({
        userId: "user-a",
        organizationId: "org-a",
      });
      expect(reservation.allowed).toBe(false);
      if (!reservation.allowed) {
        expect(reservation.retryAfterSeconds).toBeGreaterThan(60);
        expect(reservation.retryAfterSeconds).toBeLessThanOrEqual(
          DAY_IN_MS / 2000,
        );
      }
    });
  });

  test("keeps the longest upstream pause for all callers across workers", async () => {
    await withLedger(async ({ createWorker }) => {
      expect((await createWorker().onBlocked(90)).isOk()).toBe(true);
      expect((await createWorker().onBlocked(15)).isOk()).toBe(true);
      const reservation = await createWorker().reserveRequest({
        userId: "different-user",
        organizationId: "different-org",
      });
      expect(reservation.allowed).toBe(false);
      if (!reservation.allowed) {
        expect(reservation.retryAfterSeconds).toBeGreaterThan(60);
        expect(reservation.retryAfterSeconds).toBeLessThanOrEqual(90);
      }
    });
  });
});
