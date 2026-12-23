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
// parser-output-unchanged: an exclusive gate holds one connection within its hours; responses and parsed output are unchanged.
// parser-output-unchanged: test fixtures check which gate is registered; parsed output is unchanged.
import { panic, Result, TaggedError } from "better-result";

import { parseDecimalToken } from "@stll/agent-input/numeric-token";
import { LIMITER_STORE_UNAVAILABLE } from "@stll/api-contract/action-admission";
import {
  advancePublisherGateFixtureGeneration,
  publisherGateFixtureGeneration,
  readExclusiveGateTestStore,
} from "@stll/case-law-adapters/publisher-gate-fixture-state";
import {
  type ExclusivePublisherGateId,
  PUBLISHER_GATES,
  publisherExclusiveAccess,
  type PublisherGateId,
} from "@stll/case-law-ingestion-core/publisher-gates";
import {
  abortableSleep,
  admitPublisherPace,
  EXCLUSIVE_CONNECTION_LEASE_MS,
  EXCLUSIVE_REQUEST_DEADLINE_MS,
  getPublisherRequestGate,
  PUBLISHER_PACE,
  type PublisherConnection,
  type PublisherGateClient,
  PublisherGateClosedError,
  type PublisherPaceBounds,
  publisherPaceCapMs,
  type PublisherPaceOutcome,
  type PublisherPaceState,
  type PublisherPaceStep,
  type PublisherRequestGateConfig,
  type PublisherRequestGateDependencies,
  type PublisherRequestGateImplementation,
  type PublisherRequestSlot,
  type RegisteredPublisherGate,
  registerPublisherRequestGate,
  releasePublisherConnection,
  stepPublisherPace,
} from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { publisherGateKeys } from "@stll/redis-config/keys";
import { Temporal } from "@stll/time";

import type * as RedisClientModule from "@/api/lib/admission-redis";
import { contextStore } from "@/api/lib/async-context/context-stores";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { publisherOpensAt } from "@/api/lib/rate-limit/publisher-request-hours";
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

// ARGV[2] is the caller's earlier booking, or empty. ARGV[3], where given, is
// the longest cooldown the caller waits out: beyond it nothing is booked and
// the reply is {-1, the cooldown's end}.
const RESERVE_SLOT_SCRIPT = `
${DISPATCH_SLOT_SCRIPT}
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local reserved = tonumber(redis.call("GET", KEYS[1])) or now
local cooldown = KEYS[2] and tonumber(redis.call("GET", KEYS[2])) or now
local longestCooldown = tonumber(ARGV[3])
if longestCooldown and cooldown - now > longestCooldown then
  return {-1, cooldown}
end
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

// The cooldown's end, unless at most ARGV[1] milliseconds of it are left. A
// script of its own, so the read every other gate sends stays as it is.
const READ_LONG_COOLDOWN_SCRIPT = `
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local untilAt = tonumber(redis.call("GET", KEYS[1])) or now
return untilAt - now > tonumber(ARGV[1]) and untilAt or 0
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

// The lease of an exclusive gate's one connection. Only its holder renews or
// releases it, and a renewal never takes back a lease that already expired. A
// released lease names nobody and is free at once, before its key expires, so
// the scripts need only the commands every identity with these keys holds.
export const PUBLISHER_CONNECTION_SCRIPTS = {
  acquire: `
local holder = redis.call("GET", KEYS[1])
if holder and holder ~= "" then return 0 end
redis.call("PSETEX", KEYS[1], ARGV[2], ARGV[1])
return 1
`,
  renew: `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("PSETEX", KEYS[1], ARGV[2], ARGV[1])
return 1
`,
  release: `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("PSETEX", KEYS[1], 1, "")
return 1
`,
} as const;

