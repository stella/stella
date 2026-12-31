import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";
import * as fc from "fast-check";
import { setImmediate } from "node:timers/promises";

import { assertProperty } from "@stll/property-testing";

import { toSafeId } from "@/api/lib/branded-types";
import {
  ActionAdmissionError,
  actionAdmissionRefusal,
} from "@/api/lib/errors/action-admission-error";
import {
  getPublicReadStatementTimeoutMs,
  runWithPublicReadScope,
} from "@/api/lib/legal-search/public-read-timeout-context";
import {
  createFakePublicReadSlots,
  createManualTiming,
  maxOvertakes,
} from "@/api/tests/helpers/fake-public-read-slots";
import {
  installRecordingAnalytics,
  installRecordingLogger,
} from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  ADMISSION_COMMAND_TIMEOUT_MS,
  QUEUED_ACQUIRE_SCRIPT,
  RELEASE_SCRIPT,
  RENEW_SCRIPT,
} from "./concurrency-lease";
import {
  PUBLIC_READ_RETRY_CAP_MS,
  type PublicReadSlotWait,
  WAITING_READS_PER_SLOT,
  withMcpPublicReadAdmission,
} from "./mcp-public-read-admission";
import { createPublicReadLines } from "./mcp-public-read-lines";

const caller = {
  organizationId: toSafeId<"organization">("private_org"),
  userId: toSafeId<"user">("private_user"),
  clientId: "private_client",
};
const STORE_UNAVAILABLE = {
  severityText: "WARN",
  attributes: {
    "failure.grade": "transient",
    "failure.reason": "limiter_store_unavailable",
  },
};
const COORDINATION_DEFECT = {
  severityText: "ERROR",
  attributes: {
    "failure.grade": "defect",
    "failure.reason": "tagged_failure",
  },
};
const privateFailure = () =>
  new TypeError("private command SELECT secret FROM private_user");

for (const scenario of [
  "connection",
  "command",
  "timeout",
  "invalid_reply",
] as const) {
  test(`public reads proceed with one sanitized degradation record after ${scenario}`, async () => {
    const analytics = installRecordingAnalytics();
    const cleanupObserved = Promise.withResolvers<undefined>();
    const logs = installRecordingLogger(({ message }) => {
      if (message === "mcp.public_read.acquire_cleanup_failed") {
        cleanupObserved.resolve(undefined);
      }
    });
    let reads = 0;
    let releases = 0;
    let readyCalls = 0;
    const cleanupStarted = Promise.withResolvers<undefined>();
    const commands: string[] = [];
    const redis = {
      send: async (_command: string, args: string[]) => {
        const script = args.at(0) ?? panic("Missing admission script");
        commands.push(script);
        if (script === RELEASE_SCRIPT) {
          releases += 1;
          cleanupStarted.resolve(undefined);
          return 1;
        }
        if (scenario === "timeout") {
          return await Promise.withResolvers<unknown>().promise;
        }
        if (scenario === "invalid_reply") {
          return { private_data: "private_user" };
        }
        return await Promise.reject(privateFailure());
      },
    };
    try {
      const result = await withMcpPublicReadAdmission({
        caller,
        ...(scenario === "connection"
          ? {
              redisReady: async () => {
                readyCalls += 1;
                if (readyCalls === 2) {
                  cleanupStarted.resolve(undefined);
                }
                return await Promise.reject(privateFailure());
              },
            }
          : { redis }),
        run: async (signal) =>
          await runWithPublicReadScope(
            { budgetMs: 30_000, signal },
            async () => {
              reads += 1;
              expect(getPublicReadStatementTimeoutMs()).toBe(30_000);
              expect(signal.aborted).toBe(false);
              return "read";
            },
          ),
      });
      await cleanupStarted.promise;
      if (scenario === "connection") {
        await cleanupObserved.promise;
      }
      expect(result).toMatchObject(
        Result.ok({
          status: "degraded",
          degradation: {
            phase: "acquire",
            reason:
              scenario === "invalid_reply" ? "invalid_reply" : "unavailable",
          },
          value: Result.ok("read"),
        }),
      );
      expect(reads).toBe(1);
      expect(readyCalls).toBe(scenario === "connection" ? 2 : 0);
      expect(releases).toBe(scenario === "connection" ? 0 : 1);
      expect(
        commands.filter((script) => script === RELEASE_SCRIPT),
      ).toHaveLength(scenario === "connection" ? 0 : 1);
      expect(commands.filter((script) => script === RENEW_SCRIPT)).toHaveLength(
        0,
      );
      const events = logs.records.filter(
        ({ message }) => message === "mcp.public_read.admission_degraded",
      );
      expect(events).toHaveLength(1);
      const cleanupFailures = logs.records.filter(
        ({ message }) => message === "mcp.public_read.acquire_cleanup_failed",
      );
      expect(cleanupFailures).toHaveLength(scenario === "connection" ? 1 : 0);
      expect(events.at(0)?.attributes).toMatchObject({
        phase: "acquire",
        operation:
          scenario === "invalid_reply" ? "invalid_reply" : "unavailable",
      });
      expect(events.at(0)).toMatchObject(
        scenario === "invalid_reply" ? COORDINATION_DEFECT : STORE_UNAVAILABLE,
      );
      expect(analytics.exceptions()).toHaveLength(
        scenario === "invalid_reply" ? 1 : 0,
      );
      const emitted = JSON.stringify({
        logs: logs.records,
        captures: analytics.exceptions(),
      });
      for (const secret of [
        "private_org",
        "private_user",
        "private_client",
        "SELECT secret",
      ]) {
        expect(emitted).not.toContain(secret);
      }
    } finally {
      analytics.restore();
      logs.restore();
    }
  });
}

