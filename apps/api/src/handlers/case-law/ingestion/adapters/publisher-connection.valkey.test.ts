import { describe, expect, test } from "bun:test";

import { EXCLUSIVE_CONNECTION_LEASE_MS } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import { publisherGateClient } from "@/api/lib/rate-limit/publisher-request-gate";
import { createRedisClient } from "@/api/lib/redis-client";

import {
  abortableSleep,
  openPublisherConnection,
  publisherGateKeys,
} from "./publisher-request-gate";

const runValkeyTests = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
const PAUSE_MS = 10 * 60 * 1000;
/** A public holiday inside the gate's hours, before any stored pause. */
const OPEN_AT =
  Temporal.PlainDateTime.from("2026-01-01T12:00").toZonedDateTime(
    "Europe/Vienna",
  ).epochMilliseconds;

if (!runValkeyTests || !process.env["REDIS_URL"]) {
  describe.skip("an exclusive publisher's connection (valkey)", () => {
    test("requires STELLA_RUN_VALKEY_TESTS=true and REDIS_URL", () => {});
  });
} else {
  describe("an exclusive publisher's connection (valkey)", () => {
    test("one client holds it, the next one waits, and a pause outlives both", async () => {
      const first = createRedisClient({ storeClass: "cache" });
      const second = createRedisClient({ storeClass: "cache" });
      const keys = publisherGateKeys("ris-bka");
      const owned = [
        keys.key,
        keys.cooldownKey,
        keys.dispatchKey,
        keys.connectionKey,
      ];
      const open = async (
        client: typeof first,
        sleep: typeof abortableSleep = abortableSleep,
      ) =>
        await openPublisherConnection("ris-bka", undefined, {
          redis: () =>
            publisherGateClient(
              async (command, args) => await client.send(command, args),
            ),
          sleep,
          now: () => OPEN_AT,
        });
      try {
        await Promise.all([first.connect(), second.connect()]);
        await first.send("DEL", owned);

        const held = await open(first);
        const lease = await first.send("PTTL", [keys.connectionKey]);
        expect(lease).toBeGreaterThan(0);
        expect(lease).toBeLessThanOrEqual(EXCLUSIVE_CONNECTION_LEASE_MS);

        let polls = 0;
        const next = await open(second, async () => {
          polls += 1;
          if (polls === 2) {
            await held.release();
          }
        });
        expect(polls).toBe(2);
        // A late release by the earlier holder leaves the new lease alone.
        await held.release();
        expect(await first.send("GET", [keys.connectionKey])).toBeTruthy();

        // A released lease names nobody, before and after its key expires.
        await next.release();
        expect(await first.send("GET", [keys.connectionKey])).toBeFalsy();
        const last = await open(second, async () => {
          await Promise.reject(new TypeError("A released lease is not free"));
        });
        await last.pause(PAUSE_MS);
        // The holder's own turn ends too, and books no slot behind the pause.
        expect(await rejectionOf(last.reserve())).toMatchObject({
          _tag: "PublisherGateClosedError",
          reason: "refusal-pause",
        });
        expect(await first.send("GET", [keys.key])).toBeNull();
        await last.release();
        expect(await rejectionOf(open(first))).toMatchObject({
          _tag: "PublisherGateClosedError",
          reason: "refusal-pause",
        });
      } finally {
        if (first.connected) {
          await first.send("DEL", owned);
        }
        first.close();
        second.close();
      }
    });
  });
}
