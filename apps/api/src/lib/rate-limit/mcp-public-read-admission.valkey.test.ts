import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";
import { type CoordinationKey, coordinationKey } from "@stll/redis-config/keys";
import { observedCoordinationKey } from "@stll/redis-config/keys.test-support";

import { toSafeId } from "@/api/lib/branded-types";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/errors/action-admission-error";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { createRedisClient } from "@/api/lib/redis-client";
import {
  createFakePublicReadSlots,
  createManualTiming,
} from "@/api/tests/helpers/fake-public-read-slots";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";

import {
  QUEUED_ACQUIRE_SCRIPT,
  RELEASE_SCRIPT,
  RENEW_SCRIPT,
} from "./concurrency-lease";
import {
  PUBLIC_READ_RETRY_CAP_MS,
  withMcpPublicReadAdmission,
} from "./mcp-public-read-admission";

const runValkeyTests = process.env["STELLA_RUN_VALKEY_TESTS"] === "true";
const caller = () => ({
  organizationId: toSafeId<"organization">(`public_read_${Bun.randomUUIDv7()}`),
  userId: toSafeId<"user">("public_read_user"),
  clientId: "public_read_client",
});
const leased = <T>(value: T) => Result.ok({ status: "leased" as const, value });

/** The store's clock as a script reads it, fixed to a moment of the test's. */
const atStoreTime = (script: string, storeNowMs: number): string =>
  script.replace(
    'redis.call("TIME")',
    () => `{${Math.floor(storeNowMs / 1000)}, ${(storeNowMs % 1000) * 1000}}`,
  );

/** A script whose store refuses every write after the first `writes`. */
const failingAfter = (script: string, writes: number): string => `
local store = redis
local left = ${writes}
local redis = { call = function(command, ...)
  if command:sub(1, 4) == "ZREM" or command == "ZADD" or command == "PEXPIRE" then
    if left == 0 then
      error("write refused")
    end
    left = left - 1
  end
  return store.call(command, ...)
end }
${script}`;

const withStore = async (
  run: (
    client: Pick<ReturnType<typeof createRedisClient>, "send">,
  ) => Promise<void>,
) => {
  const client = createRedisClient({ storeClass: "cache" });
  await client.connect();
  try {
    await run({
      send: async (...call): Promise<unknown> => await client.send(...call),
    });
  } finally {
    client.close();
  }
};

const expectBusy = (
  outcome: Awaited<ReturnType<typeof withMcpPublicReadAdmission>>,
) => {
  if (Result.isOk(outcome) || !ActionAdmissionError.is(outcome.error)) {
    panic("Expected a typed concurrency refusal");
  }
  expect(outcome.error.code).toBe("action_concurrency_busy");
  expect(outcome.error.retryAfterMs).toBeGreaterThan(0);
  expect(outcome.error.retryAfterMs).toBeLessThanOrEqual(
    PUBLIC_READ_RETRY_CAP_MS,
  );
  expect(actionAdmissionRefusal(outcome.error)).toMatchObject({
    code: "action_concurrency_busy",
    retryable: true,
    retryAfterMs: outcome.error.retryAfterMs,
  });
};

