import { Result, TaggedError } from "better-result";

import { coordinationKey } from "@stll/redis-config/keys";
import { sha256Hex } from "@stll/sha256/bun";
import { DAY_IN_MS } from "@stll/time";

import {
  deployedPublisherGateClient,
  type PublisherGateClient,
} from "@/api/lib/rate-limit/publisher-request-gate";
import { withTimeout } from "@/api/lib/with-timeout";

const MINUTE_MS = 60_000;
const BUDGET_COMMAND_TIMEOUT_MS = 2500;
const STORE_RETRY_SECONDS = 30;
const REGISTER_SLOT = "or-justice-cz-filings";

// A single organization or user must leave capacity for other callers. Limits
// apply to actual HTTP requests, including any validated redirect hops.
const REQUEST_LIMITS = [
  { minute: 20, day: 1500 },
  { minute: 12, day: 450 },
  { minute: 6, day: 150 },
] as const;

// Read and reserve all three rolling quotas atomically. No call may debit
// another actor's share or the global quota if any window denies it.
const RESERVE_SCRIPT = `
local cooldown = redis.call("PTTL", KEYS[1])
if cooldown > 0 then return cooldown end
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local minute = tonumber(ARGV[1])
local day = tonumber(ARGV[2])
local wait = 0
for index = 2, #KEYS do
  local key = KEYS[index]
  local minuteLimit = tonumber(ARGV[2 * index])
  local dayLimit = tonumber(ARGV[2 * index + 1])
  redis.call("ZREMRANGEBYSCORE", key, "-inf", now - day)
  local total = redis.call("ZCARD", key)
  if total >= dayLimit then
    local oldest = redis.call("ZRANGE", key, total - dayLimit, total - dayLimit, "WITHSCORES")
    wait = math.max(wait, tonumber(oldest[2]) + day - now)
  end
  local count = redis.call("ZCOUNT", key, "(" .. tostring(now - minute), "+inf")
  if count >= minuteLimit then
    local first = total - minuteLimit
    local oldest = redis.call("ZRANGE", key, first, first, "WITHSCORES")
    wait = math.max(wait, tonumber(oldest[2]) + minute - now)
  end
end
if wait > 0 then return wait end
for index = 2, #KEYS do
  redis.call("ZADD", KEYS[index], now, ARGV[3])
  redis.call("PEXPIRE", KEYS[index], day)
end
return 0
`;

// An overlapping shorter Retry-After must never shorten an existing block.
const COOLDOWN_SCRIPT = `
local cooldown = tonumber(ARGV[1])
if cooldown > redis.call("PTTL", KEYS[1]) then
  redis.call("PSETEX", KEYS[1], ARGV[1], "1")
end
return 1
`;

export class SbirkaBudgetReplyError extends TaggedError(
  "SbirkaBudgetReplyError",
)<{
  message: string;
  cause?: unknown;
}> {}

export type SbirkaActor = {
  organizationId: string;
  userId: string;
};

type BudgetDependencies = {
  client: () => Promise<PublisherGateClient>;
  now: () => number;
  slot: string;
};

const defaultDependencies: BudgetDependencies = {
  client: deployedPublisherGateClient,
  now: () => performance.now(),
  slot: REGISTER_SLOT,
};

type RequestReservation =
  { allowed: true } | { allowed: false; retryAfterSeconds: number };

const retryIn = (milliseconds: number): RequestReservation => ({
  allowed: false,
  retryAfterSeconds: Math.ceil(milliseconds / 1000),
});

