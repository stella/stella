import { Result } from "better-result";

import { sleep } from "@stll/concurrency/sleep";
import { DAY_IN_MS } from "@stll/time";

import {
  type AdmissionRedisReady,
  createAdmissionRedis,
  resolveAdmissionRedisClient,
  sendAdmissionRedisCommand,
} from "@/api/lib/admission-redis";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { coordinationKey } from "@/api/lib/redis-keys";
import { withTimeout } from "@/api/lib/with-timeout";
import { isLocalDevOpen, isLocalTestRun } from "@/api/runtime-mode";

// The register is read on demand only; the deployment keeps to one request a
// second and 300 a day. One organization takes at most 100 of them a day, so
// no single tenant can spend the shared allowance for everyone.
export const ERU_REQUEST_SPACING_MS = 1000;
export const ERU_MAX_REQUESTS_PER_DAY = 300;
export const ERU_MAX_ORGANIZATION_REQUESTS_PER_DAY = 100;
// A request leaves when its reservation's reply arrives plus the slot's wait,
// so a slow reply would start it late. A reply slower than this bound is
// refused, and slots are spaced by the bound on top of the register's
// spacing: two requests then leave at least ERU_REQUEST_SPACING_MS apart.
export const ERU_RESERVATION_REPLY_MAX_MS = 250;
export const ERU_SLOT_SPACING_MS =
  ERU_REQUEST_SPACING_MS + ERU_RESERVATION_REPLY_MAX_MS;
// Concurrent calls queue for the next free second; a request that would wait
// longer than this is refused with the wait as its retry time.
export const ERU_MAX_QUEUE_WAIT_MS = 5000;
const STORE_TIMEOUT_MS = 1200;
const STORE_RETRY_AFTER_MS = 5000;

const QUOTA_SLOT = "eru-lookup";
const quotaKey = coordinationKey({
  scope: "api-ratelimit",
  slot: QUOTA_SLOT,
  suffix: "requests",
});
// In the deployment key's slot, so one script reads and writes both.
const organizationQuotaKey = (organizationId: SafeId<"organization">) =>
  coordinationKey({
    scope: "api-ratelimit",
    slot: QUOTA_SLOT,
    suffix: `requests:${organizationId}`,
  });

const GRANTED = 1;
const QUEUE_FULL = 0;
const DAY_SPENT = 2;
const SHARE_SPENT = 3;

// Each reservation takes the next free slot, one spacing after the latest,
// scored on the shared store's clock so every replica queues in one line.
// Replies {status, ms}: granted with the wait until its slot, or refused with
// the wait after which a retry can be granted.
const RESERVE = `
local key = KEYS[1]
local share_key = KEYS[2]
local cap = tonumber(ARGV[1])
local day = tonumber(ARGV[2])
local spacing = tonumber(ARGV[3])
local max_wait = tonumber(ARGV[4])
local share = tonumber(ARGV[6])
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
redis.call("ZREMRANGEBYSCORE", key, "-inf", now - day)
redis.call("ZREMRANGEBYSCORE", share_key, "-inf", now - day)
if redis.call("ZCARD", share_key) >= share then
  local oldest = redis.call("ZRANGE", share_key, 0, 0, "WITHSCORES")
  return {${String(SHARE_SPENT)}, math.max(1, tonumber(oldest[2]) + day - now)}
end
if redis.call("ZCARD", key) >= cap then
  local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
  return {${String(DAY_SPENT)}, math.max(1, tonumber(oldest[2]) + day - now)}
end
local slot = now
local latest = redis.call("ZRANGE", key, -1, -1, "WITHSCORES")
if latest[2] then
  slot = math.max(now, tonumber(latest[2]) + spacing)
end
if slot - now > max_wait then
  return {${String(QUEUE_FULL)}, slot - now - max_wait}
end
redis.call("ZADD", key, slot, ARGV[5])
redis.call("PEXPIRE", key, day + max_wait)
redis.call("ZADD", share_key, slot, ARGV[5])
redis.call("PEXPIRE", share_key, day + max_wait)
return {${String(GRANTED)}, slot - now}
`;

type Reservation =
  | { status: "granted"; waitMs: number }
  | {
      status: "queue_full" | "day_spent" | "share_spent";
      retryAfterMs: number;
    };

/** The same line, cap and shares for one process, for local development. */
export const createLocalEruRequestBudget = () => {
  let slots: { at: number; organizationId: SafeId<"organization"> }[] = [];
  return (now: number, organizationId: SafeId<"organization">): Reservation => {
    slots = slots.filter(({ at }) => at > now - DAY_IN_MS);
    const own = slots.filter((slot) => slot.organizationId === organizationId);
    const oldestOwn = own.at(0);
    if (
      oldestOwn !== undefined &&
      own.length >= ERU_MAX_ORGANIZATION_REQUESTS_PER_DAY
    ) {
      return {
        status: "share_spent",
        retryAfterMs: Math.max(1, oldestOwn.at + DAY_IN_MS - now),
      };
    }
    const oldest = slots.at(0)?.at;
    if (oldest !== undefined && slots.length >= ERU_MAX_REQUESTS_PER_DAY) {
      return {
        status: "day_spent",
        retryAfterMs: Math.max(1, oldest + DAY_IN_MS - now),
      };
    }
    const latest = slots.at(-1)?.at;
    const slot =
      latest === undefined ? now : Math.max(now, latest + ERU_SLOT_SPACING_MS);
    if (slot - now > ERU_MAX_QUEUE_WAIT_MS) {
      return {
        status: "queue_full",
        retryAfterMs: slot - now - ERU_MAX_QUEUE_WAIT_MS,
      };
    }
    slots.push({ at: slot, organizationId });
    return { status: "granted", waitMs: slot - now };
  };
};

