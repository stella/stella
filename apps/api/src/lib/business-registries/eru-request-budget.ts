import { Result } from "better-result";

import { sleep } from "@stll/concurrency/sleep";
import { DAY_IN_MS } from "@stll/time";

import {
  type AdmissionRedisReady,
  createAdmissionRedis,
  resolveAdmissionRedisClient,
  sendAdmissionRedisCommand,
} from "@/api/lib/admission-redis";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { coordinationKey } from "@/api/lib/redis-keys";
import { withTimeout } from "@/api/lib/with-timeout";
import { isLocalDevOpen, isLocalTestRun } from "@/api/runtime-mode";

// The licence register is a public site with no published terms of use and
// is read on demand only, so the whole deployment stays well below what a
// person clicking through it would send: one request a second, and at most
// 300 a day (about 40 full lookups at the 2 + 5 requests one call can make).
export const ERU_REQUEST_SPACING_MS = 1000;
export const ERU_MAX_REQUESTS_PER_DAY = 300;
// Concurrent calls queue for the next free second; a request that would wait
// longer than this is refused with the wait as its retry time.
export const ERU_MAX_QUEUE_WAIT_MS = 5000;
const STORE_TIMEOUT_MS = 1200;
const STORE_RETRY_AFTER_MS = 5000;

const quotaKey = coordinationKey({
  scope: "api-ratelimit",
  slot: "eru-lookup",
  suffix: "requests",
});

const GRANTED = 1;
const QUEUE_FULL = 0;
const DAY_SPENT = 2;

// Each reservation takes the next free slot, one spacing after the latest,
// scored on the shared store's clock so every replica queues in one line.
// Replies {status, ms}: granted with the wait until its slot, or refused with
// the wait after which a retry can be granted.
const RESERVE = `
local key = KEYS[1]
local cap = tonumber(ARGV[1])
local day = tonumber(ARGV[2])
local spacing = tonumber(ARGV[3])
local max_wait = tonumber(ARGV[4])
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
redis.call("ZREMRANGEBYSCORE", key, "-inf", now - day)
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
return {${String(GRANTED)}, slot - now}
`;

type Reservation =
  | { status: "granted"; waitMs: number }
  | { status: "queue_full" | "day_spent"; retryAfterMs: number };

/** The same line and cap for one process, for local development. */
export const createLocalEruRequestBudget = () => {
  let slots: number[] = [];
  return (now: number): Reservation => {
    slots = slots.filter((at) => at > now - DAY_IN_MS);
    const oldest = slots.at(0);
    if (oldest !== undefined && slots.length >= ERU_MAX_REQUESTS_PER_DAY) {
      return {
        status: "day_spent",
        retryAfterMs: Math.max(1, oldest + DAY_IN_MS - now),
      };
    }
    const latest = slots.at(-1);
    const slot =
      latest === undefined
        ? now
        : Math.max(now, latest + ERU_REQUEST_SPACING_MS);
    if (slot - now > ERU_MAX_QUEUE_WAIT_MS) {
      return {
        status: "queue_full",
        retryAfterMs: slot - now - ERU_MAX_QUEUE_WAIT_MS,
      };
    }
    slots.push(slot);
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
    default:
      return null;
  }
};

const rateLimited = (
  reservation: Exclude<Reservation, { status: "granted" }>,
) =>
  new HandlerError({
    status: 429,
    code: "rate_limited",
    message:
      reservation.status === "day_spent"
        ? "The energy licence register's daily request allowance is spent."
        : "The energy licence register is serving other lookups.",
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
  testEnvironment?: boolean;
  local?: boolean;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  reserveLocal?: ReturnType<typeof createLocalEruRequestBudget>;
  connect?: AdmissionRedisReady;
};

const reserveShared = async (
  connect: AdmissionRedisReady,
): Promise<Result<Reservation, HandlerError>> => {
  const sent = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () => {
          const client = await resolveAdmissionRedisClient(connect);
          return client.isErr()
            ? client
            : await sendAdmissionRedisCommand(client.value, [
                RESERVE,
                "1",
                quotaKey,
                String(ERU_MAX_REQUESTS_PER_DAY),
                String(DAY_IN_MS),
                String(ERU_REQUEST_SPACING_MS),
                String(ERU_MAX_QUEUE_WAIT_MS),
                Bun.randomUUIDv7(),
              ]);
        },
        { label: "ERU request budget", timeoutMs: STORE_TIMEOUT_MS },
      ),
    catch: unavailable,
  });
  if (sent.isErr()) {
    return sent;
  }
  const reservation = sent.value.isOk() ? parseReply(sent.value.value) : null;
  return reservation === null
    ? Result.err(unavailable())
    : Result.ok(reservation);
};

/**
 * Claim the next deployment-wide slot immediately before one request to the
 * licence register, waiting for it when another call holds the current one.
 * A store that cannot answer refuses the request: the cap is never assumed.
 */
export const reserveEruRequest = async ({
  testEnvironment = isLocalTestRun(),
  local = isLocalDevOpen(),
  now = () => performance.now(),
  wait = sleep,
  reserveLocal = localBudget,
  connect = store.ready,
}: ReserveEruRequestOptions = {}): Promise<Result<void, HandlerError>> => {
  if (testEnvironment && local) {
    return Result.ok();
  }
  const reserved = local
    ? Result.ok(reserveLocal(now()))
    : await reserveShared(connect);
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
