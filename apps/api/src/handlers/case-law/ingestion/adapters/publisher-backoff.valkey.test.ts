import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  createPublisherGateSlot,
  readPublisherCooldown,
} from "@stll/case-law-adapters/publisher-policy";
import {
  PublisherRateLimitRefusalError,
  retryPublisherRequest,
} from "@stll/case-law-adapters/retry";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  admitPublisherPace,
  PUBLISHER_PACE,
  type PublisherPaceOutcome,
  type PublisherPaceState,
  stepPublisherPace,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import type { CoordinationKey } from "@stll/redis-config/keys";
import { observedCoordinationKey } from "@stll/redis-config/keys.test-support";
import { waitFor } from "@stll/test-kit";

import { publisherGateClient } from "@/api/lib/rate-limit/publisher-request-gate";
import { createRedisClient } from "@/api/lib/redis-client";
import { HAPPY_PATH_TIMEOUT_MS } from "@/api/tests/test-timeouts";

import {
  abortableSleep,
  createPublisherRequestSlot,
  type PublisherGateClient,
  publisherGateKeys,
  type PublisherRequestGateDependencies,
} from "./publisher-request-gate";

const runValkeyTests = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
const COOLDOWN_MS = 1000;
const INTERVAL_MS = 100;
/** The widest interval an adaptive test gate paces at. */
const PACE_MAX_MS = 2000;
const PACE_BOUNDS = { floorMs: INTERVAL_MS, maxIntervalMs: PACE_MAX_MS };

type GateOptions = {
  client: PublisherGateClient;
  intervalMs?: number;
  sleep?: PublisherRequestGateDependencies["sleep"];
  pace?: "adaptive";
};

type PublisherStore = {
  first: ReturnType<typeof createRedisClient>;
  second: ReturnType<typeof createRedisClient>;
  key: CoordinationKey;
  cooldownKey: CoordinationKey;
  dispatchKey: CoordinationKey;
  paceKey: CoordinationKey;
  gate: (options: GateOptions) => ReturnType<typeof createPublisherRequestSlot>;
};

const withStore = async (run: (store: PublisherStore) => Promise<void>) => {
  const first = createRedisClient({ storeClass: "cache" });
  const second = createRedisClient({ storeClass: "cache" });
  const slot = `publisher-backoff-test:${Bun.randomUUIDv7()}`;
  const { key, cooldownKey, dispatchKey, paceKey } = publisherGateKeys(slot);
  try {
    await Promise.all([first.connect(), second.connect()]);
    await run({
      first,
      second,
      key,
      cooldownKey,
      dispatchKey,
      paceKey,
      gate: ({
        client,
        intervalMs = INTERVAL_MS,
        sleep = abortableSleep,
        pace,
      }) =>
        createPublisherRequestSlot(
          {
            intervalMs,
            key: slot,
            publisherCode: "cellar-eu",
            publisher: "ECJ backoff test",
            cooldown: "shared",
            ...(pace === undefined
              ? {}
              : { pace: { maxIntervalMs: PACE_MAX_MS } }),
          },
          { redis: () => client, sleep },
        ),
    });
  } finally {
    try {
      if (first.connected) {
        await first.send("DEL", [key, cooldownKey, dispatchKey, paceKey]);
      }
    } finally {
      first.close();
      second.close();
    }
  }
};

// The gate sends its pacing script; the adapter keeps every other command off
// the restricted client.
const gateClient = (client: PublisherStore["first"]) =>
  publisherGateClient(
    async (command, args) => await client.send(command, args),
  );

const redisNow = async (client: PublisherStore["first"]) => {
  const clock = await client.send("TIME", []);
  if (!Array.isArray(clock)) {
    throw new TypeError("Redis TIME did not return an array");
  }
  const now =
    Number(clock.at(0)) * 1000 + Math.floor(Number(clock.at(1)) / 1000);
  expect(Number.isFinite(now)).toBe(true);
  return now;
};

const waitForValkeyTime = async (
  client: PublisherStore["first"],
  deadline: number,
  signal?: AbortSignal,
) => {
  await waitFor(
    async () => {
      signal?.throwIfAborted();
      return (await redisNow(client)) >= deadline ? true : undefined;
    },
    { description: "the publisher reservation reaches its Redis deadline" },
  );
};

const positiveTtl = async (
  client: PublisherStore["first"],
  key: CoordinationKey,
) => {
  const ttl = await client.send("PTTL", [key]);
  if (typeof ttl !== "number") {
    throw new TypeError("Redis PTTL did not return a number");
  }
  expect(ttl).toBeGreaterThan(0);
  return ttl;
};