/** How often a caller asks again for a connection another one holds. */
const CONNECTION_POLL_MS = 500;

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
  // Another gate's slots would send without reading these dependencies.
  if (!getPublisherRequestGate().makesSlotsWith(createPublisherRequestSlot)) {
    panic(
      "The registered publisher gate ignores this fixture. Call registerSharedPublisherGate() at the top of the test file",
    );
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

/**
 * An exclusive publisher is paced by the shared store or not asked at all: no
 * runtime mode keeps its lease and pause in one process, where a second
 * process would not see them. A test names its store through a fixture.
 */
const EXCLUSIVE_DEPENDENCIES: PublisherRequestGateDependencies = {
  redis: async () => {
    if (!isLocalTestRun()) {
      return await deployedPublisherGateClient();
    }
    const store = readExclusiveGateTestStore();
    return store === undefined
      ? await Promise.reject(
          new LimiterStoreUnavailableError({
            message: "An exclusive publisher gate needs a fixture in a test",
            operation: "connect",
          }),
        )
      : await store.redis();
  },
  sleep: abortableSleep,
  now: () =>
    (isLocalTestRun() ? readExclusiveGateTestStore() : undefined)?.now() ??
    Temporal.Now.instant().epochMilliseconds,
};

/** Redis answered a gate reservation with something other than a wait. */
class PublisherGateReplyError extends TaggedError("PublisherGateReplyError")<{
  message: string;
}> {}

const validWait = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

type SharedReservation =
  | { type: "booked"; waitMs: number; bookedAt: number }
  | { type: "paused"; resumesAt: number };

const sharedReservationOf = (value: unknown): SharedReservation | undefined => {
  if (value === 0) {
    return { type: "booked", waitMs: 0, bookedAt: 0 };
  }
  if (isUnknownArray(value) && value.length === 2) {
    const [waitMs, bookedAt] = value;
    if (
      validWait(waitMs) &&
      waitMs > 0 &&
      validWait(bookedAt) &&
      bookedAt >= waitMs
    ) {
      return { type: "booked", waitMs, bookedAt };
    }
  }
  return undefined;
};

/** Only a caller that sent a longest cooldown can be answered with a pause. */
const pausedReservationOf = (value: unknown): SharedReservation | undefined => {
  if (isUnknownArray(value) && value.length === 2) {
    const [marker, resumesAt] = value;
    if (marker === -1 && validWait(resumesAt)) {
      return { type: "paused", resumesAt };
    }
  }
  return sharedReservationOf(value);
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

/** The optional arguments of a reservation: ARGV[2] and ARGV[3]. */
const bookingArgs = (
  bookedAt: number | undefined,
  longestCooldownMs: number | undefined,
): string[] => {
  const booking = bookedAt === undefined ? [] : [String(bookedAt)];
  return longestCooldownMs === undefined
    ? booking
    : [booking.at(0) ?? "", String(longestCooldownMs)];
};

const reservationReader = (longestCooldownMs: number | undefined) =>
  longestCooldownMs === undefined ? sharedReservationOf : pausedReservationOf;

type ConnectionCommand = (
  script: string,
  lease: string[],
  signal?: AbortSignal,
) => Promise<boolean>;

/** The lease commands of one connection, each true when it took effect. */
const connectionCommands = (command: ConnectionCommand) => ({
  acquire: async (token: string, signal?: AbortSignal) =>
    await command(
      PUBLISHER_CONNECTION_SCRIPTS.acquire,
      [token, String(EXCLUSIVE_CONNECTION_LEASE_MS)],
      signal,
    ),
  renew: async (token: string, signal?: AbortSignal) =>
    await command(
      PUBLISHER_CONNECTION_SCRIPTS.renew,
      [token, String(EXCLUSIVE_CONNECTION_LEASE_MS)],
      signal,
    ),
  release: async (token: string) =>
    await command(PUBLISHER_CONNECTION_SCRIPTS.release, [token]),
});

const createGateSlot = (
  config: PublisherRequestGateConfig,
  dependencies = publisherExclusiveAccess(config.publisherCode) === undefined
    ? defaultDependencies(config)
    : EXCLUSIVE_DEPENDENCIES,
) => {
  const {
    intervalMs,
    key: slot,
    publisherCode,
    publisher,
    cooldown,
    pace,
  } = config;
  const { connectionKey, cooldownKey, paceKey } = publisherGateKeys(slot);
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
  /**
   * Wait for a slot. With a limit, a cooldown that lasts longer than it books
   * nothing and its end is returned instead.
   */
  const waitForSlot = async (
    longestCooldownMs: number | undefined,
    signal?: AbortSignal,
  ): Promise<number | null> => {
    const args = [
      RESERVE_SLOT_SCRIPT,
      String(keys.length),
      ...keys,
      String(intervalMs),
    ];
    const { sleep } = fixtureDependencies.getStore() ?? dependencies;
    if (cooldown !== "shared") {
      await sleep(await commandWait(args, { signal }), signal);
      return null;
    }
    let bookedAt: number | undefined;
    for (;;) {
      const reservation = await commandResult(
        [...args, ...bookingArgs(bookedAt, longestCooldownMs)],
        { signal },
        reservationReader(longestCooldownMs),
      );
      if (reservation.isErr()) {
        throw reservation.error;
      }
      if (reservation.value.type === "paused") {
        return reservation.value.resumesAt;
      }
      const { waitMs } = reservation.value;
      if (bookedAt === undefined || waitMs > 0) {
        await sleep(waitMs, signal);
      }
      if (waitMs === 0) {
        return null;
      }
      // Recheck the same reservation after an early wake. A competing
      // dispatch or cooldown can replace it with a later booking.
      bookedAt = reservation.value.bookedAt;
    }
  };
  const reserve = async (signal?: AbortSignal): Promise<void> => {
    await waitForSlot(undefined, signal);
  };
  reserve.unlessPausedBeyond = waitForSlot;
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
  reserve.connection = connectionCommands(
    async (script, lease, signal) =>
      (await commandWait([script, "1", connectionKey, ...lease], {
        signal,
        replies: [0, 1],
      })) === 1,
  );
  /** The stored deadline, unless at most `toleratedMs` of it are left. */
  reserve.readCooldownBeyond = async (
    toleratedMs: number,
    signal?: AbortSignal,
  ): Promise<number | null> => {
    const deadline = await commandWait(
      [READ_LONG_COOLDOWN_SCRIPT, "1", cooldownKey, String(toleratedMs)],
      { signal },
    );
    return deadline === 0 ? null : deadline;
  };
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

/**
 * One reserver per publisher. A publisher with exclusive access has none: its
 * requests leave only through {@link openPublisherConnection}, so no caller
 * can pace itself past the gate's hours or its single connection.
 */
export const createPublisherRequestSlot = (
  config: PublisherRequestGateConfig,
  dependencies?: PublisherRequestGateDependencies,
): PublisherRequestSlot => {
  const slot = createGateSlot(config, dependencies);
  if (publisherExclusiveAccess(config.publisherCode) === undefined) {
    return slot;
  }
  const refuse = (): never =>
    panic(`${config.publisherCode} admits requests only on its one connection`);
  return Object.assign(async () => await Promise.resolve(refuse()), {
    tryReserve: async () => await Promise.resolve(refuse()),
    readCooldown: slot.readCooldown,
    defer: slot.defer,
    observe: slot.observe,
  });
};

const createExclusiveSlot = (
  gateId: ExclusivePublisherGateId,
  dependencies?: PublisherRequestGateDependencies,
) => {
  const { intervalMs, publisher } = PUBLISHER_GATES[gateId];
  return createGateSlot(
    {
      intervalMs,
      key: gateId,
      publisherCode: gateId,
      publisher,
      cooldown: "shared",
    },
    dependencies,
  );
};

const exclusiveSlots = new Map<
  ExclusivePublisherGateId,
  ReturnType<typeof createExclusiveSlot>
>();

const sharedExclusiveSlot = (gateId: ExclusivePublisherGateId) => {
  const slot = exclusiveSlots.get(gateId) ?? createExclusiveSlot(gateId);
  exclusiveSlots.set(gateId, slot);
  return slot;
};

/**
 * Wait for the publisher's one connection. The lease lives in the shared
 * store, so it excludes every other process and outlives a restart; a holder
 * that died loses it after {@link EXCLUSIVE_CONNECTION_LEASE_MS}.
 */
export const openPublisherConnection = async (
  gateId: ExclusivePublisherGateId,
  signal?: AbortSignal,
  dependencies?: PublisherRequestGateDependencies,
): Promise<PublisherConnection> => {
  const { hours } = PUBLISHER_GATES[gateId].exclusiveAccess;
  const slot =
    dependencies === undefined
      ? sharedExclusiveSlot(gateId)
      : createExclusiveSlot(gateId, dependencies);
  const runtime =
    fixtureDependencies.getStore() ?? dependencies ?? EXCLUSIVE_DEPENDENCIES;
  const now = runtime.now ?? (() => Temporal.Now.instant().epochMilliseconds);
  const { sleep } = runtime;
  const token = Bun.randomUUIDv7();

  const requireHours = () => {
    const nowMs = now();
    const opensAtEpochMs = publisherOpensAt(
      hours,
      Temporal.Instant.fromEpochMilliseconds(nowMs),
      EXCLUSIVE_REQUEST_DEADLINE_MS,
    ).epochMilliseconds;
    if (opensAtEpochMs > nowMs) {
      throw new PublisherGateClosedError({
        message: `${gateId} admits no requests at this hour`,
        gateId,
        reason: "outside-hours",
        opensAtEpochMs,
      });
    }
  };
  // A retry's short backoff is waited out by the reservation; a refusal pause
  // ends the caller's turn instead of holding its cycle open. The store
  // compares the pause with its own clock, the one that set it.
  const requireUnpaused = (resumesAt: number | null) => {
    if (resumesAt !== null) {
      throw new PublisherGateClosedError({
        message: `${gateId} is paused after a refusal`,
        gateId,
        reason: "refusal-pause",
        opensAtEpochMs: publisherOpensAt(
          hours,
          Temporal.Instant.fromEpochMilliseconds(resumesAt),
          EXCLUSIVE_REQUEST_DEADLINE_MS,
        ).epochMilliseconds,
      });
    }
  };
  // A failed or aborted command may still have taken the lease in the store,
  // and releasing one this token does not hold changes nothing.
  const take = async (stop?: AbortSignal): Promise<boolean> => {
    const taken = await Result.tryPromise({
      try: async () => await slot.connection.acquire(token, stop),
      catch: (cause) => cause,
    });
    if (taken.isErr()) {
      await releasePublisherConnection(
        gateId,
        async () => await slot.connection.release(token),
      );
      throw taken.error;
    }
    return taken.value;
  };
  const acquire = async (stop?: AbortSignal) => {
    for (;;) {
      stop?.throwIfAborted();
      requireHours();
      requireUnpaused(
        await slot.readCooldownBeyond(EXCLUSIVE_REQUEST_DEADLINE_MS, stop),
      );
      if (await take(stop)) {
        return;
      }
      await sleep(CONNECTION_POLL_MS, stop);
    }
  };
  await acquire(signal);
  return {
    reserve: async (stop) => {
      for (;;) {
        requireUnpaused(
          await slot.unlessPausedBeyond(EXCLUSIVE_REQUEST_DEADLINE_MS, stop),
        );
        requireHours();
        if (await slot.connection.renew(token, stop)) {
          return;
        }
        await acquire(stop);
      }
    },
    pause: async (durationMs) => {
      await slot.defer(durationMs);
    },
    release: async () => {
      await slot.connection.release(token);
    },
  };
};

const SHARED_PUBLISHER_GATE = {
  createPublisherRequestSlot,
  openPublisherConnection,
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