for (const cleanupFailure of ["invalid_reply", "command_rejection"] as const) {
  test(`degraded acquire reports one sanitized cleanup ${cleanupFailure}`, async () => {
    const analytics = installRecordingAnalytics();
    const cleanupObserved = Promise.withResolvers<undefined>();
    const logs = installRecordingLogger(({ message }) => {
      if (message === "mcp.public_read.acquire_cleanup_failed") {
        cleanupObserved.resolve(undefined);
      }
    });
    let releaseAttempts = 0;

    try {
      const result = await withMcpPublicReadAdmission({
        caller,
        redis: {
          send: async (_command, args) => {
            const script = args.at(0);
            if (script === QUEUED_ACQUIRE_SCRIPT) {
              return null;
            }
            if (script === RELEASE_SCRIPT) {
              releaseAttempts += 1;
              if (cleanupFailure === "command_rejection") {
                return await Promise.reject(privateFailure());
              }
              return { private_data: "private_user" };
            }
            return panic("Unexpected public-read admission command");
          },
        },
        run: async () => "read",
      });
      await cleanupObserved.promise;

      expect(result).toMatchObject(
        Result.ok({
          status: "degraded",
          degradation: { phase: "acquire", reason: "invalid_reply" },
          value: "read",
        }),
      );
      expect(releaseAttempts).toBe(1);
      const cleanupFailures = logs.records.filter(
        ({ message }) => message === "mcp.public_read.acquire_cleanup_failed",
      );
      expect(cleanupFailures).toHaveLength(1);
      expect(cleanupFailures.at(0)?.attributes).toMatchObject({
        phase: "release",
        operation:
          cleanupFailure === "invalid_reply" ? "invalid_reply" : "unavailable",
      });
      expect(cleanupFailures.at(0)).toMatchObject(
        cleanupFailure === "invalid_reply"
          ? COORDINATION_DEFECT
          : STORE_UNAVAILABLE,
      );
      expect(
        logs.records.filter(
          ({ message }) => message === "mcp.public_read.admission_degraded",
        ),
      ).toHaveLength(1);
      expect(analytics.exceptions()).toHaveLength(
        cleanupFailure === "invalid_reply" ? 2 : 1,
      );
      const emitted = JSON.stringify({
        logs: logs.records,
        captures: analytics.exceptions(),
      });
      for (const secret of [
        "private_org",
        "private_user",
        "private_client",
        "SELECT secret",
      ]) {
        expect(emitted).not.toContain(secret);
      }
    } finally {
      analytics.restore();
      logs.restore();
    }
  });
}