const PACE_VALUE = /^(\d+):(\d+):(\d+):(\d+):(\d*)$/u;

/** The pace an adaptive gate stores, read as its scripts read it. */
const readPace = async (
  client: PublisherStore["first"],
  key: CoordinationKey,
): Promise<PublisherPaceState | undefined> => {
  const value = await client.send("GET", [key]);
  const match = typeof value === "string" ? PACE_VALUE.exec(value) : null;
  if (match === null) {
    return undefined;
  }
  const [, intervalMs, failures, admissions, countedAdmissions, admittedAt] =
    match.map(Number);
  return {
    intervalMs: intervalMs ?? 0,
    failures: failures ?? 0,
    admissions: admissions ?? 0,
    countedAdmissions: countedAdmissions ?? 0,
    admittedAt: match[5] === "" ? undefined : admittedAt,
  };
};

/** Store a pace the way the scripts write one. */
const writePace = async (
  client: PublisherStore["first"],
  key: CoordinationKey,
  pace: PublisherPaceState,
) => {
  await client.send("SET", [
    key,
    [
      pace.intervalMs,
      pace.failures,
      pace.admissions,
      pace.countedAdmissions,
      pace.admittedAt ?? "",
    ].join(":"),
    "PX",
    String(PUBLISHER_PACE.ttlMs),
  ]);
};

const storedPace = async (
  client: PublisherStore["first"],
  key: CoordinationKey,
): Promise<PublisherPaceState> =>
  (await readPace(client, key)) ?? panic("The adaptive gate stored no pace");

/**
 * The gate admits once Redis time reaches the cooldown deadline, compared at
 * millisecond precision, while the key itself lapses on its own TTL, which can
 * outlast that deadline by under a millisecond. "The cooldown is over" is
 * therefore: no deadline in the future, at most that boundary millisecond left
 * on the key, and the key gone once Redis time is past the deadline.
 */
const expectCooldownLapsed = async (
  client: PublisherStore["first"],
  cooldownKey: CoordinationKey,
) => {
  const now = await redisNow(client);
  const deadline = await client.send("GET", [cooldownKey]);
  if (deadline !== null) {
    expect(Number(deadline)).toBeLessThanOrEqual(now);
  }
  const ttl = await client.send("PTTL", [cooldownKey]);
  if (typeof ttl !== "number") {
    throw new TypeError("Redis PTTL did not return a number");
  }
  expect(ttl === -2 || (ttl >= 0 && ttl <= 1)).toBe(true);
  // Redis expires the key once its own clock is past the deadline, so wait on
  // that clock rather than a local timer.
  if (deadline !== null) {
    let observed = now;
    for (
      let attempt = 0;
      attempt < 50 && observed <= Number(deadline);
      attempt += 1
    ) {
      await abortableSleep(1);
      observed = await redisNow(client);
    }
    expect(observed).toBeGreaterThan(Number(deadline));
  }
  expect(await client.send("EXISTS", [cooldownKey])).toBe(0);
};

