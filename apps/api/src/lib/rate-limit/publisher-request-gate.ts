// parser-output-unchanged: process-local pacing is kept per publisher slot; answers are read as before.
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
// parser-output-unchanged: adaptive pacing widens and narrows the gap between requests; responses and parsed output are unchanged.
import { panic, Result, TaggedError } from "better-result";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { LIMITER_STORE_UNAVAILABLE } from "@stll/api-contract/action-admission";
import {
  advancePublisherGateFixtureGeneration,
  publisherGateFixtureGeneration,
} from "@stll/case-law-adapters/publisher-gate-fixture-state";
import type { PublisherGateId } from "@stll/case-law-ingestion-core/publisher-gates";
import {
  abortableSleep,
  admitPublisherPace,
  PUBLISHER_PACE,
  type PublisherGateClient,
  type PublisherPaceBounds,
  publisherPaceCapMs,
  type PublisherPaceOutcome,
  type PublisherPaceState,
  type PublisherPaceStep,
  type PublisherRequestGateConfig,
  type PublisherRequestGateDependencies,
  type PublisherRequestGateImplementation,
  type RegisteredPublisherGate,
  registerPublisherRequestGate,
  stepPublisherPace,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { publisherGateKeys } from "@stll/redis-config/keys";
import { Temporal } from "@stll/time";

import type * as RedisClientModule from "@/api/lib/admission-redis";
import { contextStore } from "@/api/lib/async-context/context-stores";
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
  "boe-es": "boe-es publisher gate reservation",
  "corte-costituzionale-it":
    "corte-costituzionale-it publisher gate reservation",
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

// An adaptive gate's pace, one string so the scripts need only GET and PSETEX:
// `intervalMs:failures:admissions:countedAdmissions:admittedAt`, the last
// empty until an admission records itself. Any other value, the empty string
// a return to the floor writes among them, is the floor.
const PACE_STATE_SCRIPT = `
local function readPace(key)
  local value = redis.call("GET", key)
  if not value then return nil end
  local interval, failures, admissions, counted, admittedAt =
    string.match(value, "^(%d+):(%d+):(%d+):(%d+):(%d*)$")
  if not interval then return nil end
  return {
    interval = tonumber(interval),
    failures = tonumber(failures),
    admissions = tonumber(admissions),
    counted = tonumber(counted),
    admittedAt = tonumber(admittedAt),
  }
end
local function writePace(key, pace, ttl)
  redis.call("PSETEX", key, ttl, tostring(pace.interval) .. ":" .. tostring(pace.failures) .. ":" .. tostring(pace.admissions) .. ":" .. tostring(pace.counted) .. ":" .. (pace.admittedAt and tostring(pace.admittedAt) or ""))
end
`;

// A delayed sleeper can miss its reserved time. Track actual admissions on
// the same Redis clock so two overdue sleepers cannot send together.
// An adaptive gate's fourth key holds its widened interval and the last
// admission, which outlives the dispatch key's own short expiry.
const DISPATCH_SLOT_SCRIPT = `
${PACE_STATE_SCRIPT}
local function paceOf(floor)
  local pace = KEYS[4] and readPace(KEYS[4])
  if not pace then return floor, nil end
  return math.max(floor, pace.interval), pace.admittedAt
end
local function lastDispatch(now, interval, paceAdmittedAt)
  local value = KEYS[3] and redis.call("GET", KEYS[3])
  local nextAt, at = now, nil
  if value then
    local admitted, booked = string.match(value, "^(%d+):(%d+)$")
    nextAt, at = tonumber(booked) or tonumber(value) or now, tonumber(admitted)
  end
  if paceAdmittedAt then
    nextAt = math.max(nextAt, paceAdmittedAt + interval)
    at = math.max(at or paceAdmittedAt, paceAdmittedAt)
  end
  return nextAt, at
end
local function markDispatch(now, interval)
  if KEYS[3] then
    redis.call("PSETEX", KEYS[3], interval, tostring(now) .. ":" .. tostring(now + interval))
  end
  local pace = KEYS[4] and readPace(KEYS[4])
  if pace then
    pace.admissions = pace.admissions + 1
    pace.admittedAt = now
    writePace(KEYS[4], pace, ${String(PUBLISHER_PACE.ttlMs)})
  end
end
`;

const TRY_RESERVE_SLOT_SCRIPT = `
${DISPATCH_SLOT_SCRIPT}
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local reserved = tonumber(redis.call("GET", KEYS[1])) or now
local cooldown = KEYS[2] and tonumber(redis.call("GET", KEYS[2])) or now
local interval, paceAdmittedAt = paceOf(tonumber(ARGV[1]))
local dispatchAt = lastDispatch(now, interval, paceAdmittedAt)
if math.max(reserved, cooldown, dispatchAt) > now then return 0 end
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
local interval, paceAdmittedAt = paceOf(tonumber(ARGV[1]))
local dispatchAt, lastAdmittedAt = lastDispatch(now, interval, paceAdmittedAt)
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

// The store's copy of `stepPublisherPace`; the Valkey suite holds the two to
// the same transitions. One script call per outcome keeps the step atomic.
// The single admissions counter bounds growth to one step per new admission.
const OBSERVE_PACE_SCRIPT = `
${PACE_STATE_SCRIPT}
local floor = tonumber(ARGV[2])
local pace = readPace(KEYS[1])
local interval = math.max(floor, pace and pace.interval or floor)
local failures = pace and pace.failures or 0
if ARGV[1] == "answer" then
  if not pace then return {interval, interval, 0} end
  local narrowed = math.floor(interval * tonumber(ARGV[5]))
  if narrowed <= floor then
    redis.call("PSETEX", KEYS[1], 1, "")
    return {interval, floor, 0}
  end
  pace.interval = narrowed
  pace.failures = 0
  writePace(KEYS[1], pace, ARGV[7])
  return {interval, narrowed, 0}
end
if pace and pace.admissions <= pace.counted then
  return {interval, interval, failures}
end
local counted = failures + 1
local grown = interval
if counted >= tonumber(ARGV[6]) then
  grown = math.min(tonumber(ARGV[3]), math.floor(interval * tonumber(ARGV[4])))
end
local admissions = pace and pace.admissions or 0
writePace(KEYS[1], {
  interval = grown,
  failures = counted,
  admissions = admissions,
  counted = admissions,
  admittedAt = pace and pace.admittedAt,
}, ARGV[7])
return {interval, grown, counted}
`;

export { publisherGateKeys };

const paceOutcomeArgument = (
  value: string | undefined,
): PublisherPaceOutcome =>
  value === "failure" || value === "answer"
    ? value
    : panic(`Invalid publisher pace outcome ${String(value)}`);

const paceBoundsArgument = (
  floor: string | undefined,
  cap: string | undefined,
): PublisherPaceBounds => {
  const floorMs = parseDecimalToken(floor ?? "", { min: 0 });
  const maxIntervalMs = parseDecimalToken(cap ?? "", { min: 0 });
  if (floorMs.isErr() || maxIntervalMs.isErr()) {
    return panic("Invalid publisher pace bounds");
  }
  return { floorMs: floorMs.value, maxIntervalMs: maxIntervalMs.value };
};

const fixtureDependencies = contextStore<PublisherRequestGateDependencies>(
  "rate-limit.publisher-gate-fixture",
);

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

// The runtime keeps an imported module, so each call imports again freely.
const loadRedisClient = async () => await import("@/api/lib/admission-redis");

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

/** What the process-local gate keeps for one publisher slot. */
type LocalGateState = {
  generation: number;
  nextRequestAt: number;
  cooldownUntil: number;
  nextDispatchAt: number;
  lastAdmittedAt: number | undefined;
  pace: PublisherPaceState | undefined;
  clockFloor: number;
};

/**
 * Keyed as the shared store keys it, so every slot a process makes for one
 * publisher waits on the same interval, whoever holds the slot object.
 */
const localGateStates = new Map<string, LocalGateState>();

const localGateState = ({
  key,
  publisherCode,
}: Pick<
  PublisherRequestGateConfig,
  "key" | "publisherCode"
>): LocalGateState => {
  const id = `${publisherCode}\0${key}`;
  const generation = publisherGateFixtureGeneration();
  const kept = localGateStates.get(id);
  if (kept?.generation === generation) {
    return kept;
  }
  const state: LocalGateState = {
    generation,
    nextRequestAt: 0,
    cooldownUntil: 0,
    nextDispatchAt: 0,
    lastAdmittedAt: undefined,
    pace: undefined,
    clockFloor: 0,
  };
  localGateStates.set(id, state);
  return state;
};

const defaultDependencies = (
  config: PublisherRequestGateConfig,
): PublisherRequestGateDependencies => {
  const { cooldown, intervalMs } = config;
  const localRedis: PublisherGateClient = {
    send: (_command, args) => {
      const local = localGateState(config);
      const now = Math.max(
        Temporal.Now.instant().epochMilliseconds,
        local.clockFloor,
      );
      if (args[0] === READ_COOLDOWN_SCRIPT) {
        return local.cooldownUntil > now ? local.cooldownUntil : 0;
      }
      if (args[0] === OBSERVE_PACE_SCRIPT) {
        const { state, step } = stepPublisherPace(
          local.pace,
          paceOutcomeArgument(args.at(3)),
          paceBoundsArgument(args.at(4), args.at(5)),
        );
        local.pace = state;
        return [step.previousIntervalMs, step.intervalMs, step.failures];
      }
      if (args[0] === COOLDOWN_SCRIPT) {
        const durationMs = parseDecimalToken(args.at(3) ?? "", { min: 0 });
        if (durationMs.isErr()) {
          return panic("Invalid local publisher cooldown duration");
        }
        local.cooldownUntil = Math.max(
          local.cooldownUntil,
          now + durationMs.value,
        );
        return local.cooldownUntil;
      }
      // Only an adaptive slot observes outcomes, so only it holds pace state.
      const interval = Math.max(intervalMs, local.pace?.intervalMs ?? 0);
      const paceAdmittedAt = local.pace?.admittedAt;
      const dispatchAt =
        paceAdmittedAt === undefined
          ? local.nextDispatchAt
          : Math.max(local.nextDispatchAt, paceAdmittedAt + interval);
      const nextAdmission =
        cooldown === "shared" ? Math.max(local.cooldownUntil, dispatchAt) : now;
      const slot = Math.max(now, local.nextRequestAt, nextAdmission);
      const markDispatch = () => {
        if (cooldown === "shared") {
          local.lastAdmittedAt = now;
          local.nextDispatchAt = now + interval;
          local.pace = admitPublisherPace(local.pace, now);
        }
      };
      if (args[0] === TRY_RESERVE_SLOT_SCRIPT) {
        if (slot > now) {
          return 0;
        }
        local.nextRequestAt = now + interval;
        markDispatch();
        return 1;
      }
      const keyCount = parseDecimalToken(args.at(1) ?? "", { min: 1 }).unwrapOr(
        0,
      );
      const bookedAt =
        cooldown === "shared" && args.length === keyCount + 4
          ? parseDecimalToken(args.at(keyCount + 3) ?? "", {
              min: 0,
            }).unwrapOr(null)
          : null;
      if (bookedAt !== null && local.cooldownUntil <= Math.max(now, bookedAt)) {
        const eligibleAt = Math.max(bookedAt, dispatchAt);
        if (eligibleAt <= now) {
          markDispatch();
          return 0;
        }
        if (
          local.lastAdmittedAt === undefined ||
          local.lastAdmittedAt < bookedAt
        ) {
          return [eligibleAt - now, bookedAt];
        }
      }
      local.nextRequestAt = slot + interval;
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
        const { clockFloor } = localGateState(config);
        const startedAt = Math.max(
          Temporal.Now.instant().epochMilliseconds,
          clockFloor,
        );
        const fixture = publisherGateFixtureGeneration();
        await abortableSleep(durationMs, signal);
        if (fixture === publisherGateFixtureGeneration()) {
          const local = localGateState(config);
          local.clockFloor = Math.max(local.clockFloor, startedAt + durationMs);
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

const paceStepOf =
  (floorMs: number) =>
  (value: unknown): PublisherPaceStep | undefined => {
    if (!isUnknownArray(value) || value.length !== 3) {
      return undefined;
    }
    const [previousIntervalMs, intervalMs, failures] = value;
    return validWait(previousIntervalMs) &&
      validWait(intervalMs) &&
      intervalMs >= floorMs &&
      validWait(failures)
      ? { previousIntervalMs, intervalMs, floorMs, failures }
      : undefined;
  };

/** The keys a reservation script reads, in the order its KEYS name them. */
const reservationKeys = ({
  key: slot,
  cooldown,
  pace,
}: Pick<PublisherRequestGateConfig, "key" | "cooldown" | "pace">) => {
  const { key, cooldownKey, dispatchKey, paceKey } = publisherGateKeys(slot);
  if (cooldown !== "shared") {
    return [key];
  }
  return pace === undefined
    ? [key, cooldownKey, dispatchKey]
    : [key, cooldownKey, dispatchKey, paceKey];
};

/** The script call that applies one outcome to an adaptive gate's pace. */
const observePaceArgs = (
  paceKey: string,
  outcome: PublisherPaceOutcome,
  bounds: PublisherPaceBounds,
): string[] => [
  OBSERVE_PACE_SCRIPT,
  "1",
  paceKey,
  outcome,
  String(bounds.floorMs),
  String(publisherPaceCapMs(bounds)),
  String(PUBLISHER_PACE.growthFactor),
  String(PUBLISHER_PACE.narrowFactor),
  String(PUBLISHER_PACE.failuresBeforeGrowth),
  String(PUBLISHER_PACE.ttlMs),
];

export const createPublisherRequestSlot = (
  config: PublisherRequestGateConfig,
  dependencies = defaultDependencies(config),
) => {
  const {
    intervalMs,
    key: slot,
    publisherCode,
    publisher,
    cooldown,
    pace,
  } = config;
  const { cooldownKey, paceKey } = publisherGateKeys(slot);
  const keys = reservationKeys(config);
  type CommandWaitOptions = {
    signal?: AbortSignal | undefined;
    replies?: readonly number[];
  };
  const commandResult = async <T>(
    args: string[],
    { signal }: CommandWaitOptions,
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
      return Result.err(error);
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
      return Result.err(error);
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
  const tryReserve = async (signal?: AbortSignal): Promise<boolean> => {
    const reply = await commandWait(
      [
        TRY_RESERVE_SLOT_SCRIPT,
        String(keys.length),
        ...keys,
        String(intervalMs),
      ],
      { signal, replies: [0, 1] },
    );
    return reply === 1;
  };
  reserve.tryReserve = tryReserve;
  reserve.readCooldown = async (): Promise<number | null> => {
    const deadline = await commandWait([
      READ_COOLDOWN_SCRIPT,
      "1",
      cooldownKey,
    ]);
    return deadline === 0 ? null : deadline;
  };
  reserve.defer = async (
    durationMs: number,
    signal?: AbortSignal,
  ): Promise<number | null> => {
    const deadline = await commandWait(
      [COOLDOWN_SCRIPT, "1", cooldownKey, String(durationMs)],
      { signal },
    );
    return deadline > 0 ? deadline : null;
  };
  reserve.observe = async (
    outcome: PublisherPaceOutcome,
    signal?: AbortSignal,
  ): Promise<PublisherPaceStep | null> => {
    if (pace === undefined) {
      return null;
    }
    const step = await commandResult(
      observePaceArgs(paceKey, outcome, {
        floorMs: intervalMs,
        maxIntervalMs: pace.maxIntervalMs,
      }),
      { signal },
      paceStepOf(intervalMs),
    );
    if (step.isErr()) {
      throw step.error;
    }
    return step.value;
  };
  return reserve;
};

const SHARED_PUBLISHER_GATE = {
  createPublisherRequestSlot,
  publisherGateReserves,
} as const satisfies PublisherRequestGateImplementation;

/**
 * Make this process pace its publisher requests through the shared gate. Each
 * entry point that can send one calls this before its first piece of work. It
 * opens no connection: the store is reached on the first reservation.
 */
export const registerSharedPublisherGate = (): RegisteredPublisherGate =>
  registerPublisherRequestGate(SHARED_PUBLISHER_GATE);

export { type PublisherGateClient, type PublisherRequestGateDependencies };