test("acquire cleanup timeout is observed without delaying the read or leaking a rejection", async () => {
  const analytics = installRecordingAnalytics();
  const cleanupObserved = Promise.withResolvers<undefined>();
  const logs = installRecordingLogger(({ message }) => {
    if (message === "mcp.public_read.acquire_cleanup_failed") {
      cleanupObserved.resolve(undefined);
    }
  });
  const cleanupStarted = Promise.withResolvers<undefined>();
  const cleanupCommand = Promise.withResolvers<unknown>();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  const { timing, advance } = createManualTiming();
  try {
    const result = await withMcpPublicReadAdmission({
      caller,
      scheduleTimeout: timing.schedule,
      redis: {
        send: async (_command, args) => {
          if (args.at(0) === QUEUED_ACQUIRE_SCRIPT) {
            return null;
          }
          if (args.at(0) === RELEASE_SCRIPT) {
            cleanupStarted.resolve(undefined);
            return await cleanupCommand.promise;
          }
          return panic("Unexpected public-read admission command");
        },
      },
      run: async () => "read",
    });
    await cleanupStarted.promise;
    expect(result).toMatchObject(
      Result.ok({
        status: "degraded",
        degradation: { phase: "acquire", reason: "invalid_reply" },
        value: "read",
      }),
    );
    expect(
      logs.records.filter(
        ({ message }) => message === "mcp.public_read.acquire_cleanup_failed",
      ),
    ).toHaveLength(0);

    // The cleanup has as long as the attempt it cleans up after.
    await advance(ADMISSION_COMMAND_TIMEOUT_MS - 1);
    expect(
      logs.records.filter(
        ({ message }) => message === "mcp.public_read.acquire_cleanup_failed",
      ),
    ).toHaveLength(0);
    await advance(1);
    await cleanupObserved.promise;
    expect(
      logs.records.filter(
        ({ message }) => message === "mcp.public_read.acquire_cleanup_failed",
      ),
    ).toHaveLength(1);
    expect(logs.records.at(-1)?.attributes).toMatchObject({
      phase: "release",
      operation: "unavailable",
    });
    expect(logs.records.at(-1)).toMatchObject(STORE_UNAVAILABLE);
    expect(analytics.exceptions()).toHaveLength(1);

    cleanupCommand.reject(privateFailure());
    await setImmediate();
    expect(unhandled).toEqual([]);
    const emitted = JSON.stringify({
      logs: logs.records,
      captures: analytics.exceptions(),
    });
    for (const secret of [
      "private_org",
      "private_user",
      "private_client",
      "SELECT secret",
    ]) {
      expect(emitted).not.toContain(secret);
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
    analytics.restore();
    logs.restore();
  }
});

test("reachable caller caps refuse busy reads without degradation", async () => {
  const analytics = installRecordingAnalytics();
  const logs = installRecordingLogger();
  let ran = false;
  try {
    const result = await withMcpPublicReadAdmission({
      caller,
      redis: { send: async () => [0, 1250] },
      run: async () => {
        ran = true;
      },
    });
    expect(result).toMatchObject({
      status: "error",
      error: {
        reason: "busy",
        code: "action_concurrency_busy",
        retryAfterMs: 1250,
      },
    });
    expect(ran).toBe(false);
    expect(logs.records).toEqual([]);
    expect(analytics.exceptions()).toEqual([]);
  } finally {
    analytics.restore();
    logs.restore();
  }
});

for (const scenario of [
  "unavailable",
  "invalid_reply",
  "lease_uncertain",
  "definite_loss",
] as const) {
  test(`renewal ${scenario} has one typed observation and deliberate cancellation`, async () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    const scheduled = Promise.withResolvers<() => void>();
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<undefined>();
    let now = 0;
    let schedules = 0;
    const owner = withMcpPublicReadAdmission({
      caller,
      redis: {
        send: async (_command, args) => {
          const script = args.at(0);
          if (script === QUEUED_ACQUIRE_SCRIPT) {
            return 1;
          }
          if (script === RELEASE_SCRIPT) {
            return scenario === "definite_loss"
              ? 1
              : await Promise.reject(privateFailure());
          }
          if (scenario === "unavailable") {
            return await Promise.reject(privateFailure());
          }
          return scenario === "definite_loss" ? 0 : "private_user";
        },
      },
      timing: {
        now: () => now,
        schedule: (callback) => {
          schedules += 1;
          scheduled.resolve(callback);
          return () => undefined;
        },
      },
      run: async (signal) => {
        entered.resolve(signal);
        await finish.promise;
        signal.throwIfAborted();
        return "complete";
      },
    });
    try {
      const signal = await entered.promise;
      if (scenario === "lease_uncertain") {
        now = 30_000;
      }
      const renew = await scheduled.promise;
      renew();
      // Yield the turn so command settlement and its observation complete.
      await setImmediate();
      expect(signal.aborted).toBe(scenario === "definite_loss");
      expect(schedules).toBe(1);
      finish.resolve(undefined);
      const result = await owner;
      if (scenario === "definite_loss") {
        expect(result).toMatchObject({
          status: "error",
          error: { reason: "lease_lost" },
        });
      } else {
        expect(result).toMatchObject(
          Result.ok({
            status: "degraded",
            degradation: { phase: "renewal", reason: scenario },
            value: "complete",
          }),
        );
      }
      const event =
        scenario === "definite_loss"
          ? "mcp.public_read.lease_lost"
          : "mcp.public_read.admission_degraded";
      const events = logs.records.filter(({ message }) => message === event);
      expect(events).toHaveLength(1);
      expect(events.at(0)).toMatchObject(
        scenario === "unavailable" ? STORE_UNAVAILABLE : COORDINATION_DEFECT,
      );
      expect(analytics.exceptions()).toHaveLength(
        scenario === "unavailable" ? 0 : 1,
      );
      expect(JSON.stringify(logs.records)).not.toContain("private_user");
    } finally {
      finish.resolve(undefined);
      await owner;
      analytics.restore();
      logs.restore();
    }
  });
}

for (const reason of ["unavailable", "invalid_reply"] as const) {
  test(`release ${reason} preserves completed reads and records once`, async () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    try {
      const result = await withMcpPublicReadAdmission({
        caller,
        redis: {
          send: async (_command, args) => {
            if (args.at(0) !== RELEASE_SCRIPT) {
              return 1;
            }
            return reason === "invalid_reply"
              ? null
              : await Promise.reject(privateFailure());
          },
        },
        run: async () => "complete",
      });
      // The answer does not wait for the release to fail.
      expect(result).toEqual(
        Result.ok({ status: "leased", value: "complete" }),
      );
      await setImmediate();
      const events = logs.records.filter(
        ({ message }) => message === "mcp.public_read.admission_degraded",
      );
      expect(events).toHaveLength(1);
      expect(events.at(0)).toMatchObject(
        reason === "unavailable" ? STORE_UNAVAILABLE : COORDINATION_DEFECT,
      );
      expect(analytics.exceptions()).toHaveLength(
        reason === "unavailable" ? 0 : 1,
      );
    } finally {
      analytics.restore();
      logs.restore();
    }
  });
}

