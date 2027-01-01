import { describe, expect, test } from "bun:test";

import type { Middleware } from "@/api/http/route";
import { featureAccessGateFeature } from "@/api/lib/auth/feature-access/route";
import { buildCapabilityIndex } from "@/api/lib/capability-request";
import { loadCapabilityEndpoints } from "@/api/lib/capability-request-endpoints";
import { API_RATE_LIMITS } from "@/api/lib/limits";
import {
  hasDedicatedBudget,
  uploadBudget,
} from "@/api/lib/rate-limit/dedicated-budgets";
import {
  composedRateLimitWindowsOf,
  isRateLimitMiddleware,
  rateLimitWindowOf,
} from "@/api/lib/rate-limit/rate-limit";
import { loadCapabilityCatalog } from "@/api/mcp/capability-tools";
import { apiApp } from "@/api/server";
import { serveForTest } from "@/api/tests/helpers/test-server";

// `/v1` routes that run without a `rateLimit` stage. Each entry needs a
// reason; a new route lands here only by an explicit decision.
const UNMETERED_V1_ROUTES = {} as const satisfies Record<string, string>;

/** What every route without a dedicated budget spends: by address without a
 *  verified user, otherwise a ceiling per address and then the user's own. */
const STANDARD_WINDOWS = [
  { name: "api.address", ...API_RATE_LIMITS.api },
  { name: "api.signed_in.address", ...API_RATE_LIMITS.apiSignedInAddress },
  { name: "api.user", ...API_RATE_LIMITS.apiUser },
];

// The shared /v1 limiter steps aside for a dedicated replacement. An auxiliary
// limit on its own does not replace the base policy.
const hasWriteBudget = (stages: readonly Middleware[]) => {
  const dedicated = stages.filter((stage) => hasDedicatedBudget([stage]));
  if (dedicated.length > 0) {
    return (
      dedicated.length === 1 &&
      dedicated.every((stage) => {
        const policies = composedRateLimitWindowsOf(stage) ?? [
          rateLimitWindowOf(stage),
        ];
        return policies.every(
          (policy) =>
            policy?.max !== undefined &&
            Number.isSafeInteger(policy.max) &&
            policy.max > 0 &&
            Number.isSafeInteger(policy.duration) &&
            policy.duration > 0,
        );
      })
    );
  }
  const shared = stages.flatMap((stage) => {
    const windows = composedRateLimitWindowsOf(stage);
    return windows === undefined ? [] : [windows];
  });
  return shared.length === 1 && Bun.deepEquals(shared.at(0), STANDARD_WINDOWS);
};

describe("composed API rate limiting", () => {
  test("every mount of every catalog write inherits the shared budget or one dedicated replacement", async () => {
    const index = buildCapabilityIndex(await loadCapabilityEndpoints());
    const writes = new Set(
      (await loadCapabilityCatalog())
        .filter(({ access }) => access === "write")
        .map(({ id }) => id),
    );
    expect(writes.size).toBeGreaterThan(0);
    const mounted = new Set<string>();
    const invalid: string[] = [];
    for (const { definition, middleware, method, path } of apiApp.routes) {
      const id = index.get(definition);
      if (id === undefined || !writes.has(id)) {
        continue;
      }
      mounted.add(id);
      if (!hasWriteBudget(middleware)) {
        invalid.push(`${id} ${method} ${path}`);
      }
    }
    expect(mounted).toEqual(writes);
    expect(invalid).toEqual([]);
  });

  test("auxiliary limits cannot stand in for the base budget or double it", () => {
    const stages = apiApp.routes.flatMap(({ middleware }) => middleware);
    expect(hasWriteBudget([])).toBe(false);
    const shared = stages
      .filter(
        (stage) =>
          composedRateLimitWindowsOf(stage) !== undefined &&
          !hasDedicatedBudget([stage]),
      )
      .slice(0, 1);
    expect(hasWriteBudget(shared)).toBe(true);
    expect(hasWriteBudget([...shared, ...shared])).toBe(false);
    expect(hasWriteBudget([uploadBudget])).toBe(true);
    expect(hasWriteBudget([...shared, uploadBudget])).toBe(true);
    expect(hasWriteBudget([uploadBudget, uploadBudget])).toBe(false);
    expect(
      hasWriteBudget(
        stages.filter(
          (stage) =>
            composedRateLimitWindowsOf(stage) === undefined &&
            !hasDedicatedBudget([stage]),
        ),
      ),
    ).toBe(false);
  });

  test("every /v1 route runs behind a rate limiter", () => {
    expect(apiApp.routes.length).toBeGreaterThan(100);
    const unmetered = apiApp.routes
      .filter(
        (route) =>
          route.path.startsWith("/v1/") &&
          !route.middleware.some(isRateLimitMiddleware),
      )
      .map((route) => `${route.method} ${route.path}`)
      .toSorted();

    expect(unmetered).toEqual(Object.keys(UNMETERED_V1_ROUTES).toSorted());
  });

  test("every /v1 feature gate stands after its route's budget", () => {
    const early = apiApp.routes
      .filter(({ middleware, path }) => {
        // The shared budget skips a route with a dedicated one.
        const spends = (stage: Middleware) =>
          hasDedicatedBudget(middleware)
            ? hasDedicatedBudget([stage])
            : composedRateLimitWindowsOf(stage) !== undefined;
        const gate = middleware.findIndex(
          (stage) => featureAccessGateFeature(stage) !== undefined,
        );
        return (
          path.startsWith("/v1/") &&
          gate !== -1 &&
          !middleware.slice(0, gate).some(spends)
        );
      })
      .map(({ method, path }) => `${method} ${path}`);

    expect(early).toEqual([]);
  });

  test("a signing route answers with the shared API budget", async () => {
    await using server = serveForTest(apiApp);
    // Malformed credentials answer the same 404 as unknown ones; the limiter
    // counts the request either way.
    const response = await server.fetch(
      new Request(
        "http://localhost/v1/pdf-signing-sessions/not-a-session/cancel",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      ),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("RateLimit-Limit")).toBe(
      String(API_RATE_LIMITS.api.max),
    );
  });
});
