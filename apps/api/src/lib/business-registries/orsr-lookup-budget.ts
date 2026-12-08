import { Result } from "better-result";

import { coordinationKey } from "@stll/redis-config/keys";
import { DAY_IN_MS } from "@stll/time";

import {
  type AdmissionRedisReady,
  createAdmissionRedis,
  resolveAdmissionRedisClient,
  sendAdmissionRedisCommand,
} from "@/api/lib/admission-redis";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { withTimeout } from "@/api/lib/with-timeout";
import { isLocalDevOpen, isLocalTestRun } from "@/api/runtime-mode";

const MAX_REQUESTS_PER_DAY = 100;
const MAX_REQUESTS_PER_SHORT_WINDOW = 5;
const SHORT_WINDOW_MS = 30_000;
const STORE_TIMEOUT_MS = 1200;

const quotaKey = coordinationKey({
  scope: "api-ratelimit",
  slot: "orsr-lookup",
  suffix: "requests",
});

// Claim capacity immediately before each fetch. Score on the shared store's
// clock so all replicas count the same two rolling windows.
const RESERVE = `
local key = KEYS[1]
local day = tonumber(ARGV[2])
local clock = redis.call("TIME")
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
redis.call("ZREMRANGEBYSCORE", key, "-inf", now - day)
local recent = redis.call("ZCOUNT", key, "(" .. (now - tonumber(ARGV[4])), "+inf")
if redis.call("ZCARD", key) >= tonumber(ARGV[1]) or recent >= tonumber(ARGV[3]) then
  return 0
end
redis.call("ZADD", key, now, ARGV[5])
redis.call("PEXPIRE", key, day)
return 1
`;

export const createLocalOrsrRequestBudget = () => {
  let reservations: number[] = [];
  return (now: number): boolean => {
    reservations = reservations.filter((at) => at > now - DAY_IN_MS);
    if (
      reservations.length >= MAX_REQUESTS_PER_DAY ||
      reservations.filter((at) => at > now - SHORT_WINDOW_MS).length >=
        MAX_REQUESTS_PER_SHORT_WINDOW
    ) {
      return false;
    }
    reservations.push(now);
    return true;
  };
};

const localBudget = createLocalOrsrRequestBudget();

const notAvailable = (message: string) =>
  new HandlerError({
    code: "upstream_unavailable",
    status: 503,
    message,
    retryable: true,
  });

const store = createAdmissionRedis();
const busy = () =>
  notAvailable("ORSR is busy. Retry the register lookup later.");

type ReserveRequestOptions = {
  testEnvironment?: boolean;
  local?: boolean;
  now?: () => number;
  reserveLocal?: ReturnType<typeof createLocalOrsrRequestBudget>;
  connect?: AdmissionRedisReady;
};

export const reserveOrsrRequest = async ({
  testEnvironment = isLocalTestRun(),
  local = isLocalDevOpen(),
  now = () => performance.now(),
  reserveLocal = localBudget,
  connect = store.ready,
}: ReserveRequestOptions = {}): Promise<Result<void, HandlerError>> => {
  if (testEnvironment && local) {
    return Result.ok();
  }
  if (local) {
    return reserveLocal(now()) ? Result.ok() : Result.err(busy());
  }
  const unavailable = () =>
    notAvailable("ORSR availability could not be verified.");
  const reserved = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () => {
          const client = await resolveAdmissionRedisClient(connect);
          if (client.isErr()) {
            return Result.err(client.error);
          }
          return await sendAdmissionRedisCommand(client.value, [
            RESERVE,
            "1",
            quotaKey,
            String(MAX_REQUESTS_PER_DAY),
            String(DAY_IN_MS),
            String(MAX_REQUESTS_PER_SHORT_WINDOW),
            String(SHORT_WINDOW_MS),
            Bun.randomUUIDv7(),
          ]);
        },
        { label: "ORSR lookup budget", timeoutMs: STORE_TIMEOUT_MS },
      ),
    catch: unavailable,
  });
  if (reserved.isErr()) {
    return Result.err(reserved.error);
  }
  if (reserved.value.isErr()) {
    return Result.err(unavailable());
  }
  return reserved.value.value === 1 ? Result.ok() : Result.err(busy());
};