if (!runValkeyTests || !process.env["REDIS_URL"]) {
  describe.skip("MCP public-read admission (valkey)", () => {
    test("requires Valkey", () => {});
  });
} else {
  describe("MCP public-read admission (valkey)", () => {
    test("a timed-out acquire releases its landed lease without delaying the read", async () => {
      await withStore(async (client) => {
        const identity = caller();
        const analytics = installRecordingAnalytics();
        const logs = installRecordingLogger();
        const acquireLanded = Promise.withResolvers<{
          key: string;
          leaseId: string;
        }>();
        const acquireReply = Promise.withResolvers<unknown>();
        const cleanupStarted = Promise.withResolvers<string>();
        const allowCleanup = Promise.withResolvers<undefined>();
        const cleanupLanded = Promise.withResolvers<unknown>();
        let cleanupAttempts = 0;
        let cleanupFinished = false;
        const read = withMcpPublicReadAdmission({
          caller: identity,
          limit: 1,
          redis: {
            send: async (...call): Promise<unknown> => {
              const [, args] = call;
              const script = args.at(0);
              if (script === QUEUED_ACQUIRE_SCRIPT) {
                const key = args.at(2);
                const leaseId = args.at(7);
                if (key === undefined || leaseId === undefined) {
                  panic("Expected the acquired lease identity");
                }
                expect(await client.send(...call)).toBe(1);
                acquireLanded.resolve({ key, leaseId });
                // The store accepted the command, but its reply never reaches the caller.
                return await acquireReply.promise;
              }
              if (script !== RELEASE_SCRIPT) {
                panic("Expected acquisition cleanup without renewal");
              }
              const leaseId = args.at(5);
              if (leaseId === undefined) {
                panic("Expected the cleanup lease identity");
              }
              cleanupAttempts += 1;
              cleanupStarted.resolve(leaseId);
              await allowCleanup.promise;
              const result = await client.send(...call);
              cleanupFinished = true;
              cleanupLanded.resolve(result);
              return result;
            },
          },
          run: async () => "read",
        });
        try {
          const { key, leaseId } = await acquireLanded.promise;
          expect(
            await client.send("ZCARD", [observedCoordinationKey(key)]),
          ).toBe(1);
          expect(await read).toEqual(
            Result.ok({
              status: "degraded",
              degradation: { phase: "acquire", reason: "unavailable" },
              value: "read",
            }),
          );
          expect(cleanupAttempts).toBe(1);
          expect(await cleanupStarted.promise).toBe(leaseId);
          expect(cleanupFinished).toBe(false);
          expect(
            await client.send("ZCARD", [observedCoordinationKey(key)]),
          ).toBe(1);
          // Awaiting cleanup would exhaust its own command budget before the read returns.
          expect(
            logs.records.filter(
              ({ message }) =>
                message === "mcp.public_read.acquire_cleanup_failed",
            ),
          ).toEqual([]);
          allowCleanup.resolve(undefined);
          expect(await cleanupLanded.promise).toBe(1);
          expect(
            await client.send("ZCARD", [observedCoordinationKey(key)]),
          ).toBe(0);
          expect(
            await withMcpPublicReadAdmission({
              caller: identity,
              redis: client,
              limit: 1,
              run: async () => "next",
            }),
          ).toEqual(leased("next"));
          expect(cleanupAttempts).toBe(1);
        } finally {
          allowCleanup.resolve(undefined);
          acquireReply.resolve(undefined);
          await read;
          analytics.restore();
          logs.restore();
        }
      });
    });

    test("concurrent reads beyond the caller cap return a retryable refusal", async () => {
      await withStore(async (redis) => {
        const identity = caller();
        const entered = Promise.withResolvers<undefined>();
        const finish = Promise.withResolvers<undefined>();
        let active = 0;
        let refusedRan = false;
        const owners = Array.from(
          { length: 4 },
          async () =>
            await withMcpPublicReadAdmission({
              caller: identity,
              redis,
              limit: 4,
              run: async () => {
                active += 1;
                if (active === 4) {
                  entered.resolve(undefined);
                }
                await finish.promise;
                return "complete";
              },
            }),
        );
        try {
          await entered.promise;
          expectBusy(
            await withMcpPublicReadAdmission({
              caller: identity,
              redis,
              limit: 4,
              run: async () => {
                refusedRan = true;
              },
            }),
          );
          expect(active).toBe(4);
          expect(refusedRan).toBe(false);
        } finally {
          finish.resolve(undefined);
          expect(await Promise.all(owners)).toEqual(
            Array.from({ length: 4 }, () => leased("complete")),
          );
        }
        expect(
          await withMcpPublicReadAdmission({
            caller: identity,
            redis,
            limit: 4,
            run: async () => "next",
          }),
        ).toEqual(leased("next"));
      });
    });

    test("a read refused behind a renewed lease is told to come back soon, not at its expiry", async () => {
      await withStore(async (redis) => {
        const identity = caller();
        const entered = Promise.withResolvers<undefined>();
        const finish = Promise.withResolvers<undefined>();
        const holder = withMcpPublicReadAdmission({
          caller: identity,
          redis,
          limit: 1,
          run: async () => {
            entered.resolve(undefined);
            await finish.promise;
            return "held";
          },
        });
        try {
          await entered.promise;
          for (const wait of [
            { type: "none" },
            { type: "bounded", maxMs: 300 },
          ] as const) {
            const refused = await withMcpPublicReadAdmission({
              caller: identity,
              redis,
              limit: 1,
              wait,
              run: async () => panic("A refused read must not run"),
            });
            expectBusy(refused);
            // The holder's lease expires about 30 s out; its read ends sooner.
            // A waited read may answer before the store replies, so only the
            // unwaited one is sure to carry the store's figure.
            if (wait.type === "none") {
              expect(
                Result.isError(refused) ? refused.error : undefined,
              ).toHaveProperty("retryAfterMs", PUBLIC_READ_RETRY_CAP_MS);
            }
          }
        } finally {
          finish.resolve(undefined);
          expect(await holder).toEqual(leased("held"));
        }
      });
    });

    test("reads sent together beyond the cap wait for the slots and all answer", async () => {
      await withStore(async (client) => {
        const identity = caller();
        const { timing, advance } = createManualTiming();
        let active = 0;
        let mostActive = 0;
        // A round trip takes real time, so the test's clock moves only once
        // every command sent so far has its reply.
        const inFlight = new Set<Promise<unknown>>();
        const redis = {
          send: async (_command: string, args: string[]): Promise<unknown> => {
            const [script, ...rest] = args;
            const reply = client.send("EVAL", [
              atStoreTime(script ?? panic("Missing script"), timing.now()),
              ...rest,
            ]);
            inFlight.add(reply);
            try {
              return await reply;
            } finally {
              inFlight.delete(reply);
            }
          },
        };
        const reads = Array.from(
          { length: 10 },
          async (_, id) =>
            await withMcpPublicReadAdmission({
              caller: identity,
              redis,
              timing,
              limit: 4,
              wait: { type: "bounded", maxMs: 2500 },
              run: async () => {
                active += 1;
                mostActive = Math.max(mostActive, active);
                const finished = Promise.withResolvers<undefined>();
                timing.schedule(() => {
                  finished.resolve(undefined);
                }, 300);
                await finished.promise;
                active -= 1;
                return id;
              },
            }),
        );
        for (let elapsed = 0; elapsed < 2500; elapsed += 100) {
          await advance(0);
          while (inFlight.size > 0) {
            await Promise.all(inFlight);
            await advance(0);
          }
          await advance(100);
        }
        expect(await Promise.all(reads)).toEqual(
          Array.from({ length: 10 }, (_, id) => leased(id)),
        );
        expect(mostActive).toBe(4);
      });
    });

    test("the slot scripts answer as the fake the unit suites run on", async () => {
      await withStore(async (client) => {
        await assertProperty(
          "the slot scripts answer as the fake the unit suites run on",
          fc.property(
            fc.array(
              fc.record({
                script: fc.constantFrom(
                  QUEUED_ACQUIRE_SCRIPT,
                  QUEUED_ACQUIRE_SCRIPT,
                  QUEUED_ACQUIRE_SCRIPT,
                  RENEW_SCRIPT,
                  RELEASE_SCRIPT,
                ),
                read: fc.nat({ max: 5 }),
                placeMs: fc.constantFrom(0, 1000, 1000),
                // Under, between and over the lease and place expiries.
                retryCapMs: fc.constantFrom(1, 500, 2000, 60_000),
                passMs: fc.constantFrom(0, 0, 1, 300, 1000),
                // What a failed script or a lost key leaves: no lease key, no
                // line, no places, or a rank whose place alone is gone.
                lost: fc.option(
                  fc.constantFrom("leases", "line", "places", "place"),
                  { freq: 8 },
                ),
              }),
              { minLength: 20, maxLength: 40 },
            ),
            async (steps) => {
              const slot = Bun.randomUUIDv7();
              const leaseKey = coordinationKey({
                scope: "action-admission",
                slot,
                suffix: "mcp-public-read",
              });
              const lineKey = coordinationKey({
                scope: "action-admission",
                slot,
                suffix: "mcp-public-read:waiting",
              });
              const placesKey = coordinationKey({
                scope: "action-admission",
                slot,
                suffix: "mcp-public-read:places",
              });
              const queueKeys = [leaseKey, lineKey, placesKey];
              const ids = Array.from({ length: 6 }, () => Bun.randomUUIDv7());
              let now = 1_000_000;
              const fake = createFakePublicReadSlots(() => now);
              // One connection answers in order, so the steps go out together.
              const lose = async (key: typeof leaseKey, id?: string) => {
                fake.lose(key, id);
                const stored = observedCoordinationKey(key);
                await (id === undefined
                  ? client.send("DEL", [stored])
                  : client.send("ZREM", [stored, id]));
              };
              const losses: Promise<void>[] = [];
              const replies = steps.map(
                ({ script, read, placeMs, retryCapMs, passMs, lost }) => {
                  now += passMs;
                  const id = ids.at(read) ?? panic("Missing read");
                  switch (lost) {
                    case null:
                      break;
                    case "leases":
                      losses.push(lose(leaseKey));
                      break;
                    case "line":
                      losses.push(lose(lineKey));
                      break;
                    case "places":
                      losses.push(lose(placesKey));
                      break;
                    case "place":
                      losses.push(lose(placesKey, id));
                      break;
                    default:
                      lost satisfies never;
                      panic("Unhandled loss");
                  }
                  const command = (() => {
                    switch (script) {
                      case QUEUED_ACQUIRE_SCRIPT:
                        return {
                          keys: queueKeys,
                          args: [
                            "5000",
                            "2",
                            id,
                            String(placeMs),
                            "3",
                            String(retryCapMs),
                          ],
                        };
                      case RENEW_SCRIPT:
                        return {
                          keys: [leaseKey, leaseKey],
                          args: [id, "5000"],
                        };
                      case RELEASE_SCRIPT:
                        return { keys: queueKeys, args: [id] };
                      default:
                        script satisfies never;
                        return panic("Unhandled slot script");
                    }
                  })();
                  const tail = [
                    String(command.keys.length),
                    ...command.keys,
                    ...command.args,
                  ];
                  return {
                    real: client.send("EVAL", [
                      atStoreTime(script, now),
                      ...tail,
                    ]),
                    fake: fake.evaluate([script, ...tail]),
                  };
                },
              );
              await Promise.all(losses);
              expect(replies.map((reply) => reply.fake)).toEqual(
                await Promise.all(
                  replies.map(async (reply) => await reply.real),
                ),
              );
            },
          ),
          { numRuns: 60 },
        );
      });
    });

    const oneSlotLine = (
      client: Pick<ReturnType<typeof createRedisClient>, "send">,
    ) => {
      const slot = Bun.randomUUIDv7();
      const keyOf = (suffix: string) =>
        coordinationKey({ scope: "action-admission", slot, suffix });
      const line = keyOf("mcp-public-read:waiting");
      const places = keyOf("mcp-public-read:places");
      const keys = [keyOf("mcp-public-read"), line, places];
      const attempt = async (
        id: string,
        { slots = 1, script = QUEUED_ACQUIRE_SCRIPT } = {},
      ): Promise<unknown> =>
        await client.send("EVAL", [
          script,
          String(keys.length),
          ...keys,
          ...["30000", String(slots), id, "1000", "4", "2000"],
        ]);
      return { keys, line, places, attempt };
    };

    test("a rank without a place does not hold up the line", async () => {
      await withStore(async (client) => {
        const { line, attempt } = oneSlotLine(client);
        // As left by a script that failed between its two writes.
        await client.send("ZADD", [observedCoordinationKey(line), "1", "gone"]);
        expect(await attempt("next")).toBe(1);
        expect(
          await client.send("ZCARD", [observedCoordinationKey(line)]),
        ).toBe(0);
      });
    });

    test("a script that fails at any write leaves no rank without a place", async () => {
      await withStore(async (client) => {
        const members = async (key: CoordinationKey) =>
          v.parse(
            v.array(v.string()),
            await client.send("ZRANGE", [
              observedCoordinationKey(key),
              "0",
              "-1",
            ]),
          );
        let failures = 0;
        for (let writes = 0; ; writes += 1) {
          const { line, places, attempt } = oneSlotLine(client);
          expect(await attempt("holder")).toBe(1);
          const reply = await Result.tryPromise(
            async () =>
              await attempt("waiter", {
                script: failingAfter(QUEUED_ACQUIRE_SCRIPT, writes),
              }),
          );
          const kept = await members(places);
          expect(
            (await members(line)).filter((id) => !kept.includes(id)),
          ).toEqual([]);
          if (Result.isOk(reply)) {
            expect(reply.value).toEqual([2, expect.any(Number)]);
            break;
          }
          failures += 1;
        }
        // Two prunes, then the place and its expiry, the rank and its own.
        expect(failures).toBe(6);
      });
    });

    test("a full line whose places are lost does not hold up the next caller", async () => {
      await withStore(async (client) => {
        const { keys, line, places, attempt } = oneSlotLine(client);
        expect(await attempt("holder")).toBe(1);
        for (const id of ["a", "b", "c", "d"]) {
          expect(await attempt(id)).toEqual([2, expect.any(Number)]);
        }
        expect(await attempt("beyond")).toEqual([0, expect.any(Number)]);
        await client.send("DEL", [observedCoordinationKey(places)]);
        await client.send("EVAL", [
          RELEASE_SCRIPT,
          String(keys.length),
          ...keys,
          "holder",
        ]);
        expect(
          await client.send("ZCARD", [observedCoordinationKey(line)]),
        ).toBe(4);
        expect(await attempt("beyond")).toBe(1);
      });
    });

    test("an attempt with nothing held and nobody waiting still gets a reply", async () => {
      await withStore(async (client) => {
        const { attempt } = oneSlotLine(client);
        expect(await attempt("only", { slots: 0 })).toEqual([2, 1]);
      });
    });

    test("the line and its places expire on the store's own clock", async () => {
      await withStore(async (client) => {
        const { keys, attempt } = oneSlotLine(client);
        expect(await attempt("holder")).toBe(1);
        expect(await attempt("waiter")).toEqual([2, expect.any(Number)]);
        const ttls = await Promise.all(
          keys.map(async (key) => Number(await client.send("PTTL", [key]))),
        );
        // A key that never expires reads -1, one that is gone -2.
        for (const [index, ttl] of ttls.entries()) {
          expect(ttl).toBeGreaterThan(0);
          expect(ttl).toBeLessThanOrEqual(index === 0 ? 30_000 : 1000);
        }
      });
    });

    test("organization, user and OAuth client each isolate a caller pool", async () => {
      await withStore(async (redis) => {
        const identity = caller();
        const entered = Promise.withResolvers<undefined>();
        const finish = Promise.withResolvers<undefined>();
        const owner = withMcpPublicReadAdmission({
          caller: identity,
          redis,
          limit: 1,
          run: async () => {
            entered.resolve(undefined);
            await finish.promise;
          },
        });
        try {
          await entered.promise;
          expectBusy(
            await withMcpPublicReadAdmission({
              caller: identity,
              redis,
              limit: 1,
              run: async () => undefined,
            }),
          );
          const identities = [
            { ...identity, organizationId: caller().organizationId },
            {
              ...identity,
              userId: toSafeId<"user">("another_public_read_user"),
            },
            { ...identity, clientId: "another_public_read_client" },
            { ...identity, clientId: null },
          ];
          const outcomes = await Promise.all(
            identities.map(
              async (distinct) =>
                await withMcpPublicReadAdmission({
                  caller: distinct,
                  redis,
                  limit: 1,
                  run: async () => "independent",
                }),
            ),
          );
          expect(outcomes).toEqual(identities.map(() => leased("independent")));
        } finally {
          finish.resolve(undefined);
          expect(Result.isOk(await owner)).toBe(true);
        }
      });
    });

    for (const outcome of [
      "success",
      "failure",
      "timeout",
      "cancellation",
    ] as const) {
      test(`${outcome} releases the caller slot only after work settles`, async () => {
        await withStore(async (redis) => {
          const identity = caller();
          const entered = Promise.withResolvers<undefined>();
          const finish = Promise.withResolvers<undefined>();
          const controller = new AbortController();
          const failure = new HandlerError({
            status: 503,
            code:
              outcome === "timeout"
                ? "PUBLIC_READ_TIMEOUT"
                : "service_unavailable",
            message:
              outcome === "timeout"
                ? "Public read timed out"
                : "Public read stopped",
          });
          const owner = withMcpPublicReadAdmission({
            caller: identity,
            redis,
            limit: 1,
            signal: controller.signal,
            run: async (signal) => {
              entered.resolve(undefined);
              await finish.promise;
              signal.throwIfAborted();
              if (outcome !== "success") {
                return await Promise.reject(failure);
              }
              return "complete";
            },
          });
          try {
            await entered.promise;
            if (outcome === "cancellation") {
              controller.abort(failure);
            }
            expectBusy(
              await withMcpPublicReadAdmission({
                caller: identity,
                redis,
                limit: 1,
                run: async () => "contender",
              }),
            );
          } finally {
            finish.resolve(undefined);
            expect(await owner).toEqual(
              outcome === "success" ? leased("complete") : Result.err(failure),
            );
          }
          expect(
            await withMcpPublicReadAdmission({
              caller: identity,
              redis,
              limit: 1,
              run: async () => "next",
            }),
          ).toEqual(leased("next"));
        });
      });
    }

    test("renewal retains an active caller slot and stops after settlement", async () => {
      await withStore(async (client) => {
        const identity = caller();
        const entered = Promise.withResolvers<undefined>();
        const finish = Promise.withResolvers<undefined>();
        const rescheduled = Promise.withResolvers<undefined>();
        let scheduled: (() => void) | undefined;
        let schedules = 0;
        let renewals = 0;
        let cancellations = 0;
        let now = 0;
        const clock = await client.send("TIME", []);
        if (!Array.isArray(clock)) {
          panic("Expected the Valkey clock");
        }
        const storeStart =
          Number(clock.at(0)) * 1000 + Math.floor(Number(clock.at(1)) / 1000);
        let leaseKey: string | undefined;
        let leaseId: string | undefined;
        const redis = {
          send: async (command: string, args: string[]): Promise<unknown> => {
            const script = args.at(0);
            if (script === undefined || command !== "EVAL") {
              panic("Expected an admission script");
            }
            if (script.includes("ZREMRANGEBYSCORE")) {
              leaseKey = args.at(2);
              leaseId = args.at(7);
            }
            const result = await client.send(command, [
              atStoreTime(script, storeStart + now),
              ...args.slice(1),
            ]);
            if (script === RENEW_SCRIPT) {
              renewals += 1;
            }
            return result;
          },
        };
        const owner = withMcpPublicReadAdmission({
          caller: identity,
          limit: 1,
          redis,
          timing: {
            now: () => now,
            schedule: (callback, delayMs) => {
              expect(delayMs).toBe(15_000);
              schedules += 1;
              scheduled = callback;
              if (schedules === 2) {
                rescheduled.resolve(undefined);
              }
              return () => {
                cancellations += 1;
              };
            },
          },
          run: async () => {
            entered.resolve(undefined);
            await finish.promise;
            return "complete";
          },
        });
        try {
          await entered.promise;
          now = 15_000;
          if (scheduled === undefined) {
            panic("Expected a scheduled renewal");
          }
          scheduled();
          await rescheduled.promise;
          expect(renewals).toBe(1);
          if (leaseKey === undefined || leaseId === undefined) {
            panic("Expected the acquired lease");
          }
          expect(
            Number(
              await client.send("ZSCORE", [
                observedCoordinationKey(leaseKey),
                leaseId,
              ]),
            ),
          ).toBe(storeStart + 45_000);
          expectBusy(
            await withMcpPublicReadAdmission({
              caller: identity,
              redis,
              limit: 1,
              run: async () => undefined,
            }),
          );
        } finally {
          finish.resolve(undefined);
          expect(await owner).toEqual(leased("complete"));
        }
        expect(cancellations).toBe(1);
        expect(schedules).toBe(2);
        expect(
          await withMcpPublicReadAdmission({
            caller: identity,
            redis,
            limit: 1,
            run: async () => "next",
          }),
        ).toEqual(leased("next"));
      });
    });

    test("a lost lease aborts active work and leaves the caller available", async () => {
      await withStore(async (client) => {
        const identity = caller();
        const entered = Promise.withResolvers<undefined>();
        let renew: (() => void) | undefined;
        const owner = withMcpPublicReadAdmission({
          caller: identity,
          limit: 1,
          redis: {
            send: async (...call): Promise<unknown> => {
              const [, args] = call;
              if (args.at(0) === RENEW_SCRIPT) {
                const key = args.at(2);
                if (key === undefined) {
                  panic("Expected the lease key");
                }
                await client.send("DEL", [observedCoordinationKey(key)]);
              }
              return await client.send(...call);
            },
          },
          timing: {
            now: () => 0,
            schedule: (callback) => {
              renew = callback;
              return () => undefined;
            },
          },
          run: async (signal) => {
            const aborted = Promise.withResolvers<undefined>();
            signal.addEventListener("abort", () => aborted.resolve(undefined), {
              once: true,
            });
            entered.resolve(undefined);
            await aborted.promise;
            signal.throwIfAborted();
          },
        });
        await entered.promise;
        if (renew === undefined) {
          panic("Expected a scheduled renewal");
        }
        renew();
        const lost = await owner;
        if (Result.isOk(lost)) {
          panic("Expected lease-loss refusal");
        }
        expect(lost.error).toMatchObject({
          reason: "lease_lost",
          code: "action_admission_lease_lost",
        });
        expect(
          await withMcpPublicReadAdmission({
            caller: identity,
            redis: client,
            limit: 1,
            run: async () => "next",
          }),
        ).toEqual(leased("next"));
      });
    });

    test("a stale unreleased lease is reaped while completed work keeps its result", async () => {
      await withStore(async (client) => {
        const identity = caller();
        let leaseKey: string | undefined;
        let leaseId: string | undefined;
        const offline = new HandlerError({
          status: 503,
          code: "service_unavailable",
          message: "Coordination unavailable",
        });
        const completed = await withMcpPublicReadAdmission({
          caller: identity,
          limit: 1,
          leaseMs: 500,
          redis: {
            send: async (...call): Promise<unknown> => {
              const [, args] = call;
              if (args.at(0) === QUEUED_ACQUIRE_SCRIPT) {
                leaseKey = args.at(2);
                leaseId = args.at(7);
              }
              return args.at(0) === RELEASE_SCRIPT
                ? await Promise.reject(offline)
                : await client.send(...call);
            },
          },
          run: async () => "complete",
        });
        expect(completed).toMatchObject(
          Result.ok({ status: "leased", value: "complete" }),
        );
        expectBusy(
          await withMcpPublicReadAdmission({
            caller: identity,
            redis: client,
            limit: 1,
            run: async () => undefined,
          }),
        );
        if (leaseKey === undefined || leaseId === undefined) {
          panic("Expected the unreleased lease identity");
        }
        await client.send("ZADD", [
          observedCoordinationKey(leaseKey),
          "0",
          leaseId,
        ]);
        expect(
          await withMcpPublicReadAdmission({
            caller: identity,
            redis: client,
            limit: 1,
            run: async () => "next",
          }),
        ).toEqual(leased("next"));
      });
    });
  });
}
