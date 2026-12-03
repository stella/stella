import { Result } from "better-result";

import type { LookupOptions } from "@stll/business-registries/ares";

import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { InMemoryRateLimitContext } from "@/api/lib/rate-limit/rate-limit";
import { RedisRateLimitContext } from "@/api/lib/rate-limit/redis-context";
import { isLocalDevOpen, isLocalTestRun } from "@/api/runtime-mode";

const MINUTE_MS = 60_000;
// ARES allows 500 requests per minute across all its services. Optional RŽP
// enrichment takes at most 100 of them; user-initiated base lookups and search
// are not capped here.
const RZP_REQUESTS_PER_MINUTE = 100;
const RZP_QUOTA_KEY = "business-registry:ares:rzp";
const RZP_QUOTA_FAILURE = failureSink({
  event: "businessregistries.ares.rzp_budget_failed",
  expected: [],
});
let counter: InMemoryRateLimitContext | RedisRateLimitContext | undefined;
const getCounter = () =>
  (counter ??= isLocalDevOpen()
    ? new InMemoryRateLimitContext()
    : new RedisRateLimitContext({ failurePolicy: "fail_closed" }));

type RzpRateLimitCounter = Pick<
  InMemoryRateLimitContext | RedisRateLimitContext,
  "increment"
>;
type RzpRequestReservation = Awaited<
  ReturnType<NonNullable<LookupOptions["rzp"]>["reserveRequest"]>
>;

export const reserveAresRzpRequest = async (
  rateLimit?: RzpRateLimitCounter,
): Promise<RzpRequestReservation> => {
  if (rateLimit === undefined && isLocalDevOpen() && isLocalTestRun()) {
    return "reserved";
  }
  const reservation = await Result.tryPromise({
    try: async () =>
      (rateLimit ?? getCounter()).increment(RZP_QUOTA_KEY, MINUTE_MS),
    catch: (error) => error,
  });
  if (reservation.isErr()) {
    observeFailure(reservation.error, { sink: RZP_QUOTA_FAILURE });
    return "budget_unavailable";
  }
  return reservation.value.count <= RZP_REQUESTS_PER_MINUTE
    ? "reserved"
    : "limit_reached";
};