test("degraded admission still honors caller cancellation", async () => {
  const analytics = installRecordingAnalytics();
  const logs = installRecordingLogger();
  const controller = new AbortController();
  const reason = new DOMException("Read cancelled", "AbortError");
  let ran = false;
  try {
    const result = await withMcpPublicReadAdmission({
      caller,
      signal: controller.signal,
      redis: {
        send: async () => {
          controller.abort(reason);
          return 1;
        },
      },
      run: async () => {
        ran = true;
      },
    });
    expect(result).toEqual(Result.err(reason));
    expect(ran).toBe(false);
    expect(analytics.exceptions()).toHaveLength(0);
  } finally {
    analytics.restore();
    logs.restore();
  }
});

for (const reason of ["unavailable", "definite_loss"] as const) {
  test(`late renewal ${reason} is recorded after completed work`, async () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    const scheduled = Promise.withResolvers<() => void>();
    const entered = Promise.withResolvers<undefined>();
    const renewing = Promise.withResolvers<undefined>();
    const finishWork = Promise.withResolvers<undefined>();
    const finishRenewal = Promise.withResolvers<unknown>();
    const owner = withMcpPublicReadAdmission({
      caller,
      timing: {
        now: () => 0,
        schedule: (callback) => {
          scheduled.resolve(callback);
          return () => undefined;
        },
      },
      redis: {
        send: async (_command, args) => {
          if (args.at(0) !== RENEW_SCRIPT) {
            return 1;
          }
          renewing.resolve(undefined);
          return await finishRenewal.promise;
        },
      },
      run: async () => {
        entered.resolve(undefined);
        await finishWork.promise;
        return "complete";
      },
    });
    try {
      await entered.promise;
      const renew = await scheduled.promise;
      renew();
      await renewing.promise;
      finishWork.resolve(undefined);
      // Answered while the renewal is still out.
      expect(await owner).toEqual(
        Result.ok({ status: "leased", value: "complete" }),
      );
      if (reason === "unavailable") {
        finishRenewal.reject(privateFailure());
      } else {
        finishRenewal.resolve(0);
      }
      await setImmediate();
      expect(analytics.exceptions()).toHaveLength(
        reason === "unavailable" ? 0 : 1,
      );
      const event =
        reason === "unavailable"
          ? "mcp.public_read.admission_degraded"
          : "mcp.public_read.lease_lost";
      expect(
        logs.records.filter(({ message }) => message === event),
      ).toHaveLength(1);
    } finally {
      finishWork.resolve(undefined);
      finishRenewal.resolve(1);
      await owner;
      analytics.restore();
      logs.restore();
    }
  });
}

const leasedReads =
  "two processes run every granted read immediately across delays, aborts and releases";

