import { Result } from "better-result";

import {
  type RegistryFailure,
  registryUnavailable,
} from "@stll/registry-protocols/transport";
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
) => Result<number, RegistryFailure> | Promise<Result<number, RegistryFailure>>;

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
  return (source, cooldownMs) => {
    const time = now();
    const entry = sources.get(source) ?? {
      used: 0,
      resetsAt: time,
      cooldownUntil: time,
    };
    sources.set(source, entry);
    if (cooldownMs !== undefined) {
      entry.cooldownUntil = Math.max(entry.cooldownUntil, time + cooldownMs);
      return Result.ok(entry.cooldownUntil - time);
    }
    if (entry.cooldownUntil > time) {
      return Result.ok(entry.cooldownUntil - time);
    }
    if (entry.resetsAt <= time) {
      entry.resetsAt = time + RATE_WINDOW_MS;
      entry.used = 0;
    }
    if (entry.used >= REQUESTS_PER_MINUTE[source]) {
      return Result.ok(entry.resetsAt - time);
    }
    entry.used += 1;
    return Result.ok(0);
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
            return Result.err(client.error);
          }
          return await client.value.send("EVAL", [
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
        },
        {
          label: "public registry request budget",
          timeoutMs: COORDINATION_TIMEOUT_MS,
        },
      ),
    catch: (cause) => cause,
  });
  const delay =
    result.isOk() && result.value.isOk() ? result.value.value : undefined;
  if (typeof delay !== "number" || !Number.isSafeInteger(delay) || delay < 0) {
    return Result.err(
      registryUnavailable(
        "Registry request capacity is temporarily unavailable.",
      ),
    );
  }
  return Result.ok(delay);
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
  beforeRequest: async (): Promise<Result<void, RegistryFailure>> => {
    const reservation = await budget(source);
    if (reservation.isErr()) {
      return Result.err(reservation.error);
    }
    const delay = reservation.value;
    return delay > 0
      ? Result.err({
          type: "rate-limited",
          message: "Registry request budget is exhausted. Try again shortly.",
          retryAfterMs: delay,
        })
      : Result.ok(undefined);
  },
  onRateLimit: async (
    retryAfterMs: number | null,
  ): Promise<Result<number, RegistryFailure>> => {
    const delay = retryAfterMs ?? RATE_WINDOW_MS;
    const validDelay =
      Number.isSafeInteger(delay) && delay >= 0 ? delay : RATE_WINDOW_MS;
    return await budget(source, validDelay);
  },
});
