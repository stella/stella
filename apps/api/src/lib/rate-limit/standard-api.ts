import { panic, Result } from "better-result";

import { env } from "@/api/env";
import type { RequestContext } from "@/api/http/context";
import type { Middleware } from "@/api/http/route";
import type { SafeId } from "@/api/lib/branded-types";
import { API_RATE_LIMITS } from "@/api/lib/limits";
import type { RateLimitOptions } from "@/api/lib/rate-limit/contracts";
import { composeRateLimits, rateLimit } from "@/api/lib/rate-limit/rate-limit";
import { createRedisRateLimit } from "@/api/lib/rate-limit/redis-context";

const USER_SCOPE = "api-user";

/** How the budget learns who sent a request. */
export type ApiCallerReader = {
  /** Whether the request carries a session or an access token, unchecked. */
  carriesCredential: (request: Request) => Promise<boolean>;
  /** The user the credential proves, or null when it proves nobody. */
  readUserId: (
    request: Request,
  ) => Promise<Result<SafeId<"user"> | null, unknown>>;
};

// Imported on first use: auth loads the whole auth server, which a module that
// only mounts this budget does not need.
const authenticatedCaller: ApiCallerReader = {
  carriesCredential: async (request) => {
    const { carriesUserCredential } = await import("@/api/lib/auth");
    return await carriesUserCredential(request);
  },
  readUserId: async (request) => {
    const { readVerifiedUserId } = await import("@/api/lib/auth");
    return await readVerifiedUserId(request);
  },
};

type StandardApiBudgetOptions = {
  caller?: ApiCallerReader;
  createRedisBinding?: typeof createRedisRateLimit;
  /** Count the request by address alone, whoever sent it. */
  isAddressOnly?: (ctx: RequestContext) => boolean;
  skip?: NonNullable<RateLimitOptions["skip"]>;
};

/**
 * The standard `/v1` API budget.
 *
 * An office shares one address, so a signed-in request counts for its user:
 *
 * 1. Without a credential: the address budget.
 * 2. With one: a higher address ceiling first, so invented credentials cannot
 *    cause unlimited lookups. Then the credential is verified.
 * 3. Verified: the user's budget, whatever the session, device or
 *    organization. Not verified: the address budget, as in 1.
 *
 * Some routes are mounted at the root with their own `/v1/...` prefix rather
 * than inside the `/v1` mount. Every instance counts in the same scopes, so a
 * caller cannot bypass or double a budget by choosing one path over another.
 * `handlers/api-rate-limit-census.test.ts` fails on a `/v1` route without one.
 */
export const createStandardApiBudget = ({
  caller = authenticatedCaller,
  createRedisBinding = createRedisRateLimit,
  isAddressOnly = () => false,
  skip = () => false,
}: StandardApiBudgetOptions = {}): Middleware => {
  const verifiedUsers = new WeakMap<Request, SafeId<"user">>();

  const addressBudget = rateLimit({
    duration: API_RATE_LIMITS.api.duration,
    max: API_RATE_LIMITS.api.max,
    budget: { name: "api.address", keyKind: "address" },
    ...createRedisBinding({ failurePolicy: "fail_open_local", scope: "api" }),
  });
  const signedInAddressBudget = rateLimit({
    duration: API_RATE_LIMITS.apiSignedInAddress.duration,
    max: API_RATE_LIMITS.apiSignedInAddress.max,
    budget: { name: "api.signed_in.address", keyKind: "address" },
    ...createRedisBinding({
      failurePolicy: "fail_open_local",
      scope: "api-signed-in",
    }),
  });
  const userBudget = rateLimit({
    duration: API_RATE_LIMITS.apiUser.duration,
    max: API_RATE_LIMITS.apiUser.max,
    budget: { name: "api.user", keyKind: "user" },
    ...createRedisBinding({
      counterKeyGenerator: (request) =>
        `${USER_SCOPE}:${verifiedUsers.get(request) ?? panic("The user budget needs a verified user")}`,
      failurePolicy: "fail_open_local",
      scope: USER_SCOPE,
    }),
  });

  return composeRateLimits(
    [addressBudget, signedInAddressBudget, userBudget],
    async (ctx, inner) => {
      if (
        env.E2E_DISABLE_AUTH_RATE_LIMIT ||
        (await skip(ctx.request, ctx.routeEntry))
      ) {
        return await inner();
      }
      if (
        isAddressOnly(ctx) ||
        !(await caller.carriesCredential(ctx.request))
      ) {
        return await addressBudget(ctx, inner);
      }
      return await signedInAddressBudget(ctx, async () => {
        const userId = await caller.readUserId(ctx.request);
        // A failed read proves nobody. The route's own access check meets the
        // same failure and answers and reports it.
        if (Result.isError(userId) || userId.value === null) {
          return await addressBudget(ctx, inner);
        }
        verifiedUsers.set(ctx.request, userId.value);
        return await userBudget(ctx, inner);
      });
    },
  );
};
