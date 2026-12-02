import { Result } from "better-result";

import { DAY_IN_MS } from "@stll/time";

import { deployedPublisherGateClient } from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { coordinationKey } from "@/api/lib/redis-keys";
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

let localReservations: number[] = [];

const reserveLocal = (now: number): boolean => {
  localReservations = localReservations.filter((at) => at > now - DAY_IN_MS);
  if (
    localReservations.length >= MAX_REQUESTS_PER_DAY ||
    localReservations.filter((at) => at > now - SHORT_WINDOW_MS).length >=
      MAX_REQUESTS_PER_SHORT_WINDOW
  ) {
    return false;
  }
  localReservations.push(now);
  return true;
};

const notAvailable = (message: string) =>
  new HandlerError({
    code: "upstream_unavailable",
    status: 503,
    message,
    retryable: true,
  });

type ReserveRequestOptions = {
  testEnvironment?: boolean;
  local?: boolean;
  now?: () => number;
  connect?: typeof deployedPublisherGateClient;
};

export const reserveOrsrRequest = async ({
  testEnvironment = isLocalTestRun(),
  local = isLocalDevOpen(),
  now = () => performance.now(),
  connect = deployedPublisherGateClient,
}: ReserveRequestOptions = {}): Promise<void> => {
  if (testEnvironment && local) {
    return;
  }
  if (local) {
    if (!reserveLocal(now())) {
      throw notAvailable("ORSR is busy. Retry the register lookup later.");
    }
    return;
  }
  const reserved = await Result.tryPromise({
    try: async () =>
      await withTimeout(
        async () => {
          const client = await connect();
          return await client.send("EVAL", [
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
    catch: () => notAvailable("ORSR availability could not be verified."),
  });
  if (reserved.isErr()) {
    throw reserved.error;
  }
  if (reserved.value !== 1) {
    throw notAvailable("ORSR is busy. Retry the register lookup later.");
  }
};