const localBudget = createLocalEruRequestBudget();
const store = createAdmissionRedis();

const parseReply = (reply: unknown): Reservation | null => {
  if (!Array.isArray(reply) || reply.length !== 2) {
    return null;
  }
  const status: unknown = reply[0];
  const ms: unknown = reply[1];
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0) {
    return null;
  }
  switch (status) {
    case GRANTED:
      return { status: "granted", waitMs: ms };
    case QUEUE_FULL:
      return { status: "queue_full", retryAfterMs: Math.max(1, ms) };
    case DAY_SPENT:
      return { status: "day_spent", retryAfterMs: Math.max(1, ms) };
    case SHARE_SPENT:
      return { status: "share_spent", retryAfterMs: Math.max(1, ms) };
    default:
      return null;
  }
};

const RATE_LIMITED_MESSAGE = {
  day_spent: "The energy licence register's daily request allowance is spent.",
  share_spent:
    "This organization's daily share of energy licence register requests is spent.",
  queue_full: "The energy licence register is serving other lookups.",
} as const satisfies Record<Exclude<Reservation["status"], "granted">, string>;

const rateLimited = (
  reservation: Exclude<Reservation, { status: "granted" }>,
) =>
  new HandlerError({
    status: 429,
    code: "rate_limited",
    message: RATE_LIMITED_MESSAGE[reservation.status],
    hint: "Retry the licence lookup after retryAfterMs.",
    retryable: true,
    retryAfterMs: reservation.retryAfterMs,
  });

const unavailable = () =>
  new HandlerError({
    status: 503,
    code: "upstream_unavailable",
    message: "Energy licence register capacity could not be verified.",
    hint: "Retry the licence lookup after retryAfterMs.",
    retryable: true,
    retryAfterMs: STORE_RETRY_AFTER_MS,
  });

type ReserveEruRequestOptions = {
  /** The organization whose daily share the request is taken from. */
  organizationId: SafeId<"organization">;
  testEnvironment?: boolean;
  local?: boolean;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  reserveLocal?: ReturnType<typeof createLocalEruRequestBudget>;
  connect?: AdmissionRedisReady;
};

const reserveShared = async (
  connect: AdmissionRedisReady,
  organizationId: SafeId<"organization">,
  now: () => number,
): Promise<Result<Reservation, HandlerError>> => {
  let replyMs = 0;
  const sent = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () => {
          const client = await resolveAdmissionRedisClient(connect);
          if (client.isErr()) {
            return client;
          }
          const sentAt = now();
          const reply = await sendAdmissionRedisCommand(client.value, [
            RESERVE,
            "2",
            quotaKey,
            organizationQuotaKey(organizationId),
            String(ERU_MAX_REQUESTS_PER_DAY),
            String(DAY_IN_MS),
            String(ERU_SLOT_SPACING_MS),
            String(ERU_MAX_QUEUE_WAIT_MS),
            Bun.randomUUIDv7(),
            String(ERU_MAX_ORGANIZATION_REQUESTS_PER_DAY),
          ]);
          replyMs = now() - sentAt;
          return reply;
        },
        { label: "ERU request budget", timeoutMs: STORE_TIMEOUT_MS },
      ),
    catch: unavailable,
  });
  if (sent.isErr()) {
    return sent;
  }
  const reservation = sent.value.isOk() ? parseReply(sent.value.value) : null;
  // A late reply cannot tell how late its request would leave; its slot
  // stays spent and unused.
  return reservation === null || replyMs > ERU_RESERVATION_REPLY_MAX_MS
    ? Result.err(unavailable())
    : Result.ok(reservation);
};

/**
 * Claim the next deployment-wide slot, inside the organization's daily
 * share, immediately before one request to the licence register, waiting for
 * it when another call holds the current one. A store that cannot answer
 * refuses the request: neither cap is ever assumed.
 */
export const reserveEruRequest = async ({
  organizationId,
  testEnvironment = isLocalTestRun(),
  local = isLocalDevOpen(),
  now = () => performance.now(),
  wait = sleep,
  reserveLocal = localBudget,
  connect = store.ready,
}: ReserveEruRequestOptions): Promise<Result<void, HandlerError>> => {
  if (testEnvironment && local) {
    return Result.ok();
  }
  const reserved = local
    ? Result.ok(reserveLocal(now(), organizationId))
    : await reserveShared(connect, organizationId, now);
  if (reserved.isErr()) {
    return reserved;
  }
  const reservation = reserved.value;
  if (reservation.status !== "granted") {
    return Result.err(rateLimited(reservation));
  }
  if (reservation.waitMs > 0) {
    await wait(reservation.waitMs);
  }
  return Result.ok();
};