/** All deployed processes share the ISIR gate's non-evicting coordination store. */
export const createSbirkaRequestBudget = ({
  client,
  now,
  slot,
}: BudgetDependencies = defaultDependencies) => {
  const key = (suffix: string) =>
    coordinationKey({ scope: "case-law-publisher-gate", slot, suffix });
  const cooldownKey = key("cooldown");
  // Retain a block locally while the shared store cannot acknowledge it.
  let pendingCooldownUntil = 0;
  // The latest pause this process has seen, kept after it is stored, so a
  // caller is never told a shorter wait than a newer pause asks for.
  let latestCooldownUntil = 0;
  const command = async (args: string[], signal?: AbortSignal) =>
    await withTimeout(
      async (operation) => {
        const ready = await client();
        // A command whose deadline passed while the store connected is never sent.
        operation.throwIfAborted();
        return await ready.send("EVAL", args);
      },
      {
        label: "Czech collection of deeds request budget",
        signal,
        timeoutMs: BUDGET_COMMAND_TIMEOUT_MS,
      },
    );
  const publishCooldown = async (
    milliseconds: number,
  ): Promise<Result<void, SbirkaBudgetReplyError>> => {
    const notStored = (cause?: unknown) =>
      new SbirkaBudgetReplyError({
        message: "The Czech collection of deeds cooldown was not stored",
        cause,
      });
    const reply = await Result.tryPromise({
      try: async () =>
        await command([
          COOLDOWN_SCRIPT,
          "1",
          cooldownKey,
          String(milliseconds),
        ]),
      catch: notStored,
    });
    if (reply.isErr()) {
      return reply;
    }
    return reply.value === 1 ? Result.ok(undefined) : Result.err(notStored());
  };
  const confirmCooldown = async (
    deadline: number,
  ): Promise<Result<void, SbirkaBudgetReplyError>> => {
    const milliseconds = Math.ceil(deadline - now());
    if (milliseconds > 0) {
      const published = await publishCooldown(milliseconds);
      if (published.isErr()) {
        return published;
      }
    }
    if (pendingCooldownUntil === deadline) {
      pendingCooldownUntil = 0;
    }
    return Result.ok(undefined);
  };
  const onBlocked = async (
    retryAfterSeconds: number,
  ): Promise<Result<void, SbirkaBudgetReplyError>> => {
    pendingCooldownUntil = Math.max(
      pendingCooldownUntil,
      now() + retryAfterSeconds * 1000,
    );
    latestCooldownUntil = Math.max(latestCooldownUntil, pendingCooldownUntil);
    return await confirmCooldown(pendingCooldownUntil);
  };
  const reserveRequest = async (
    { organizationId, userId }: SbirkaActor,
    signal?: AbortSignal,
  ): Promise<RequestReservation> => {
    const cooldown = pendingCooldownUntil;
    const pending = Math.ceil(cooldown - now());
    if (pending > 0) {
      const confirmed = await confirmCooldown(cooldown);
      // A pause published while this one was stored may end later.
      const remaining = Math.max(latestCooldownUntil - now(), 1);
      return retryIn(
        confirmed.isErr()
          ? Math.max(remaining, STORE_RETRY_SECONDS * 1000)
          : remaining,
      );
    }
    const actorKey = (scope: "organization" | "user", id: string) =>
      key(`${scope}:${sha256Hex(id)}`);
    const result = await Result.tryPromise(
      async () =>
        await command(
          [
            RESERVE_SCRIPT,
            "4",
            cooldownKey,
            key("deployment"),
            actorKey("organization", organizationId),
            actorKey("user", userId),
            String(MINUTE_MS),
            String(DAY_IN_MS),
            Bun.randomUUIDv7(),
            ...REQUEST_LIMITS.flatMap(({ minute, day }) => [
              String(minute),
              String(day),
            ]),
          ],
          signal,
        ),
    );
    if (Result.isError(result)) {
      return retryIn(STORE_RETRY_SECONDS * 1000);
    }
    const wait = result.value;
    if (typeof wait !== "number" || !Number.isSafeInteger(wait) || wait < 0) {
      return retryIn(STORE_RETRY_SECONDS * 1000);
    }
    return wait === 0 ? { allowed: true } : retryIn(wait);
  };
  return { onBlocked, reserveRequest };
};
