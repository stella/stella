import type { Middleware } from "@/api/http/route";
import { API_RATE_LIMITS } from "@/api/lib/limits";
import { composeRateLimits, rateLimit } from "@/api/lib/rate-limit/rate-limit";
import { createRedisRateLimit } from "@/api/lib/rate-limit/redis-context";

/**
 * The ceiling per address for requests whose credential is about to be looked
 * up. Every instance counts in one scope, so no route opens a second one.
 */
export const createSignedInAddressBudget = (
  createRedisBinding: typeof createRedisRateLimit = createRedisRateLimit,
): Middleware =>
  rateLimit({
    duration: API_RATE_LIMITS.apiSignedInAddress.duration,
    max: API_RATE_LIMITS.apiSignedInAddress.max,
    budget: { name: "api.signed_in.address", keyKind: "address" },
    ...createRedisBinding({
      failurePolicy: "fail_open_local",
      scope: "api-signed-in",
    }),
  });

/**
 * Puts the ceiling in front of a budget whose key comes from the stored
 * session: the lookup happens only for a request the ceiling let through.
 */
export const behindSignedInAddressBudget = (
  budget: Middleware,
  ceiling: Middleware = createSignedInAddressBudget(),
): Middleware =>
  composeRateLimits(
    [ceiling, budget],
    async (ctx, inner) =>
      await ceiling(ctx, async () => await budget(ctx, inner)),
  );
