import { describe, expect, test } from "bun:test";

import { coordinationKey } from "@stll/redis-config/keys";

import { createRedisClient } from "@/api/lib/redis-client";

import { createValkeyFileDeliveryGrantStore } from "./valkey-grant-store";

const runValkeyTests = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
if (!runValkeyTests || !process.env["REDIS_URL"]) {
  describe.skip("file delivery grants (Valkey)", () => {
    test("requires Valkey", () => {});
  });
} else {
  describe("file delivery grants (Valkey)", () => {
    test("a grant reads back under its slot and expires with its link", async () => {
      const client = createRedisClient({ storeClass: "durable-coordination" });
      await client.connect();
      try {
        const store = createValkeyFileDeliveryGrantStore({
          ready: async () => await Promise.resolve(client),
        });
        const slot = Bun.randomUUIDv7();
        expect(await store.read(slot)).toBeNull();
        await store.write(slot, "sealed-grant", 60_000);
        expect(await store.read(slot)).toBe("sealed-grant");
        expect(await store.read(Bun.randomUUIDv7())).toBeNull();
        const ttl = await client.send("PTTL", [
          coordinationKey({ scope: "file-delivery-grant", slot }),
        ]);
        expect(typeof ttl === "number" && ttl > 0 && ttl <= 60_000).toBe(true);
      } finally {
        client.close();
      }
    });
  });
}
