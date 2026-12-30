import { panic, Result } from "better-result";
import * as v from "valibot";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import type { CoordinationKey } from "@stll/redis-config/keys";

import {
  createAdmissionRedis,
  resolveAdmissionRedisClient,
  sendAdmissionRedisCommand,
} from "@/api/lib/admission-redis";
import type {
  AdmissionRedisClient,
  AdmissionRedisReady,
} from "@/api/lib/admission-redis";
import { detached } from "@/api/lib/analytics/capture";
import { ActionAdmissionError } from "@/api/lib/errors/action-admission-error";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

import {
  ACTION_PERIOD_ACQUIRE_SCRIPT,
  ACTION_SERVICE_DEADLINE_SCRIPT,
} from "./action-period-budget";
import { withCommandTimeout } from "./redis-command-timeout";

/**
 * How long a caller waits for the store, for every admission command alike: a
 * release gets as long as the acquire it undoes.
 */
export const ADMISSION_COMMAND_TIMEOUT_MS = 500;
const RENEW_FAILURE = failureSink({
  event: "action_admission.renew_failed",
  expected: [],
});
const RELEASE_FAILURE = failureSink({
  event: "action_admission.release_failed",
  expected: [],
});
export const admissionRedis = createAdmissionRedis();

export type AdmissionTiming = {
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => () => void;
};
export const defaultAdmissionTiming: AdmissionTiming = {
  now: () => performance.now(),
  schedule: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

type AdmissionCommandOptions = {
  script: string;
  keys: CoordinationKey[];
  args: string[];
  redis?: AdmissionRedisClient | undefined;
  redisReady?: AdmissionRedisReady | undefined;
  scheduleTimeout?: ScheduleTimeout | undefined;
  /** Handed a command given up on; it may still take effect in the store. */
  onAbandoned?: (command: Promise<unknown>) => void;
};
export const executeAdmissionCommand = async ({
  script,
  keys,
  args,
  redis,
  redisReady = admissionRedis.ready,
  scheduleTimeout,
  onAbandoned,
}: AdmissionCommandOptions): Promise<Result<unknown, ActionAdmissionError>> => {
  const bounds = {
    commandTimeoutMs: ADMISSION_COMMAND_TIMEOUT_MS,
    ...(scheduleTimeout === undefined ? {} : { scheduleTimeout }),
  };
  const outcome = await Result.tryPromise({
    try: async () => {
      const connected =
        redis === undefined
          ? await withCommandTimeout({
              ...bounds,
              command: resolveAdmissionRedisClient(redisReady),
              label: "action-admission-redis-connect",
            })
          : Result.ok(redis);
      if (Result.isError(connected)) {
        return connected;
      }
      return await withCommandTimeout({
        ...bounds,
        command: sendAdmissionRedisCommand(connected.value, [
          script,
          String(keys.length),
          ...keys,
          ...args,
        ]),
        label: "action-admission-redis-command",
        onAbandoned,
      });
    },
    catch: (error: unknown) => error,
  });
  const result = Result.isError(outcome) ? outcome : outcome.value;
  if (Result.isError(result)) {
    const cause = result.error;
    return Result.err(
      ActionAdmissionError.is(cause)
        ? cause
        : new ActionAdmissionError({
            message: "Action admission is unavailable",
            reason: "store_unavailable",
            cause,
          }),
    );
  }
  return Result.ok(result.value);
};

const busyReplySchema = v.tuple([
  v.literal(0),
  v.pipe(v.number(), v.integer(), v.minValue(1)),
]);
export const concurrencyBusyError = (
  retryAfterMs: number,
  queue?: "public_read",
) =>
  new ActionAdmissionError({
    message: "Concurrent action limit reached",
    ...(queue && { queue }),
    reason: "busy",
    retryAfterMs,
  });
export const concurrencyBusyRefusal = (
  reply: unknown,
  queue?: "public_read",
) =>
  v.is(busyReplySchema, reply) ? concurrencyBusyError(reply[1], queue) : null;

// Both keys share the organization hash slot. The operation admits to both
// pools atomically, then expires even if the process dies before release.
// Redis supplies time so clocks on separate API hosts cannot expire one
// another's live leases.
export const ACQUIRE_SCRIPT = `
local clock = redis.call("TIME")
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
${ACTION_SERVICE_DEADLINE_SCRIPT}
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)
redis.call("ZREMRANGEBYSCORE", KEYS[2], "-inf", now)
if redis.call("ZCARD", KEYS[1]) >= tonumber(ARGV[2]) or redis.call("ZCARD", KEYS[2]) >= tonumber(ARGV[3]) then
  local retry = 0
  for i = 1, 2 do
    local limit = tonumber(ARGV[i + 1])
    if redis.call("ZCARD", KEYS[i]) >= limit then
      local oldest = redis.call("ZRANGE", KEYS[i], 0, 0, "WITHSCORES")
      retry = math.max(retry, tonumber(oldest[2]) - now)
    end
  end
  return {0, math.max(1, retry)}
end
${ACTION_PERIOD_ACQUIRE_SCRIPT}
redis.call("ZADD", KEYS[1], now + tonumber(ARGV[1]), ARGV[4])
redis.call("ZADD", KEYS[2], now + tonumber(ARGV[1]), ARGV[4])
redis.call("PEXPIRE", KEYS[1], ARGV[1])
redis.call("PEXPIRE", KEYS[2], ARGV[1])
return 1
`;

/** Reply marker of `QUEUED_ACQUIRE_SCRIPT`: no slot, but a place in the line. */
const WAITING_REPLY = 2;

/**
 * One pool whose callers may wait for a slot. KEYS, in one hash slot: the
 * leases, the line, and until when each place in it lives. ARGV: lease ms,
 * slots, lease id, place ms, line length, retry cap ms.
 *
 * A refusal's retry is the time until the oldest entry expires, never more than
 * the retry cap. A held lease is renewed while its work runs, so its expiry
 * stays about a lease ahead and says nothing about when the work ends; the cap
 * is the pool's own estimate of that.
 *
 * The store hands out the order: a first attempt stands behind everyone in the
 * line, so arrival does not depend on any caller's clock or id. An attempt
 * takes a slot only when more are free than waiters stand ahead of it, which
 * holds for a new arrival as well.
 *
 * A place is kept alive by its own attempts: one that stops asking loses it
 * after `place ms`, so a dead process cannot hold up the line; a waiter that
 * comes back later than that joins at the end. `place ms` of zero does not
 * wait: the attempt takes a slot or leaves the line.
 *
 * A failed script keeps what it already wrote. So a place is written before
 * its rank, and a rank without a place is dropped: no rank outlives the entry
 * that expires it.
 */
export const QUEUED_ACQUIRE_SCRIPT = `
local clock = redis.call("TIME")
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", now)
for _, id in ipairs(redis.call("ZRANGEBYSCORE", KEYS[3], "-inf", now)) do
  redis.call("ZREM", KEYS[2], id)
  redis.call("ZREM", KEYS[3], id)
end
-- A place is written first and removed last. Recover a lost expiry key.
if redis.call("ZCARD", KEYS[3]) ~= redis.call("ZCARD", KEYS[2]) then
  for _, id in ipairs(redis.call("ZRANGE", KEYS[2], 0, -1)) do
    if not redis.call("ZSCORE", KEYS[3], id) then
      redis.call("ZREM", KEYS[2], id)
    end
  end
end
local active = redis.call("ZCARD", KEYS[1])
local length = redis.call("ZCARD", KEYS[2])
local rank = redis.call("ZRANK", KEYS[2], ARGV[3])
local ahead = rank or length
if active + ahead < tonumber(ARGV[2]) then
  redis.call("ZREM", KEYS[2], ARGV[3])
  redis.call("ZREM", KEYS[3], ARGV[3])
  redis.call("ZADD", KEYS[1], now + tonumber(ARGV[1]), ARGV[3])
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
  return 1
end
local held = KEYS[1]
if active == 0 then
  held = KEYS[3]
end
local oldest = redis.call("ZRANGE", held, 0, 0, "WITHSCORES")
local retry = math.max(1, math.min(tonumber(ARGV[6]), (tonumber(oldest[2]) or now) - now))
if tonumber(ARGV[4]) > 0 and (rank or length < tonumber(ARGV[5])) then
  redis.call("ZADD", KEYS[3], now + tonumber(ARGV[4]), ARGV[3])
  redis.call("PEXPIRE", KEYS[3], ARGV[4])
  if not rank then
    local last = redis.call("ZRANGE", KEYS[2], -1, -1, "WITHSCORES")
    redis.call("ZADD", KEYS[2], (tonumber(last[2]) or 0) + 1, ARGV[3])
  end
  redis.call("PEXPIRE", KEYS[2], ARGV[4])
  return {${WAITING_REPLY}, retry}
end
redis.call("ZREM", KEYS[2], ARGV[3])
redis.call("ZREM", KEYS[3], ARGV[3])
return {0, retry}
`;

const waitingReplySchema = v.tuple([
  v.literal(WAITING_REPLY),
  v.pipe(v.number(), v.integer(), v.minValue(1)),
]);

/** The refusal a waiter answers with if its wait ends without a slot. */
export const concurrencyWaitingRefusal = (reply: unknown) =>
  v.is(waitingReplySchema, reply)
    ? concurrencyBusyError(reply[1], "public_read")
    : null;

export const RENEW_SCRIPT = `
local clock = redis.call("TIME")
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
local orgExpiry = redis.call("ZSCORE", KEYS[1], ARGV[1])
local userExpiry = redis.call("ZSCORE", KEYS[2], ARGV[1])
if orgExpiry == false or userExpiry == false or tonumber(orgExpiry) <= now or tonumber(userExpiry) <= now then
  return 0
end
redis.call("ZADD", KEYS[1], now + tonumber(ARGV[2]), ARGV[1])
redis.call("ZADD", KEYS[2], now + tonumber(ARGV[2]), ARGV[1])
redis.call("PEXPIRE", KEYS[1], ARGV[2])
redis.call("PEXPIRE", KEYS[2], ARGV[2])
return 1
`;

export const RESERVE_PERIOD_SCRIPT = `
local clock = redis.call("TIME")
local now = clock[1] * 1000 + math.floor(clock[2] / 1000)
${ACTION_SERVICE_DEADLINE_SCRIPT}
local orgExpiry = redis.call("ZSCORE", KEYS[1], ARGV[4])
local userExpiry = redis.call("ZSCORE", KEYS[2], ARGV[4])
if orgExpiry == false or userExpiry == false or tonumber(orgExpiry) <= now or tonumber(userExpiry) <= now then
  return -2
end
${ACTION_PERIOD_ACQUIRE_SCRIPT}
return 1
`;

export const RELEASE_SCRIPT = `
for _, key in ipairs(KEYS) do
  redis.call("ZREM", key, ARGV[1])
end
return 1
`;

const settledAdmissionOutcome = <T>(
  outcome: Result<T, unknown>,
  signal: AbortSignal,
) => {
  // A settled success may already have committed or charged. Losing the lease
  // cannot replace it with an infrastructure error that invites duplicate work.
  if (
    Result.isError(outcome) &&
    signal.aborted &&
    (outcome.error === signal.reason ||
      (outcome.error instanceof Error && outcome.error.name === "AbortError"))
  ) {
    return Result.err(signal.reason);
  }
  return outcome;
};

export type LeaseDegradation = {
  phase: "renewal" | "release";
  reason: "unavailable" | "invalid_reply" | "lease_uncertain";
};

type LeaseAvailabilityPolicy =
  | { type: "required" }
  | {
      type: "best_effort";
      /** `cause` is the store failure behind an `unavailable` event. */
      onDegraded: (event: LeaseDegradation, cause?: unknown) => void;
      onLost: () => void;
    };

type AcquiredConcurrencyLeaseOptions<T> = {
  availability: LeaseAvailabilityPolicy;
  leaseMs: number;
  leaseId: string;
  initialAttemptAt: number;
  timing: AdmissionTiming;
  execute: (
    script: string,
    args: string[],
  ) => Promise<Result<unknown, ActionAdmissionError>>;
  run: (signal: AbortSignal) => Promise<T>;
};

// Work must settle before release, including after cancellation or lease loss.
export const withAcquiredConcurrencyLease = async <T>({
  availability,
  leaseMs,
  leaseId,
  initialAttemptAt,
  timing,
  execute,
  run,
}: AcquiredConcurrencyLeaseOptions<T>): Promise<Result<T, unknown>> => {
  let leaseDeadline = initialAttemptAt + leaseMs;
  const controller = new AbortController();
  let leaseState: "active" | "degraded" | "lost" = "active";
  let renewalFailure: ActionAdmissionError | null = null;
  let stopped = false;
  let cancelScheduled: () => void = () => undefined;
  // oxlint-disable-next-line no-retained-promise/no-retained-promise -- one lease's own renewal; only that lease's holder awaits it
  let renewal: Promise<void> | null = null;

  const loseLease = () => {
    if (leaseState !== "active") {
      return;
    }
    if (stopped) {
      if (availability.type === "best_effort") {
        leaseState = "lost";
        availability.onLost();
      }
      return;
    }
    const leaseLost =
      renewalFailure ??
      new ActionAdmissionError({
        message: "Action lease was lost",
        reason: "lease_lost",
      });
    leaseState = "lost";
    cancelScheduled();
    if (availability.type === "best_effort") {
      availability.onLost();
    }
    controller.abort(leaseLost);
  };

  const degrade = (event: LeaseDegradation, cause?: unknown) => {
    if (leaseState !== "active") {
      return;
    }
    if (availability.type !== "best_effort") {
      panic("Required leases cannot degrade");
    }
    leaseState = "degraded";
    cancelScheduled();
    availability.onDegraded(event, cause);
  };

  const deadline = () => {
    if (availability.type === "best_effort") {
      degrade({ phase: "renewal", reason: "lease_uncertain" });
      return;
    }
    loseLease();
  };

  const scheduleRenewal = (delayMs: number) => {
    if (!stopped && leaseState === "active") {
      cancelScheduled = timing.schedule(() => {
        renewal = Result.tryPromise({
          try: renew,
          catch: (error: unknown) => error,
        })
          .then((outcome) => {
            if (Result.isError(outcome)) {
              if (availability.type === "best_effort") {
                degrade(
                  { phase: "renewal", reason: "unavailable" },
                  outcome.error,
                );
              } else {
                renewalFailure = ActionAdmissionError.is(outcome.error)
                  ? outcome.error
                  : new ActionAdmissionError({
                      message: "Action admission is unavailable",
                      reason: "store_unavailable",
                      cause: outcome.error,
                    });
                observeFailure(outcome.error, { sink: RENEW_FAILURE });
                loseLease();
              }
            }
            return undefined;
          })
          .finally(() => {
            renewal = null;
          });
      }, delayMs);
    }
  };

  const renew = async () => {
    const attemptAt = timing.now();
    if (attemptAt >= leaseDeadline) {
      deadline();
      return;
    }
    const result = await execute(RENEW_SCRIPT, [leaseId, String(leaseMs)]);
    if (Result.isOk(result)) {
      if (result.value === 0) {
        renewalFailure = null;
        loseLease();
        return;
      }
      if (result.value !== 1) {
        if (availability.type === "best_effort") {
          degrade({ phase: "renewal", reason: "invalid_reply" });
        } else {
          renewalFailure = new ActionAdmissionError({
            message: "Action admission returned an invalid response",
            reason: "store_unavailable",
          });
          loseLease();
        }
        return;
      }
      renewalFailure = null;
      leaseDeadline = attemptAt + leaseMs;
      scheduleRenewal(Math.max(1, Math.floor(leaseMs / 2)));
      return;
    }
    if (availability.type === "best_effort") {
      degrade({ phase: "renewal", reason: "unavailable" }, result.error);
      return;
    }
    renewalFailure = result.error;
    observeFailure(result.error, { sink: RENEW_FAILURE });
    const remaining = leaseDeadline - timing.now();
    if (remaining <= 0) {
      loseLease();
      return;
    }
    scheduleRenewal(Math.max(1, Math.min(Math.floor(leaseMs / 4), remaining)));
  };

  if (timing.now() >= leaseDeadline) {
    deadline();
  } else {
    scheduleRenewal(Math.max(1, Math.floor(leaseMs / 2)));
  }

  const giveBack = async () => {
    await Promise.resolve(renewal);
    const released = await execute(RELEASE_SCRIPT, [leaseId]);
    if (Result.isError(released)) {
      // The lease expires on its own. A release outage must not make a
      // completed action look retryable and invite duplicate side effects.
      if (availability.type === "best_effort") {
        availability.onDegraded(
          { phase: "release", reason: "unavailable" },
          released.error,
        );
      } else {
        observeFailure(released.error, { sink: RELEASE_FAILURE });
      }
    } else if (released.value !== 1 && availability.type === "best_effort") {
      availability.onDegraded({ phase: "release", reason: "invalid_reply" });
    }
  };

  let outcome: Result<T, unknown>;
  try {
    outcome = await Result.tryPromise({
      try: async () => await run(controller.signal),
      catch: (error: unknown) => error,
    });
  } finally {
    stopped = true;
    cancelScheduled();
    if (availability.type === "best_effort") {
      // A slow store must not hold the answer; the lease expires without it.
      detached(giveBack, "concurrency-lease.release");
    } else {
      await giveBack();
    }
  }
  return settledAdmissionOutcome(outcome, controller.signal);
};