if (!runValkeyTests || !process.env["REDIS_URL"]) {
  describe.skip("publisher backoff (valkey)", () => {
    test("requires STELLA_RUN_VALKEY_TESTS=true and REDIS_URL", () => {});
  });
} else {
  describe("publisher backoff (valkey)", () => {
    test("immediate reservations share queued slots across clients without extending a busy gate", async () => {
      await withStore(async ({ first, second, key, gate }) => {
        const firstGate = gate({
          client: gateClient(first),
          intervalMs: COOLDOWN_MS,
        });
        const secondGate = gate({
          client: gateClient(second),
          intervalMs: COOLDOWN_MS,
        });
        expect(await firstGate.tryReserve()).toBe(true);
        const reserved = await first.send("GET", [key]);
        expect(await secondGate.tryReserve()).toBe(false);
        expect(await first.send("GET", [key])).toBe(reserved);
        const waits: number[] = [];
        await gate({
          client: gateClient(second),
          intervalMs: COOLDOWN_MS,
          sleep: async (wait) => {
            waits.push(wait);
            await waitForValkeyTime(second, (await redisNow(second)) + wait);
          },
        })();
        expect(waits.at(0)).toBeGreaterThan(0);
        expect(await firstGate.tryReserve()).toBe(false);
      });
    });

    test("immediate reservations respect shared cooldown without spending a slot", async () => {
      await withStore(async ({ first, second, key, gate }) => {
        await gate({ client: gateClient(first) }).defer(COOLDOWN_MS);
        expect(await gate({ client: gateClient(second) }).tryReserve()).toBe(
          false,
        );
        expect(await first.send("GET", [key])).toBeNull();
      });
    });

    test("the public cooldown reader observes the real publisher gate deadline and expiry", async () => {
      await withStore(async ({ first, second }) => {
        const publisherKey = "cellar-eu";
        const { key, cooldownKey } = publisherGateKeys(publisherKey);
        const firstDependencies = {
          redis: () => gateClient(first),
          sleep: abortableSleep,
        };
        const secondDependencies = {
          redis: () => gateClient(second),
          sleep: abortableSleep,
        };
        await first.send("DEL", [key, cooldownKey]);
        try {
          expect(
            await readPublisherCooldown(publisherKey, secondDependencies),
          ).toBeNull();
          const deadline = await createPublisherGateSlot(
            publisherKey,
            firstDependencies,
          ).defer(COOLDOWN_MS);
          expect(deadline).toBe(Number(await first.send("GET", [cooldownKey])));
          expect(
            await readPublisherCooldown(publisherKey, secondDependencies),
          ).toBe(deadline);
          await abortableSleep((await positiveTtl(first, cooldownKey)) + 25);
          expect(
            await readPublisherCooldown(publisherKey, firstDependencies),
          ).toBeNull();
          expect(
            await readPublisherCooldown(publisherKey, secondDependencies),
          ).toBeNull();
        } finally {
          await first.send("DEL", [key, cooldownKey]);
        }
      });
    });

    test("cooldown reads expose the Redis deadline until it expires", async () => {
      await withStore(async ({ first, second, cooldownKey, gate }) => {
        const firstGate = gate({ client: gateClient(first) });
        const secondGate = gate({ client: gateClient(second) });
        expect(await firstGate.readCooldown()).toBeNull();
        const before = await redisNow(first);
        const deadline = await firstGate.defer(INTERVAL_MS);
        expect(deadline).toBeGreaterThanOrEqual(before + INTERVAL_MS);
        expect(deadline).toBeLessThanOrEqual(
          (await redisNow(first)) + INTERVAL_MS,
        );
        expect(deadline).toBe(Number(await first.send("GET", [cooldownKey])));
        expect(await secondGate.readCooldown()).toBe(deadline);
        await abortableSleep((await positiveTtl(first, cooldownKey)) + 25);
        expect(await firstGate.readCooldown()).toBeNull();
        expect(await secondGate.readCooldown()).toBeNull();
      });
    });

    test("503 fractional jitter publishes the same integer cooldown it sleeps and blocks another client", async () => {
      await withStore(async ({ first, second, cooldownKey, gate }) => {
        const publishedDurations: number[] = [];
        const observed: PublisherGateClient = {
          send: async (command, args) => {
            if (args.at(2) === cooldownKey && args.length === 4) {
              publishedDurations.push(Number(args.at(3)));
            }
            const reply: unknown = await gateClient(first).send(command, args);
            return reply;
          },
        };
        const firstGate = gate({ client: observed });
        const retryWaits: number[] = [];
        const random = 0.370123;
        expect(Number.isInteger(random * 2000)).toBe(false);
        let requests = 0;
        const response = await retryPublisherRequest(
          "https://publications.europa.eu/test",
          {
            adapterKey: ADAPTER_KEYS.EU_ECJ,
            fetchStage: "listing",
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          },
          {
            request: async (_url, init) => {
              await firstGate(init.signal);
              requests += 1;
              return new Response(null, {
                status: requests === 1 ? 503 : 200,
              });
            },
            defer: firstGate.defer,
            sleep: async (durationMs, signal) => {
              retryWaits.push(durationMs);
              expect(Number.isInteger(durationMs)).toBe(true);
              expect(publishedDurations).toEqual(retryWaits);
              expect(await positiveTtl(first, cooldownKey)).toBeLessThanOrEqual(
                durationMs,
              );
              const deadline = Number(await first.send("GET", [cooldownKey]));
              const sleeping = Promise.withResolvers<number>();
              let admitted = false;
              const reservation = gate({
                client: gateClient(second),
                sleep: async (waitMs, waitSignal) => {
                  sleeping.resolve(waitMs);
                  await abortableSleep(waitMs, waitSignal);
                },
              })().then(async () => {
                admitted = true;
                return await redisNow(second);
              });
              try {
                await Promise.race([sleeping.promise, reservation]);
                expect(admitted).toBe(false);
                expect(await sleeping.promise).toBeGreaterThan(0);
                const [, admittedAt] = await Promise.all([
                  abortableSleep(durationMs, signal),
                  reservation,
                ]);
                expect(admittedAt).toBeGreaterThanOrEqual(deadline);
              } finally {
                await reservation;
              }
            },
            now: Date.now,
            random: () => random,
          },
        );
        expect(response.status).toBe(200);
        expect(requests).toBe(2);
        expect(retryWaits).toEqual([Math.ceil(random * 2000)]);
        expect(publishedDurations).toEqual(retryWaits);
      });
    });

    test("a 429 halts after one request and its cooldown blocks another client", async () => {
      await withStore(async ({ first, second, cooldownKey, gate }) => {
        const firstGate = gate({ client: gateClient(first) });
        let requests = 0;
        const retryWaits: number[] = [];
        const pending = retryPublisherRequest(
          "https://publications.europa.eu/test",
          {
            adapterKey: ADAPTER_KEYS.EU_ECJ,
            fetchStage: "listing",
            timeoutMs: HAPPY_PATH_TIMEOUT_MS,
          },
          {
            request: async (_url, init) => {
              await firstGate(init.signal);
              requests += 1;
              return new Response(null, {
                status: 429,
                headers: { "Retry-After": "1" },
              });
            },
            defer: firstGate.defer,
            sleep: async (durationMs) => {
              retryWaits.push(durationMs);
            },
            now: Date.now,
            random: () => 0.370123,
          },
        );
        expect(
          await pending.then(
            () => "accepted",
            (error: unknown) => error,
          ),
        ).toBeInstanceOf(PublisherRateLimitRefusalError);
        const deadline = Number(await first.send("GET", [cooldownKey]));
        expect(
          await pending.then(
            () => "accepted",
            (error: unknown) => error,
          ),
        ).toMatchObject({
          status: 429,
          publisherKey: "cellar-eu",
          cooldownUntilEpochMs: deadline,
        });
        expect(requests).toBe(1);
        expect(retryWaits).toEqual([]);
        await positiveTtl(first, cooldownKey);
        const sleeping = Promise.withResolvers<number>();
        let admitted = false;
        const reservation = gate({
          client: gateClient(second),
          sleep: async (durationMs, signal) => {
            sleeping.resolve(durationMs);
            await abortableSleep(durationMs, signal);
          },
        })().then(async () => {
          admitted = true;
          return await redisNow(second);
        });
        try {
          await Promise.race([sleeping.promise, reservation]);
          expect(admitted).toBe(false);
          expect(await sleeping.promise).toBeGreaterThan(0);
          expect(await reservation).toBeGreaterThanOrEqual(deadline);
        } finally {
          await reservation;
        }
      });
    });

    test("one client's Redis-time cooldown blocks another client until expiry", async () => {
      await withStore(async ({ first, second, key, cooldownKey, gate }) => {
        const before = await redisNow(first);
        await gate({ client: gateClient(first) }).defer(COOLDOWN_MS);
        const deadline = Number(await first.send("GET", [cooldownKey]));
        expect(deadline).toBeGreaterThanOrEqual(before + COOLDOWN_MS);
        expect(deadline).toBeLessThanOrEqual(
          (await redisNow(first)) + COOLDOWN_MS,
        );
        await positiveTtl(first, cooldownKey);

        const sleeping = Promise.withResolvers<number>();
        let admitted = false;
        const reservation = gate({
          client: gateClient(second),
          sleep: async (durationMs, signal) => {
            sleeping.resolve(durationMs);
            await abortableSleep(durationMs, signal);
          },
        })().then(async () => {
          admitted = true;
          return await redisNow(second);
        });
        try {
          expect(await sleeping.promise).toBeGreaterThan(0);
          expect(admitted).toBe(false);
          await positiveTtl(first, key);
          expect(await reservation).toBeGreaterThanOrEqual(deadline);
          await expectCooldownLapsed(second, cooldownKey);
        } finally {
          await reservation;
        }
      });
    });

    test("a later longer backoff extends the shared deadline and a shorter one cannot shorten it", async () => {
      await withStore(async ({ first, second, cooldownKey, gate }) => {
        const firstGate = gate({ client: gateClient(first) });
        const secondGate = gate({ client: gateClient(second) });
        await firstGate.defer(COOLDOWN_MS);
        const original = Number(await first.send("GET", [cooldownKey]));
        const beforeExtension = await redisNow(second);
        await secondGate.defer(5000);
        const extended = Number(await second.send("GET", [cooldownKey]));
        expect(extended).toBeGreaterThan(original);
        expect(extended).toBeGreaterThanOrEqual(beforeExtension + 5000);
        expect(extended).toBeLessThanOrEqual((await redisNow(second)) + 5000);
        await firstGate.defer(INTERVAL_MS);
        expect(Number(await first.send("GET", [cooldownKey]))).toBe(extended);
        expect(await positiveTtl(second, cooldownKey)).toBeLessThanOrEqual(
          5000,
        );
      });
    });

    test.each([false, true])(
      "a sleeping reservation honours its slot and rechecks a concurrent cooldown (%s)",
      async (refusal) => {
        await withStore(async ({ first, second, key, gate }) => {
          const intervalMs = 500;
          const firstGate = gate({ client: gateClient(first), intervalMs });
          await firstGate();
          const originalSlot = Number(await first.send("GET", [key]));
          const sleeping = Promise.withResolvers<number>();
          const recheckedSleep = Promise.withResolvers<number>();
          const allowWake = Promise.withResolvers<undefined>();
          const waits: number[] = [];
          const replies: unknown[] = [];
          let admitted = false;
          const reservation = gate({
            client: {
              send: async (command, args) => {
                const reply: unknown = await gateClient(second).send(
                  command,
                  args,
                );
                replies.push(reply);
                return reply;
              },
            },
            intervalMs,
            sleep: async (durationMs, signal) => {
              waits.push(durationMs);
              if (waits.length === 1) {
                sleeping.resolve(durationMs);
                await allowWake.promise;
              } else if (waits.length === 2) {
                recheckedSleep.resolve(durationMs);
              }
              await abortableSleep(durationMs, signal);
            },
          })().then(async () => {
            admitted = true;
            return await redisNow(second);
          });
          try {
            expect(await sleeping.promise).toBeGreaterThan(0);
            expect(replies).toEqual([[waits[0], originalSlot]]);
            const bookedTail = Number(await first.send("GET", [key]));
            expect(bookedTail).toBe(originalSlot + intervalMs);
            const deadline = refusal
              ? await firstGate.defer(COOLDOWN_MS)
              : null;
            allowWake.resolve(undefined);

            if (deadline === null) {
              expect(refusal).toBe(false);
              expect(await reservation).toBeGreaterThanOrEqual(originalSlot);
              expect(replies).toEqual([[waits[0], originalSlot], 0]);
              expect(Number(await first.send("GET", [key]))).toBe(bookedTail);
              return;
            }

            // Before the new deadline the recheck books a later slot and
            // leaves the caller asleep. A missing recheck races to admission.
            const extraWait = await Promise.race([
              recheckedSleep.promise,
              reservation,
            ]);
            expect(admitted).toBe(false);
            expect(extraWait).toBeGreaterThan(0);
            const replacementSlot = Math.max(bookedTail, deadline);
            expect(replies).toEqual([
              [waits[0], originalSlot],
              [extraWait, replacementSlot],
            ]);
            expect(Number(await first.send("GET", [key]))).toBe(
              replacementSlot + intervalMs,
            );
            expect(await reservation).toBeGreaterThanOrEqual(deadline);
            expect(replies).toEqual([
              [waits[0], originalSlot],
              [extraWait, replacementSlot],
              0,
            ]);
          } finally {
            allowWake.resolve(undefined);
            await reservation;
          }
        });
      },
    );

    test("overdue shared reservations stay paced when two workers wake together", async () => {
      await withStore(async ({ first, second, key, gate }) => {
        const intervalMs = 400;
        await gate({ client: gateClient(first), intervalMs: intervalMs * 3 })();
        const release = Promise.withResolvers<undefined>();
        const sleepers = [first, second].map((client) => {
          const reserved = Promise.withResolvers<number>();
          const waits: number[] = [];
          const pending = gate({
            client: gateClient(client),
            intervalMs,
            sleep: async (durationMs, signal) => {
              waits.push(durationMs);
              if (waits.length === 1) {
                reserved.resolve(durationMs);
                await release.promise;
              } else {
                await waitForValkeyTime(
                  client,
                  (await redisNow(client)) + durationMs,
                  signal,
                );
              }
            },
          })();
          return { waits, reserved: reserved.promise, pending };
        });
        try {
          const waits = await Promise.all(
            sleepers.map(async ({ reserved }) => await reserved),
          );
          expect(Math.min(...waits)).toBeGreaterThan(0);
          const bookedTail = Number(await first.send("GET", [key]));
          await waitForValkeyTime(first, bookedTail - intervalMs);
          release.resolve(undefined);
          await Promise.all(sleepers.map(async ({ pending }) => await pending));
          expect(
            sleepers
              .map(({ waits: times }) => times.length)
              .toSorted((left, right) => left - right),
          ).toEqual([1, 2]);
        } finally {
          release.resolve(undefined);
          await Promise.all(sleepers.map(async ({ pending }) => await pending));
        }
      });
    });

    test.each([0, 5000])(
      "ten shared bookings keep their slots through Valkey wake jitter and cooldown %i",
      async (cooldownMs) => {
        await withStore(async ({ first, second, key, gate }) => {
          const intervalMs = 10_000;
          let now = await redisNow(first);
          const startedAt = now;
          let commands = 0;
          const controller = new AbortController();
          const clocked = (
            client: PublisherGateClient,
          ): PublisherGateClient => ({
            send: async (command, [script, ...args]) => {
              if (script === undefined) {
                throw new TypeError("Expected the publisher gate script");
              }
              // Use exact jitter samples on real Valkey. Network latency cannot
              // reliably place a command 1 ms either side of Redis TIME.
              const atWakeTime = script.replace(
                /^local now = [^\n]+$/mu,
                () => `local now = ${String(now)}`,
              );
              expect(atWakeTime).not.toBe(script);
              commands++;
              return await client.send(command, [atWakeTime, ...args]);
            },
          });
          const sends: number[] = [];
          const leadGate = gate({
            client: clocked(gateClient(first)),
            intervalMs,
          });
          const firstSleeper = cooldownMs > 0 ? 0 : 1;
          if (cooldownMs > 0) {
            expect(await leadGate.defer(cooldownMs)).toBe(
              startedAt + cooldownMs,
            );
          } else {
            await leadGate(controller.signal);
            sends.push(now);
          }
          const workers = Array.from(
            { length: 10 - firstSleeper },
            (_, index) => {
              const sleeps: { wake: () => void; waitMs: number }[] = [];
              const task = gate({
                client: clocked(gateClient(index % 2 === 0 ? first : second)),
                intervalMs,
                sleep: async (waitMs) => {
                  const release = Promise.withResolvers<undefined>();
                  sleeps.push({
                    wake: () => release.resolve(undefined),
                    waitMs,
                  });
                  await release.promise;
                  controller.signal.throwIfAborted();
                },
              })(controller.signal).then(() => sends.push(now));
              return { sleeps, task };
            },
          );
          try {
            await waitFor(
              () =>
                workers.every(({ sleeps }) => sleeps.length === 1) || undefined,
              { description: "all contending workers book a slot" },
            );
            expect(commands).toBe(cooldownMs > 0 ? 11 : 10);
            const tail = startedAt + cooldownMs + 10 * intervalMs;
            expect(Number(await first.send("GET", [key]))).toBe(tail);
            const booked = workers
              .flatMap((worker) => {
                const sleep = worker.sleeps[0];
                return sleep === undefined ? [] : [{ ...worker, sleep }];
              })
              .toSorted(
                (left, right) => left.sleep.waitMs - right.sleep.waitMs,
              );
            expect(booked.map(({ sleep }) => sleep.waitMs)).toEqual(
              Array.from(
                { length: workers.length },
                (_, index) => cooldownMs + (index + firstSleeper) * intervalMs,
              ),
            );
            for (const [index, worker] of booked.entries()) {
              const slot = startedAt + worker.sleep.waitMs;
              if ((index + firstSleeper) % 2 === 0) {
                now = slot - 1;
                worker.sleep.wake();
                await waitFor(() => worker.sleeps[1], {
                  description: "the early worker waits in its own reservation",
                });
                expect(sends).toHaveLength(index + firstSleeper);
                const retry = worker.sleeps[1];
                expect(retry?.waitMs).toBe(index + firstSleeper === 0 ? 1 : 2);
                now = slot + 1;
                retry?.wake();
              } else {
                now = slot + 1;
                worker.sleep.wake();
              }
              await worker.task;
            }
            expect(sends).toEqual([
              ...(firstSleeper === 1 ? [startedAt] : []),
              ...booked.map(({ sleep }) => startedAt + sleep.waitMs + 1),
            ]);
            expect(commands).toBe(cooldownMs > 0 ? 26 : 23);
            expect(Number(await first.send("GET", [key]))).toBe(tail);
          } finally {
            controller.abort();
            for (const worker of workers) {
              for (const sleep of worker.sleeps) {
                sleep.wake();
              }
            }
            await Promise.allSettled(
              workers.map(async ({ task }) => await task),
            );
          }
        });
      },
    );

    test("cancelling a waiting reservation leaves only expiring keys and does not strand the next caller", async () => {
      await withStore(async ({ first, second, key, cooldownKey, gate }) => {
        await gate({ client: gateClient(first) }).defer(COOLDOWN_MS);
        const sleeping = Promise.withResolvers<undefined>();
        const controller = new AbortController();
        const reason = new DOMException(
          "Cancelled publisher request",
          "AbortError",
        );
        const secondGate = gate({
          client: gateClient(second),
          sleep: async (durationMs, signal) => {
            sleeping.resolve(undefined);
            await abortableSleep(durationMs, signal);
          },
        });
        const reservation = secondGate(controller.signal);
        const failure = reservation.catch((error: unknown) => error);
        await sleeping.promise;
        const cooldownDeadline = await first.send("GET", [cooldownKey]);
        controller.abort(reason);
        expect(await failure).toBe(reason);
        // Cancellation cannot release another worker's shared cooldown.
        expect(await second.send("GET", [cooldownKey])).toBe(cooldownDeadline);
        const ttl = Math.max(
          await positiveTtl(first, key),
          await positiveTtl(first, cooldownKey),
        );
        await abortableSleep(ttl + 25);
        expect(await second.send("EXISTS", [key, cooldownKey])).toBe(0);
        await secondGate();
        await positiveTtl(second, key);
      });
    });

    test("an already cancelled request never creates reservation or cooldown keys", async () => {
      await withStore(async ({ first, key, cooldownKey, gate }) => {
        const controller = new AbortController();
        const reason = new DOMException("Already cancelled", "AbortError");
        controller.abort(reason);
        const firstGate = gate({ client: gateClient(first) });
        expect(
          await firstGate(controller.signal).then(
            () => "accepted",
            (error: unknown) => error,
          ),
        ).toBe(reason);
        expect(
          await firstGate.defer(COOLDOWN_MS, controller.signal).then(
            () => "accepted",
            (error: unknown) => error,
          ),
        ).toBe(reason);
        expect(await first.send("EXISTS", [key, cooldownKey])).toBe(0);
      });
    });

    test("every key written by the real scripts carries a TTL", async () => {
      await withStore(
        async ({ first, key, cooldownKey, dispatchKey, gate }) => {
          const checkedKeys = new Set<string>();
          const observed: PublisherGateClient = {
            send: async (command, args) => {
              const response: unknown = await gateClient(first).send(
                command,
                args,
              );
              const keyCount = Number(args.at(1));
              for (const scriptKey of args.slice(2, 2 + keyCount)) {
                const ttl = await first.send("PTTL", [
                  observedCoordinationKey(scriptKey),
                ]);
                expect(ttl).not.toBe(-1);
                if (typeof ttl !== "number") {
                  throw new TypeError("Redis PTTL did not return a number");
                }
                // A read-only cooldown check may name a key already expired
                // (-2), and PTTL reports 0 during a key's final millisecond.
                expect(ttl === -2 || ttl >= 0).toBe(true);
                checkedKeys.add(scriptKey);
              }
              return response;
            },
          };
          const firstGate = gate({ client: observed });
          await firstGate.defer(0);
          expect(await first.send("EXISTS", [cooldownKey])).toBe(0);
          await firstGate.defer(INTERVAL_MS);
          await firstGate.defer(INTERVAL_MS * 2);
          await firstGate.defer(INTERVAL_MS);
          await firstGate();
          expect(checkedKeys).toEqual(new Set([key, cooldownKey, dispatchKey]));
          await positiveTtl(first, key);
          await positiveTtl(first, dispatchKey);
          await expectCooldownLapsed(first, cooldownKey);
        },
      );
    });

    test("the pace script takes the same steps as the shared rule, up to the cap and back to the floor", async () => {
      await withStore(async ({ first, paceKey, gate }) => {
        const adaptive = gate({ client: gateClient(first), pace: "adaptive" });
        let model: PublisherPaceState | undefined;
        // An admission as the reservation script records one; real waits to
        // the cap would take minutes.
        const admit = async () => {
          model = admitPublisherPace(model, 0);
          if (model !== undefined) {
            await writePace(first, paceKey, model);
          }
        };
        // The script returns the rule's step and stores the rule's state.
        const observe = async (outcome: PublisherPaceOutcome) => {
          const expected = stepPublisherPace(model, outcome, PACE_BOUNDS);
          model = expected.state;
          expect(await adaptive.observe(outcome)).toEqual(expected.step);
          expect(await readPace(first, paceKey)).toEqual(model);
          return model;
        };
        await observe("failure");
        await observe("failure");
        for (let step = 0; step < 12; step += 1) {
          await admit();
          await observe("failure");
        }
        expect((await storedPace(first, paceKey)).intervalMs).toBe(PACE_MAX_MS);
        const ttl = await positiveTtl(first, paceKey);
        expect(ttl).toBeLessThanOrEqual(PUBLISHER_PACE.ttlMs);
        // From the limit to the floor, a twentieth at a time, is about sixty answers.
        let answers = 0;
        let left: PublisherPaceState | undefined = model;
        while (left !== undefined && answers < 200) {
          left = await observe("answer");
          answers += 1;
        }
        expect(left).toBeUndefined();
        expect(answers).toBeGreaterThan(50);
        expect(await readPace(first, paceKey)).toBeUndefined();
      });
    });

    test("parallel failures from two workers step the interval once per admission", async () => {
      await withStore(async ({ first, second, paceKey, gate }) => {
        const workers = [
          gate({ client: gateClient(first), pace: "adaptive" }),
          gate({ client: gateClient(second), pace: "adaptive" }),
        ];
        await workers[0]?.();
        await workers[0]?.observe("failure");
        // A real reservation records the admission that opens the next window.
        await workers[1]?.();
        expect((await storedPace(first, paceKey)).admissions).toBe(1);
        await Promise.all(
          Array.from(
            { length: 10 },
            async (_, index) => await workers[index % 2]?.observe("failure"),
          ),
        );
        expect(await storedPace(first, paceKey)).toMatchObject({
          intervalMs: INTERVAL_MS * 2,
          failures: 2,
        });
      });
    });

    test("another worker's reservation waits out the interval the store holds", async () => {
      await withStore(async ({ first, second, paceKey, gate }) => {
        const failing = gate({ client: gateClient(first), pace: "adaptive" });
        for (let request = 0; request < 3; request += 1) {
          await failing();
          await failing.observe("failure");
        }
        const { intervalMs, admittedAt = 0 } = await storedPace(first, paceKey);
        expect(intervalMs).toBe(INTERVAL_MS * 4);
        expect(admittedAt).toBeGreaterThan(0);
        const restarted = gate({
          client: gateClient(second),
          pace: "adaptive",
        });
        if ((await redisNow(second)) < admittedAt + intervalMs) {
          expect(await restarted.tryReserve()).toBe(false);
        }
        await waitForValkeyTime(second, admittedAt + intervalMs);
        expect(await restarted.tryReserve()).toBe(true);
      });
    });

    test("a sleeper booked at the floor is held again when the interval widens while it sleeps", async () => {
      await withStore(async ({ first, second, paceKey, gate }) => {
        // A floor long enough that the sleeper's booking always waits.
        const floorMs = 1000;
        const holder = gate({
          client: gateClient(first),
          intervalMs: floorMs,
          pace: "adaptive",
        });
        // The pace exists once an outcome is observed; the next admission
        // records itself in it.
        await holder();
        await holder.observe("failure");
        await holder();
        const held = await storedPace(first, paceKey);
        const admittedAt = held.admittedAt ?? 0;
        expect(admittedAt).toBeGreaterThan(0);
        let widened = false;
        const sleeper = gate({
          client: gateClient(second),
          intervalMs: floorMs,
          pace: "adaptive",
          // The sleeper booked its slot at the floor; the interval widens
          // before it wakes, as another worker's failures would widen it.
          sleep: async (durationMs, signal) => {
            if (!widened) {
              widened = true;
              await writePace(first, paceKey, {
                ...(await storedPace(first, paceKey)),
                intervalMs: PACE_MAX_MS,
              });
            }
            await waitForValkeyTime(
              second,
              (await redisNow(second)) + durationMs,
              signal,
            );
          },
        });
        await sleeper();
        expect(widened).toBe(true);
        expect(await redisNow(second)).toBeGreaterThanOrEqual(
          admittedAt + PACE_MAX_MS,
        );
      });
    });
  });
}
