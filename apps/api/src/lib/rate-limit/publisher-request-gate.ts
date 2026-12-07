// parser-output-unchanged: The HUDOC timeout label only identifies gate reservation failures.
// parser-output-unchanged: Polish VAT and KRS reserve new source-specific request slots. Existing case-law adapters keep their request budgets and parse the same payloads.
// parser-output-unchanged: extracted pure adapter runtime, PL, and AT-RIS modules into @stll/case-law-adapters; parsed output is unchanged.
// parser-output-unchanged: pure helper and publisher-gate hook imports moved to @stll/case-law-ingestion-core; parser output unchanged.
// parser-output-unchanged: the cz-isir adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the Finanční správa and Ministry of the Interior gate reservations are new; existing gates and parsed output are unchanged.
// parser-output-unchanged: the cz-ns-sbirka adapter entry is new; existing adapters read only their own keys, so their parsed output is unchanged.
// parser-output-unchanged: the TJDFT gate reservation is new; existing gates and parsed output are unchanged.
// parser-output-unchanged: the TST gate reservation is new; existing gates and parsed output are unchanged.
// parser-output-unchanged: gate reservation timeouts carry a static label per gate; parsed response output is unchanged.
// parser-output-unchanged: typed pacing availability and reply validation affect request scheduling only; parsed response values and persisted records are unchanged.
// parser-output-unchanged: request scheduling and scoped fixture dependencies only; parsed response output is unchanged.
// parser-output-unchanged: checked coordination clients and bounded immediate gate checks; response parsing and stored output are unchanged.
// parser-output-unchanged: isolate default test gate state through a lightweight runner signal; production requests and parsed output are unchanged.
// parser-output-unchanged: the Companies House gate label applies only to its own request scheduling.
// parser-output-unchanged: the GLEIF and FDIC gate labels apply only to their own request scheduling.
import { panic, Result, TaggedError } from "better-result";
import { AsyncLocalStorage } from "node:async_hooks";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { LIMITER_STORE_UNAVAILABLE } from "@stll/api-contract/action-admission";
import {
  advancePublisherGateFixtureGeneration,
  publisherGateFixtureGeneration,
} from "@stll/case-law-adapters/publisher-gate-fixture-state";
import type { PublisherGateId } from "@stll/case-law-ingestion-core/publisher-gates";
import {
  abortableSleep,
  type PublisherGateClient,
  PublisherPacingStopped,
  type PublisherRequestGateConfig,
  type PublisherRequestGateDependencies,
  registerPublisherRequestGate,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { publisherGateKeys } from "@stll/redis-config/keys";
import { Temporal } from "@stll/time";

import type * as RedisClientModule from "@/api/lib/admission-redis";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { LimiterStoreUnavailableError } from "@/api/lib/rate-limit/store-unavailable";
import { isUnknownArray } from "@/api/lib/type-guards";
import { withTimeout } from "@/api/lib/with-timeout";
import { isLocalDevOpen, isLocalTestRun } from "@/api/runtime-mode";

const PUBLISHER_GATE_COMMAND_TIMEOUT_MS = 5000;
const PUBLISHER_GATE_TIMEOUT_LABEL = {
  "gb-companies-house": "gb-companies-house publisher gate reservation",
  gleif: "gleif publisher gate reservation",
  "us-fdic": "us-fdic publisher gate reservation",
  "uoou-cz": "uoou-cz publisher gate reservation",
  "uohs-cz": "uohs-cz publisher gate reservation",
  "edpb-eu": "edpb-eu publisher gate reservation",
  "commission-eu": "commission-eu publisher gate reservation",
  "nalus-usoud": "nalus-usoud publisher gate reservation",
  "ris-bka": "ris-bka publisher gate reservation",
  "findok-bmf": "findok-bmf publisher gate reservation",
  "sn-pl": "sn-pl publisher gate reservation",
  "uzp-pl": "uzp-pl publisher gate reservation",
  "trybunal-pl": "trybunal-pl publisher gate reservation",
  "ms-gov-pl": "ms-gov-pl publisher gate reservation",
  "wl2-mf-pl": "Polish VAT register request budget",
  "krs-pl": "Polish KRS enrichment request budget",
  "nsoud-cz": "nsoud-cz publisher gate reservation",
  "nssoud-cz": "nssoud-cz publisher gate reservation",
  "justice-cz": "justice-cz publisher gate reservation",
  "justice-sk": "justice-sk publisher gate reservation",
  "nsud-sk": "nsud-sk publisher gate reservation",
  "nssud-sk": "nssud-sk publisher gate reservation",
  "usoud-cz": "usoud-cz publisher gate reservation",
  "ustavnysud-sk": "ustavnysud-sk publisher gate reservation",
  "saos-pl": "saos-pl publisher gate reservation",
  "huggingface-datasets": "huggingface-datasets publisher gate reservation",
  "uodo-gov-pl": "uodo-gov-pl publisher gate reservation",
  "uokik-gov-pl": "uokik-gov-pl publisher gate reservation",
  "birosag-hu": "birosag-hu publisher gate reservation",
  "eureka-mf": "eureka-mf publisher gate reservation",
  "cellar-eu": "cellar-eu publisher gate reservation",
  "hudoc-echr": "hudoc-echr publisher gate reservation",
  "bfdi-de": "bfdi-de publisher gate reservation",
  "fcl-uk": "fcl-uk publisher gate reservation",
  "tjdft-jus-br": "tjdft-jus-br publisher gate reservation",
  "nsoud-sbirka-cz": "nsoud-sbirka-cz publisher gate reservation",
  "isir-justice-cz": "isir-justice-cz publisher gate reservation",
  "tst-jus-br": "tst-jus-br publisher gate reservation",
  "suip-cz": "suip-cz publisher gate reservation",
  "uoou-sk": "uoou-sk publisher gate reservation",
  "financnisprava-cz": "financnisprava-cz publisher gate reservation",
  "mv-cz": "mv-cz publisher gate reservation",
} as const satisfies Record<PublisherGateId, string>;

// A delayed sleeper can miss its reserved time. Track actual admissions on
// the same Redis clock so two overdue sleepers cannot send together.
const DISPATCH_SLOT_SCRIPT = `
local function lastDispatch(now)
  local value = KEYS[3] and redis.call("GET", KEYS[3])
  if not value then return now, nil end
  local at, nextAt = string.match(value, "^(%d+):(%d+)$")
  return tonumber(nextAt) or tonumber(value) or now, tonumber(at)
end
local function markDispatch(now, interval)
  if KEYS[3] then
    redis.call("PSETEX", KEYS[3], interval, tostring(now) .. ":" .. tostring(now + interval))
  end
end
`;

const TRY_RESERVE_SLOT_SCRIPT = `
${DISPATCH_SLOT_SCRIPT}
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local reserved = tonumber(redis.call("GET", KEYS[1])) or now
local cooldown = KEYS[2] and tonumber(redis.call("GET", KEYS[2])) or now
local dispatchAt = lastDispatch(now)
if math.max(reserved, cooldown, dispatchAt) > now then return 0 end
local interval = tonumber(ARGV[1])
redis.call("PSETEX", KEYS[1], interval * 2, tostring(now + interval))
markDispatch(now, interval)
return 1
`;

const RESERVE_SLOT_SCRIPT = `
${DISPATCH_SLOT_SCRIPT}
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local reserved = tonumber(redis.call("GET", KEYS[1])) or now
local cooldown = KEYS[2] and tonumber(redis.call("GET", KEYS[2])) or now
local dispatchAt, lastAdmittedAt = lastDispatch(now)
local interval = tonumber(ARGV[1])
local bookedAt = tonumber(ARGV[2])
if bookedAt and cooldown <= math.max(now, bookedAt) then
  local eligibleAt = math.max(bookedAt, dispatchAt)
  if eligibleAt <= now then
    markDispatch(now, interval)
    return 0
  end
  if not lastAdmittedAt or lastAdmittedAt < bookedAt then
    return {eligibleAt - now, bookedAt}
  end
end
local slot = math.max(now, reserved, cooldown, dispatchAt)
local next = slot + interval
redis.call("PSETEX", KEYS[1], next - now + interval, tostring(next))
if slot == now then markDispatch(now, interval) end
if KEYS[3] and slot > now then return {slot - now, slot} end
return slot - now
`;

// Redis time makes cooldowns comparable across workers with different clocks.
const COOLDOWN_SCRIPT = `
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local untilAt = math.max(tonumber(redis.call("GET", KEYS[1])) or now, now + tonumber(ARGV[1]))
if untilAt > now then
  redis.call("PSETEX", KEYS[1], untilAt - now, tostring(untilAt))
end
return untilAt
`;

// Deadline and expiry are evaluated on the same Redis TIME clock as reservations.
const READ_COOLDOWN_SCRIPT = `
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local untilAt = tonumber(redis.call("GET", KEYS[1])) or now
return untilAt > now and untilAt or 0
`;

export { publisherGateKeys };

const fixtureDependencies =
  new AsyncLocalStorage<PublisherRequestGateDependencies>();

/** Invalidate default local gate state without replacing captured singleton slots. */
export const resetPublisherGateFixtures = () => {
  if (!isLocalTestRun()) {
    panic("Publisher gate fixtures require a local test run");
  }
  advancePublisherGateFixtureGeneration();
};

/** Exercise the actual shared and run-scoped gates without opening Redis. */
export const withPublisherGateFixture = async <T>(
  dependencies: PublisherRequestGateDependencies,
  operation: () => Promise<T>,
): Promise<T> => {
  if (!isLocalTestRun()) {
    panic("Publisher gate fixtures require a local test run");
  }
  return await fixtureDependencies.run(dependencies, operation);
};

export { abortableSleep } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";

let redisClientModulePromise: Promise<typeof RedisClientModule> | undefined;
const loadRedisClient = async () => {
  redisClientModulePromise ??= import("@/api/lib/admission-redis");
  return await redisClientModulePromise;
};

/**
 * The gate's client over a Valkey script sender. The gate contract names its
 * command as a string; the gate sends only its pacing script, so nothing else
 * reaches the connection.
 */
export const publisherGateClient = (
  sendScript: (command: "EVAL", args: string[]) => Promise<unknown>,
): { send: (command: string, args: string[]) => Promise<unknown> } => ({
  send: async (command: string, args: string[]) =>
    command === "EVAL"
      ? await sendScript(command, args)
      : panic(`The publisher gate sends only EVAL, not ${command}`),
});

let deployedStore:
  ReturnType<typeof RedisClientModule.createAdmissionRedis> | undefined;
export const deployedPublisherGateClient = async () => {
  const { createAdmissionRedis } = await loadRedisClient();
  deployedStore ??= createAdmissionRedis();
  const connection = await deployedStore.ready();
  if (connection.status === "error") {
    return await Promise.reject(connection.error);
  }
  return publisherGateClient(async (command, args) => {
    const reply = await connection.value.send(command, args);
    if (reply.status === "error") {
      return await Promise.reject(reply.error);
    }
    return reply.value;
  });
};

const defaultDependencies = (
  intervalMs: number,
  cooldown: PublisherRequestGateConfig["cooldown"],
): PublisherRequestGateDependencies => {
  let generation = publisherGateFixtureGeneration();
  let localNextRequestAt = 0;
  let localCooldownUntil = 0;
  let localNextDispatchAt = 0;
  let localLastAdmittedAt: number | undefined;
  let localClockFloor = 0;
  const localRedis: PublisherGateClient = {
    send: (_command, args) => {
      if (generation !== publisherGateFixtureGeneration()) {
        generation = publisherGateFixtureGeneration();
        localNextRequestAt = 0;
        localCooldownUntil = 0;
        localNextDispatchAt = 0;
        localLastAdmittedAt = undefined;
        localClockFloor = 0;
      }
      const now = Math.max(
        Temporal.Now.instant().epochMilliseconds,
        localClockFloor,
      );
      if (args[0] === READ_COOLDOWN_SCRIPT) {
        return localCooldownUntil > now ? localCooldownUntil : 0;
      }
      if (args[0] === COOLDOWN_SCRIPT) {
        const durationMs = parseDecimalToken(args.at(3) ?? "", { min: 0 });
        if (durationMs.isErr()) {
          return panic("Invalid local publisher cooldown duration");
        }
        localCooldownUntil = Math.max(
          localCooldownUntil,
          now + durationMs.value,
        );
        return localCooldownUntil;
      }
      const nextAdmission =
        cooldown === "shared"
          ? Math.max(localCooldownUntil, localNextDispatchAt)
          : now;
      const slot = Math.max(now, localNextRequestAt, nextAdmission);
      const markDispatch = () => {
        if (cooldown === "shared") {
          localLastAdmittedAt = now;
          localNextDispatchAt = now + intervalMs;
        }
      };
      if (args[0] === TRY_RESERVE_SLOT_SCRIPT) {
        if (slot > now) {
          return 0;
        }
        localNextRequestAt = now + intervalMs;
        markDispatch();
        return 1;
      }
      const bookedAt =
        cooldown === "shared" && args.length === 7
          ? parseDecimalToken(args.at(6) ?? "", { min: 0 }).unwrapOr(null)
          : null;
      if (bookedAt !== null && localCooldownUntil <= Math.max(now, bookedAt)) {
        const eligibleAt = Math.max(bookedAt, localNextDispatchAt);
        if (eligibleAt <= now) {
          markDispatch();
          return 0;
        }
        if (
          localLastAdmittedAt === undefined ||
          localLastAdmittedAt < bookedAt
        ) {
          return [eligibleAt - now, bookedAt];
        }
      }
      localNextRequestAt = slot + intervalMs;
      if (slot === now) {
        markDispatch();
      }
      return cooldown === "shared" && slot > now
        ? [slot - now, slot]
        : slot - now;
    },
  };
  return {
    redis: async () => {
      // Process-local pacing holds for one process only; every other process
      // shares the Redis limiter.
      if (isLocalDevOpen()) {
        return localRedis;
      }
      return await deployedPublisherGateClient();
    },
    sleep: async (durationMs, signal) => {
      if (durationMs > 0 && isLocalTestRun()) {
        // A test may replace the timer while keeping the local Redis fixture.
        // A completed wait advances that fixture's clock by at least its delay.
        const startedAt = Math.max(
          Temporal.Now.instant().epochMilliseconds,
          localClockFloor,
        );
        const fixture = publisherGateFixtureGeneration();
        await abortableSleep(durationMs, signal);
        if (fixture === publisherGateFixtureGeneration()) {
          localClockFloor = Math.max(localClockFloor, startedAt + durationMs);
        }
        return;
      }
      await abortableSleep(durationMs, signal);
    },
  };
};

/**
 * Whether a reservation is worth making at all.
 *
 * In a local test run every request is a stub, so a slot only buys wall clock —
 * and in local development the gate paces off the process clock, which suites
 * move (`setSystemTime`): one set backwards parks a stubbed request until the
 * reservation it already made comes round, which is weeks. What a reservation
 * does is asserted through this module's injected dependencies instead.
 * Every strict process reserves, whatever its NODE_ENV.
 */
export const publisherGateReserves = (): boolean =>
  fixtureDependencies.getStore() !== undefined ||
  !(isLocalDevOpen() && isLocalTestRun());

/** Redis answered a gate reservation with something other than a wait. */
class PublisherGateReplyError extends TaggedError("PublisherGateReplyError")<{
  message: string;
}> {}

const validWait = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type SharedReservation = { waitMs: number; bookedAt: number };

const sharedReservationOf = (value: unknown): SharedReservation | undefined => {
  if (value === 0) {
    return { waitMs: 0, bookedAt: 0 };
  }
  if (isUnknownArray(value) && value.length === 2) {
    const [waitMs, bookedAt] = value;
    if (
      validWait(waitMs) &&
      waitMs > 0 &&
      validWait(bookedAt) &&
      bookedAt >= waitMs
    ) {
      return { waitMs, bookedAt };
    }
  }
  return undefined;
};

export const createPublisherRequestSlot = (
  {
    intervalMs,
    key: slot,
    publisherCode,
    publisher,
    cooldown,
  }: PublisherRequestGateConfig,
  dependencies = defaultDependencies(intervalMs, cooldown),
) => {
  const { key, cooldownKey, dispatchKey } = publisherGateKeys(slot);
  const keys = cooldown === "shared" ? [key, cooldownKey, dispatchKey] : [key];
  type CommandWaitOptions = {
    signal?: AbortSignal | undefined;
    replies?: readonly number[];
    mode?: "immediate";
  };
  const commandResult = async <T>(
    args: string[],
    { signal, mode }: CommandWaitOptions,
    readReply: (reply: unknown) => T | undefined,
  ) => {
    const response = await Result.tryPromise({
      try: async () =>
        await withTimeout(
          async () => {
            const redis = await (
              fixtureDependencies.getStore() ?? dependencies
            ).redis();
            return await redis.send("EVAL", args);
          },
          {
            label: PUBLISHER_GATE_TIMEOUT_LABEL[publisherCode],
            signal,
            timeoutMs: PUBLISHER_GATE_COMMAND_TIMEOUT_MS,
          },
        ),
      catch: (error) => error,
    });
    if (Result.isError(response)) {
      if (signal?.aborted) {
        return Result.err(response.error);
      }
      const error =
        ActionAdmissionError.is(response.error) ||
        LimiterStoreUnavailableError.is(response.error)
          ? response.error
          : new LimiterStoreUnavailableError({
              message: LIMITER_STORE_UNAVAILABLE.message,
              operation: "command",
              cause: response.error,
            });
      return Result.err(
        mode === "immediate"
          ? new PublisherPacingStopped({
              message: "Publisher pacing unavailable",
              status: "pacing-unavailable",
              cause: error,
            })
          : error,
      );
    }
    const reply = readReply(response.value);
    if (reply === undefined) {
      const error = new LimiterStoreUnavailableError({
        message: LIMITER_STORE_UNAVAILABLE.message,
        operation: "command",
        cause: new PublisherGateReplyError({
          message: `${publisher} publisher gate returned an invalid wait`,
        }),
      });
      return Result.err(
        mode === "immediate"
          ? new PublisherPacingStopped({
              message: "Publisher pacing unavailable",
              status: "pacing-unavailable",
              cause: error,
            })
          : error,
      );
    }
    if (mode === "immediate" && reply === 0) {
      return Result.err(
        new PublisherPacingStopped({
          message: "Publisher pacing deferred",
          status: "pacing-deferred",
        }),
      );
    }
    return Result.ok(reply);
  };
  const commandWait = async (
    args: string[],
    options: CommandWaitOptions = {},
  ) => {
    const result = await commandResult(args, options, (reply) =>
      validWait(reply) &&
      (options.replies === undefined || options.replies.includes(reply))
        ? reply
        : undefined,
    );
    if (Result.isError(result)) {
      throw result.error;
    }
    return result.value;
  };
  const reserve = async (signal?: AbortSignal) => {
    const args = [
      RESERVE_SLOT_SCRIPT,
      String(keys.length),
      ...keys,
      String(intervalMs),
    ];
    const { sleep } = fixtureDependencies.getStore() ?? dependencies;
    if (cooldown !== "shared") {
      await sleep(await commandWait(args, { signal }), signal);
      return;
    }
    let bookedAt: number | undefined;
    for (;;) {
      const reservation = await commandResult(
        bookedAt === undefined ? args : [...args, String(bookedAt)],
        { signal },
        sharedReservationOf,
      );
      if (reservation.isErr()) {
        throw reservation.error;
      }
      const { waitMs } = reservation.value;
      if (bookedAt === undefined || waitMs > 0) {
        await sleep(waitMs, signal);
      }
      if (waitMs === 0) {
        return;
      }
      // Recheck the same reservation after an early wake. A competing
      // dispatch or cooldown can replace it with a later booking.
      bookedAt = reservation.value.bookedAt;
    }
  };
  const tryReserve = async ({
    signal,
    mode,
  }: Pick<CommandWaitOptions, "signal" | "mode"> = {}): Promise<boolean> => {
    const reply = await commandWait(
      [
        TRY_RESERVE_SLOT_SCRIPT,
        String(keys.length),
        ...keys,
        String(intervalMs),
      ],
      { signal, replies: [0, 1], ...(mode === undefined ? {} : { mode }) },
    );
    return reply === 1;
  };
  return Object.assign(reserve, {
    tryReserve: async (signal?: AbortSignal) => await tryReserve({ signal }),
    reserveImmediately: async (signal?: AbortSignal): Promise<void> => {
      await tryReserve({ signal, mode: "immediate" });
    },
    readCooldown: async (): Promise<number | null> => {
      const deadline = await commandWait([
        READ_COOLDOWN_SCRIPT,
        "1",
        cooldownKey,
      ]);
      return deadline === 0 ? null : deadline;
    },
    defer: async (
      durationMs: number,
      signal?: AbortSignal,
    ): Promise<number | null> => {
      const deadline = await commandWait(
        [COOLDOWN_SCRIPT, "1", cooldownKey, String(durationMs)],
        { signal },
      );
      return deadline > 0 ? deadline : null;
    },
  });
};

registerPublisherRequestGate({
  createPublisherRequestSlot,
  publisherGateReserves,
});

export {
  type PublisherGateClient,
  PublisherPacingStopped,
  type PublisherRequestGateDependencies,
};
