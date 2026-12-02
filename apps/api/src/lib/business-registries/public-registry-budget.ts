import { Result } from "better-result";

import { RegistryRateLimitedError } from "@stll/business-registries/shared";
import { Temporal } from "@stll/time";

import { createAdmissionRedis } from "@/api/lib/admission-redis";
import { coordinationKey } from "@/api/lib/redis-keys";
import { withTimeout } from "@/api/lib/with-timeout";
import { isLocalDevOpen } from "@/api/runtime-mode";

const RATE_WINDOW_MS = 60_000;
const COORDINATION_TIMEOUT_MS = 500;
const REQUESTS_PER_MINUTE = {
  gleif: 30,
  "us-fdic": 20,
} as const;

type PublicRegistrySource = keyof typeof REQUESTS_PER_MINUTE;
type RegistryBudget = (
  source: PublicRegistrySource,
  cooldownMs?: number,
) => Promise<number>;

// Return the earliest retry delay, or zero when a request may proceed.
// A publisher's Retry-After can only extend an existing cooldown.
const RESERVE_REQUEST_SCRIPT = `
local cooldown = redis.call("PTTL", KEYS[2])
local defer = tonumber(ARGV[3])
if defer then
  if defer > math.max(0, cooldown) then
    redis.call("PSETEX", KEYS[2], defer, "1")
  end
  return math.max(0, cooldown, defer)
end
if cooldown > 0 then return cooldown end
local used = tonumber(redis.call("GET", KEYS[1])) or 0
if used >= tonumber(ARGV[1]) then
  return math.max(1, redis.call("PTTL", KEYS[1]))
end
if used == 0 then
  redis.call("PSETEX", KEYS[1], ARGV[2], "1")
else
  redis.call("INCR", KEYS[1])
end
return 0
`;

export const createLocalRegistryBudget = (
  now: () => number,
): RegistryBudget => {
  const sources = new Map<
    PublicRegistrySource,
    { used: number; resetsAt: number; cooldownUntil: number }
  >();
  return async (source, cooldownMs) => {
    const time = now();
    const entry = sources.get(source) ?? {
      used: 0,
      resetsAt: time,
      cooldownUntil: time,
    };
    sources.set(source, entry);
    if (cooldownMs !== undefined) {
      entry.cooldownUntil = Math.max(entry.cooldownUntil, time + cooldownMs);
      return entry.cooldownUntil - time;
    }
    if (entry.cooldownUntil > time) {
      return entry.cooldownUntil - time;
    }
    if (entry.resetsAt <= time) {
      entry.resetsAt = time + RATE_WINDOW_MS;
      entry.used = 0;
    }
    if (entry.used >= REQUESTS_PER_MINUTE[source]) {
      return entry.resetsAt - time;
    }
    entry.used += 1;
    return 0;
  };
};

let redis: ReturnType<typeof createAdmissionRedis> | undefined;
const sharedBudget: RegistryBudget = async (source, cooldownMs) => {
  const slot = `business-registry:${source}`;
  const result = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () => {
          redis ??= createAdmissionRedis();
          const client = await redis.ready();
          if (client.isErr()) {
            throw client.error;
          }
          const reply = await client.value.send("EVAL", [
            RESERVE_REQUEST_SCRIPT,
            "2",
            coordinationKey({
              scope: "api-ratelimit",
              slot,
              suffix: "requests",
            }),
            coordinationKey({
              scope: "api-ratelimit",
              slot,
              suffix: "cooldown",
            }),
            String(REQUESTS_PER_MINUTE[source]),
            String(RATE_WINDOW_MS),
            ...(cooldownMs === undefined ? [] : [String(cooldownMs)]),
          ]);
          if (reply.isErr()) {
            throw reply.error;
          }
          return reply.value;
        },
        {
          label: "public registry request budget",
          timeoutMs: COORDINATION_TIMEOUT_MS,
        },
      ),
    catch: (cause) => cause,
  });
  if (result.isErr()) {
    throw new RegistryRateLimitedError({
      message: "Registry request capacity is temporarily unavailable.",
      cause: result.error,
    });
  }
  const delay = result.value;
  if (typeof delay !== "number" || !Number.isSafeInteger(delay) || delay < 0) {
    throw new RegistryRateLimitedError({
      message: "Registry request capacity is temporarily unavailable.",
    });
  }
  return delay;
};

let localBudget: RegistryBudget | undefined;
const getBudget = (): RegistryBudget =>
  isLocalDevOpen()
    ? (localBudget ??= createLocalRegistryBudget(
        () => Temporal.Now.instant().epochMilliseconds,
      ))
    : sharedBudget;

export const publicRegistryRequestControls = (
  source: PublicRegistrySource,
  budget = getBudget(),
) => ({
  beforeRequest: async () => {
    const delay = await budget(source);
    if (delay > 0) {
      throw new RegistryRateLimitedError({
        message: "Registry request budget is exhausted. Try again shortly.",
        retryAfterMs: delay,
      });
    }
  },
  onRateLimit: async (retryAfterMs: number | null): Promise<number> => {
    const delay = retryAfterMs ?? RATE_WINDOW_MS;
    const validDelay =
      Number.isSafeInteger(delay) && delay >= 0 ? delay : RATE_WINDOW_MS;
    return await budget(source, validDelay);
  },
});