describe("a read that finds no free slot", () => {
  const LIMIT = 4;
  const WAIT_MS = 2500;
  const POLL_MS = 100;

  type ReadOptions = {
    /** How long the read runs; without it, until `finish`. */
    readMs?: number;
    delay?: number;
    wait?: PublicReadSlotWait;
    limit?: number;
    signal?: AbortSignal;
    processLines?: ReturnType<typeof createPublicReadLines>;
    clientId?: string;
    timing?: ReturnType<typeof createManualTiming>["timing"];
  };

  const setup = (check?: (leased: number, running: number) => void) => {
    const clock = createManualTiming(() => {
      check?.(slots.leased(), running);
    });
    const lines = createPublicReadLines();
    const slots = createFakePublicReadSlots(clock.timing.now);
    const started: number[] = [];
    let running = 0;
    let mostRunning = 0;
    let arrivals = 0;
    const read = ({
      readMs,
      delay = 0,
      wait = { type: "bounded", maxMs: WAIT_MS },
      limit = LIMIT,
      signal,
      processLines = lines,
      clientId = caller.clientId,
      timing = clock.timing,
    }: ReadOptions = {}) => {
      const id = arrivals++;
      const arrivedAt = clock.timing.now();
      const finished = Promise.withResolvers<undefined>();
      const state: { waitedMs?: number; answeredAfterMs?: number } = {};
      const outcome = withMcpPublicReadAdmission({
        caller: { ...caller, clientId },
        limit,
        wait,
        timing,
        lines: processLines,
        // The middle of the spread: every poll comes after `POLL_MS`.
        random: () => 0.5,
        redis: delay
          ? {
              send: async (command, args) => {
                if (args.at(0) === QUEUED_ACQUIRE_SCRIPT) {
                  await new Promise<void>((resolve) => {
                    timing.schedule(resolve, delay);
                  });
                }
                return await slots.redis.send(command, args);
              },
            }
          : slots.redis,
        scheduleTimeout: clock.timing.schedule,
        ...(signal === undefined ? {} : { signal }),
        onWaited: (waitedMs) => {
          state.waitedMs = waitedMs;
        },
        run: async () => {
          started.push(id);
          running += 1;
          mostRunning = Math.max(mostRunning, running);
          if (readMs !== undefined) {
            clock.timing.schedule(() => {
              finished.resolve(undefined);
            }, readMs);
          }
          await finished.promise;
          running -= 1;
          return id;
        },
      }).then((result) => {
        state.answeredAfterMs = clock.timing.now() - arrivedAt;
        return result;
      });
      return {
        id,
        state,
        outcome,
        finish: () => {
          finished.resolve(undefined);
        },
      };
    };
    return {
      ...clock,
      lines,
      slots,
      read,
      started,
      mostRunning: () => mostRunning,
    };
  };

  const busy = {
    status: "error",
    error: { reason: "busy", code: "action_concurrency_busy" },
  };

  test("100 short calls tolerate 110 ms acquisitions without leaving slots idle", async () => {
    const { read, advance, started, mostRunning } = setup();
    const calls = Array.from({ length: 100 }, () =>
      read({ wait: { type: "bounded", maxMs: 10_000 }, delay: 110, readMs: 1 }),
    );
    await advance(110);
    expect(started).toHaveLength(LIMIT);
    await advance(10_090);
    expect(started).toHaveLength(calls.length);
    expect(maxOvertakes(started)).toBeLessThan(LIMIT);
    expect(mostRunning()).toBe(4);
    expect(
      (
        await Promise.all(calls.map(async ({ outcome }) => await outcome))
      ).every(Result.isOk),
    ).toBe(true);
  });

  test("five full lines leave the sixth caller's free slots available", async () => {
    const { read, advance, started } = setup();
    const fill = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        read({ clientId: String(i % 5), readMs: 90 }),
      );
    const holders = fill(20);
    await advance(0);
    const full = fill(500);
    await advance(0);
    const fresh = Array.from({ length: LIMIT }, () => read({ readMs: 1 }));
    const extra = read({ readMs: 1 });
    await advance(1);
    const immediate = fresh.every(({ id }) => started.includes(id));
    await advance(3000);
    expect(immediate).toBe(true);
    expect(await extra.outcome).toMatchObject(busy);
    expect(started).toHaveLength(holders.length + full.length + LIMIT);
  });

  test(leasedReads, async () => {
    await assertProperty(
      leasedReads,
      fc.property(
        fc.array(
          fc.record({
            remote: fc.boolean(),
            delay: fc.integer({ min: 0, max: 80 }),
            work: fc.integer({ min: 1, max: 300 }),
            abortAt: fc.option(fc.integer({ min: 0, max: 1000 })),
          }),
          { minLength: 5, maxLength: 24 },
        ),
        async (plan) => {
          const { read, slots, advance, timing, mostRunning } = setup(
            (leased, running) => {
              expect(leased).toBe(running);
            },
          );
          const peer = createPublicReadLines();
          // Three remote holders leave one slot for the reversed local pair.
          const calls = plan.map(({ remote, delay, work, abortAt }, i) => {
            const controller = new AbortController();
            if (abortAt !== null) {
              timing.schedule(() => controller.abort(), abortAt);
            }
            const pairDelay = i === 3 ? delay + 1 : 0;
            return read({
              ...(i < 3 || (i >= 5 && remote) ? { processLines: peer } : {}),
              delay: i < 5 ? pairDelay : delay,
              signal: controller.signal,
              readMs: work,
            });
          });
          await advance(WAIT_MS + 300);
          expect(
            calls.every(({ state }) => state.answeredAfterMs !== undefined),
          ).toBe(true);
          await Promise.all(calls.map(async ({ outcome }) => await outcome));
          expect(mostRunning()).toBeLessThanOrEqual(LIMIT);
          expect(slots.leased()).toBe(0);
          expect(slots.waiting()).toBe(0);
        },
      ),
      { numRuns: 30 },
    );
  });

  test("the younger read uses the last slot when it reaches the store first", async () => {
    const { read, slots, advance, started } = setup();
    const processLines = createPublicReadLines();
    const holders = Array.from({ length: LIMIT - 1 }, () =>
      read({ processLines, readMs: WAIT_MS }),
    );
    await advance(0);
    const older = read({ readMs: 1, delay: 1 });
    const younger = read({ readMs: POLL_MS });
    await advance(1);
    expect(started).toHaveLength(holders.length + 1);
    expect(started.at(-1)).toBe(younger.id);
    await advance(POLL_MS + 1);
    expect(started.at(-1)).toBe(older.id);
    await advance(WAIT_MS);
    expect(slots.leased()).toBe(0);
  });

  test("zero wait refuses immediately behind a polling read", async () => {
    const { read, advance, slots } = setup();
    const processLines = createPublicReadLines();
    for (let i = 0; i < LIMIT; i++) {
      read({ processLines, readMs: POLL_MS });
    }
    await advance(0);
    read({ readMs: 1 });
    await advance(0);
    expect(slots.waiting()).toBe(1);
    const immediate = read({ wait: { type: "bounded", maxMs: 0 } });
    await advance(0);
    expect(immediate.state.answeredAfterMs).toBe(0);
    expect(await immediate.outcome).toMatchObject(busy);
    await advance(WAIT_MS);
  });

  test("drain answers waiters immediately and lets running reads finish", async () => {
    const { read, lines, advance, started } = setup();
    const holder = read({ limit: 1 });
    await advance(0);
    const queued = read({ limit: 1 });
    lines.drain.abort();
    await advance(0);
    for (const call of [queued, read()]) {
      const result = await call.outcome;
      expect(result).toMatchObject(busy);
      if (Result.isError(result) && ActionAdmissionError.is(result.error)) {
        expect(actionAdmissionRefusal(result.error)).toMatchObject({
          retryable: true,
          message: "Too many searches are waiting right now.",
          hint: `Try again after ${PUBLIC_READ_RETRY_CAP_MS} ms.`,
        });
      }
    }
    holder.finish();
    expect(Result.isOk(await holder.outcome)).toBe(true);
    expect(started).toEqual([holder.id]);
  });

  test("ten reads sent together all answer, four at a time", async () => {
    const { read, advance, slots, started, mostRunning } = setup();
    const reads = Array.from({ length: 10 }, () => read({ readMs: 300 }));
    await advance(WAIT_MS);
    const outcomes = await Promise.all(
      reads.map(async ({ outcome }) => await outcome),
    );

    expect(outcomes).toEqual(
      reads.map(({ id }) => Result.ok({ status: "leased", value: id })),
    );
    expect(mostRunning()).toBe(LIMIT);
    expect(maxOvertakes(started)).toBeLessThan(LIMIT);
    const waits = reads.map(({ state }) => state.waitedMs ?? panic("No wait"));
    expect(waits.slice(0, LIMIT)).toEqual([0, 0, 0, 0]);
    expect(Math.min(...waits.slice(LIMIT))).toBeGreaterThanOrEqual(300);
    expect(Math.max(...waits)).toBe(600);
    expect(slots.leased()).toBe(0);
    expect(slots.waiting()).toBe(0);
  });

  test("the wait ends at its bound with the refusal an unwaited read gets", async () => {
    const { read, advance, slots, started } = setup();
    const holder = read({ limit: 1 });
    await advance(0);
    const unwaited = read({ limit: 1, wait: { type: "none" } });
    await advance(0);
    expect(await unwaited.outcome).toMatchObject(busy);
    expect(unwaited.state).toEqual({ waitedMs: 0, answeredAfterMs: 0 });

    const waiting = read({ limit: 1 });
    await advance(WAIT_MS - 1);
    expect(waiting.state).toEqual({});
    expect(slots.waiting()).toBe(0);
    await advance(1);
    const refused = await waiting.outcome;
    expect(refused).toMatchObject(busy);
    expect(Result.isError(refused) ? refused.error : undefined).toHaveProperty(
      "retryAfterMs",
      expect.any(Number),
    );
    expect(waiting.state).toEqual({
      waitedMs: WAIT_MS,
      answeredAfterMs: WAIT_MS,
    });
    expect(slots.waiting()).toBe(0);
    expect(started).toEqual([holder.id]);
    holder.finish();
    await holder.outcome;
  });

  test("a refused read is told when a slot may free, not when the held lease expires", async () => {
    const { read, advance } = setup();
    const holder = read({ limit: 1 });
    // Renewals keep the holder's lease about 30 s ahead the whole time it reads.
    await advance(10_000);
    const retryAfterOf = async ({ outcome }: ReturnType<typeof read>) => {
      const refused = await outcome;
      return Result.isError(refused) && ActionAdmissionError.is(refused.error)
        ? refused.error.retryAfterMs
        : panic("Expected a busy refusal");
    };
    const unwaited = read({ limit: 1, wait: { type: "none" } });
    await advance(0);
    const waiting = read({ limit: 1 });
    await advance(WAIT_MS);
    for (const refused of [unwaited, waiting]) {
      expect(await retryAfterOf(refused)).toBe(PUBLIC_READ_RETRY_CAP_MS);
    }
    // A read that has just waited is not told to come back sooner.
    expect(PUBLIC_READ_RETRY_CAP_MS).toBeGreaterThan(WAIT_MS);
    holder.finish();
    await holder.outcome;
  });

  test("a read behind a full line is refused at once", async () => {
    const { read, advance, slots } = setup();
    const holders = Array.from({ length: LIMIT }, () => read());
    await advance(0);
    const line = Array.from({ length: LIMIT * WAITING_READS_PER_SLOT }, () =>
      read(),
    );
    await advance(0);
    expect(slots.waiting()).toBe(0);

    const beyond = read();
    await advance(0);
    expect(await beyond.outcome).toMatchObject(busy);
    expect(beyond.state).toEqual({ waitedMs: 0, answeredAfterMs: 0 });
    expect(slots.waiting()).toBe(0);

    for (const { finish } of [...holders, ...line]) {
      finish();
    }
    await advance(WAIT_MS);
    await Promise.all(
      [...holders, ...line].map(async ({ outcome }) => await outcome),
    );
  });

  test("a cancelled waiter frees its place and never runs", async () => {
    const { read, advance, slots, started } = setup();
    const holder = read({ limit: 1 });
    const controller = new AbortController();
    const cancelled = read({ limit: 1, signal: controller.signal });
    const next = read({ limit: 1 });
    await advance(POLL_MS);
    expect(slots.waiting()).toBe(0);

    controller.abort();
    // No time passes: the place goes with the caller, not with the next poll.
    await advance(0);
    expect(await cancelled.outcome).toEqual(
      Result.err(controller.signal.reason),
    );
    expect(slots.waiting()).toBe(0);

    holder.finish();
    next.finish();
    await advance(POLL_MS);
    expect(await next.outcome).toMatchObject({ status: "ok" });
    expect(started).toEqual([holder.id, next.id]);
    await holder.outcome;
  });

  test("a steady stream of later reads does not pass a waiting one", async () => {
    const { read, advance, slots, started, mostRunning } = setup();
    const reads = [read({ limit: 1 })];
    await advance(0);
    reads.push(read({ limit: 1 }));
    for (let round = 0; round < 8; round += 1) {
      reads[round]?.finish();
      await advance(0);
      expect(slots.leased()).toBe(1);
      reads.push(read({ limit: 1 }));
      await advance(POLL_MS);
      expect(started).toEqual(reads.slice(0, round + 2).map(({ id }) => id));
    }
    expect(mostRunning()).toBe(1);
    for (const { finish } of reads) {
      finish();
    }
    await advance(WAIT_MS);
    await Promise.all(reads.map(async ({ outcome }) => await outcome));
  });

  test("a waiter that stops asking holds the line up only until its place lapses", async () => {
    const { read, advance, timing } = setup();
    const holder = read({ limit: 1, processLines: createPublicReadLines() });
    await advance(0);
    // Its process is gone: nothing asks again and nothing cleans up.
    const gone = new AbortController();
    const lost = read({
      limit: 1,
      signal: gone.signal,
      processLines: createPublicReadLines(),
      timing: { now: timing.now, schedule: () => () => undefined },
    });
    await advance(0);
    const next = read({ limit: 1, readMs: 10 });
    holder.finish();
    await advance(900);
    expect(next.state).toEqual({});
    await advance(200);
    expect(await next.outcome).toMatchObject({ status: "ok" });
    gone.abort();
    await lost.outcome;
    await holder.outcome;
  });

  test("a store lost during the wait lets the read run, as a lost store does without one", async () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    try {
      const { read, advance, slots } = setup();
      const holder = read({ limit: 1, processLines: createPublicReadLines() });
      await advance(0);
      const waiting = read({ limit: 1, readMs: 10 });
      await advance(2 * POLL_MS);
      slots.setAvailable(false);
      await advance(POLL_MS + 10);
      expect(await waiting.outcome).toEqual(
        Result.ok({
          status: "degraded",
          degradation: { phase: "acquire", reason: "unavailable" },
          value: waiting.id,
        }),
      );
      expect(waiting.state.waitedMs).toBe(3 * POLL_MS);
      slots.setAvailable(true);
      holder.finish();
      await holder.outcome;
    } finally {
      analytics.restore();
      logs.restore();
    }
  });

  test("a reply still out at the deadline does not hold the answer", async () => {
    const { read, advance, slots, started } = setup();
    const holder = read({ limit: 1, processLines: createPublicReadLines() });
    await advance(0);
    const waiting = read({ limit: 1 });
    await advance(WAIT_MS - POLL_MS - 1);
    const asked = slots.attempts();
    const release = slots.holdReplies();
    await advance(POLL_MS);
    expect(waiting.state).toEqual({});
    await advance(1);
    // Answered by now, not once the store or its timeout lets go.
    expect(waiting.state).toEqual({
      waitedMs: WAIT_MS,
      answeredAfterMs: WAIT_MS,
    });
    expect(await waiting.outcome).toMatchObject(busy);
    release();
    await advance(10 * POLL_MS);
    // The one attempt that was out, and none after the deadline.
    expect(slots.attempts()).toBe(asked + 1);
    expect(slots.waiting()).toBe(0);
    expect(started).toEqual([holder.id]);
    holder.finish();
    await holder.outcome;
  });

  test("a slot granted past the deadline is given back, and its read stays refused", async () => {
    const { read, advance, slots, started } = setup();
    const holder = read({ limit: 1, processLines: createPublicReadLines() });
    await advance(0);
    const waiting = read({ limit: 1 });
    await advance(WAIT_MS - POLL_MS - 1);
    holder.finish();
    await holder.outcome;
    const release = slots.holdReplies();
    await advance(POLL_MS);
    // The store has granted the slot; its reply is still out.
    expect(slots.leased()).toBe(1);
    await advance(1);
    expect(waiting.state.answeredAfterMs).toBe(WAIT_MS);
    expect(await waiting.outcome).toMatchObject(busy);
    release();
    await advance(0);
    expect(slots.leased()).toBe(0);
    expect(slots.waiting()).toBe(0);
    expect(started).toEqual([holder.id]);
  });

  test("an attempt that reaches the store after the answer leaves nothing behind", async () => {
    const { read, advance, slots, started } = setup();
    const holder = read({ limit: 1, processLines: createPublicReadLines() });
    await advance(0);
    const waiting = read({ limit: 1 });
    await advance(WAIT_MS - POLL_MS - 1);
    holder.finish();
    await holder.outcome;
    const release = slots.holdAttempts();
    await advance(POLL_MS + 1);
    expect(await waiting.outcome).toMatchObject(busy);
    release();
    await advance(0);
    expect(slots.leased()).toBe(0);
    expect(slots.waiting()).toBe(0);
    expect(started).toEqual([holder.id]);
  });

  test("a late deadline timer does not make the wait longer", async () => {
    const { read, advance, slots, started, timing } = setup();
    const holder = read({ limit: 1, processLines: createPublicReadLines() });
    await advance(0);
    const waiting = read({
      limit: 1,
      timing: {
        now: timing.now,
        schedule: (run, delayMs) =>
          timing.schedule(run, delayMs === WAIT_MS ? 2 * WAIT_MS : delayMs),
      },
    });
    await advance(WAIT_MS - POLL_MS - 1);
    holder.finish();
    await holder.outcome;
    const release = slots.holdReplies();
    await advance(POLL_MS + 10);
    release();
    await advance(0);
    expect(await waiting.outcome).toMatchObject(busy);
    expect(slots.leased()).toBe(0);
    expect(started).toEqual([holder.id]);
  });

  test.each(["granted", "waiting"] as const)(
    "a first reply out at the deadline (%s) ends the wait there",
    async (reply) => {
      const { read, advance, slots, started } = setup();
      const holder =
        reply === "waiting"
          ? read({ limit: 1, processLines: createPublicReadLines() })
          : null;
      await advance(0);
      const release = slots.holdReplies();
      const first = read({ limit: 1, wait: { type: "bounded", maxMs: 50 } });
      await advance(49);
      expect(first.state).toEqual({});
      await advance(1);
      expect(first.state).toEqual({ waitedMs: 50, answeredAfterMs: 50 });
      const refused = await first.outcome;
      expect(refused).toMatchObject(busy);
      expect(
        Result.isError(refused) ? refused.error : undefined,
      ).toHaveProperty("retryAfterMs", expect.any(Number));
      const asked = slots.attempts();
      expect(slots.leased()).toBe(1);
      release();
      await advance(10 * POLL_MS);
      expect(slots.attempts()).toBe(asked);
      expect(slots.leased()).toBe(holder === null ? 0 : 1);
      expect(slots.waiting()).toBe(0);
      expect(started).toEqual(holder === null ? [] : [holder.id]);
      holder?.finish();
      await holder?.outcome;
    },
  );

  test("a first attempt ends with its caller", async () => {
    const { read, advance, slots } = setup();
    const release = slots.holdReplies();
    const controller = new AbortController();
    const work = read({
      limit: 1,
      wait: { type: "bounded", maxMs: 4 * WAIT_MS },
      signal: controller.signal,
    });
    await advance(10);
    controller.abort();
    await advance(0);
    expect(await work.outcome).toEqual(Result.err(controller.signal.reason));
    release();
    await advance(0);
    expect(slots.leased()).toBe(0);
  });

  test("without a wait the only attempt has the store command's own time", async () => {
    const { read, advance, slots } = setup();
    for (const wait of [
      { type: "none" },
      { type: "bounded", maxMs: 0 },
    ] as const) {
      const release = slots.holdReplies();
      const only = read({ limit: 1, wait });
      await advance(ADMISSION_COMMAND_TIMEOUT_MS - 1);
      release();
      only.finish();
      await advance(0);
      expect(await only.outcome).toEqual(
        Result.ok({ status: "leased", value: only.id }),
      );
      expect(only.state.waitedMs).toBe(0);
    }
  });

  test("a slot granted after the cleanup is given back", async () => {
    const analytics = installRecordingAnalytics();
    const logs = installRecordingLogger();
    try {
      const { read, advance, slots } = setup();
      const release = slots.holdAttempts();
      const unleased = read({ limit: 1, wait: { type: "none" } });
      await advance(ADMISSION_COMMAND_TIMEOUT_MS);
      // The store has not seen the attempt, so the cleanup found nothing.
      expect(slots.attempts()).toBe(0);
      unleased.finish();
      expect(await unleased.outcome).toMatchObject({
        value: { status: "degraded" },
      });
      release();
      await advance(0);
      expect(slots.attempts()).toBe(1);
      expect(slots.leased()).toBe(0);
    } finally {
      analytics.restore();
      logs.restore();
    }
  });

  test("a slow release does not hold the answer", async () => {
    const { read, advance, slots } = setup();
    const holder = read({ limit: 1 });
    await advance(0);
    const release = slots.holdReplies();
    holder.finish();
    await advance(0);
    expect(holder.state.answeredAfterMs).toBe(0);
    expect(await holder.outcome).toEqual(
      Result.ok({ status: "leased", value: holder.id }),
    );
    release();
    await advance(0);
    expect(slots.leased()).toBe(0);
  });

  test("the store, not the caller's clock or id, decides who came first", async () => {
    let made = 0;
    // Each new id sorts before all earlier ones, as from a host whose clock
    // runs behind.
    const ids = spyOn(Bun, "randomUUIDv7").mockImplementation(
      asTestRaw<typeof Bun.randomUUIDv7>(() => `${String(999 - made++)}-lease`),
    );
    try {
      const { read, advance, started } = setup();
      const reads = Array.from({ length: 5 }, () =>
        read({ limit: 1, readMs: 50 }),
      );
      await advance(WAIT_MS);
      await Promise.all(reads.map(async ({ outcome }) => await outcome));
      expect(made).toBe(5);
      expect(maxOvertakes(started)).toBeLessThan(LIMIT);
    } finally {
      ids.mockRestore();
    }
  });

  test("a read already cancelled does not reach the store", async () => {
    const { read, slots, started } = setup();
    const reason = new DOMException("Caller left", "AbortError");
    for (const wait of [
      { type: "none" },
      { type: "bounded", maxMs: WAIT_MS },
    ] as const) {
      const cancelled = read({ wait, signal: AbortSignal.abort(reason) });
      expect(await cancelled.outcome).toEqual(Result.err(reason));
    }
    expect(slots.attempts()).toBe(0);
    expect(started).toEqual([]);
  });
});
