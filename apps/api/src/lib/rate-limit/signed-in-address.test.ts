import { describe, expect, spyOn, test } from "bun:test";

import { organizationCreateBudget } from "@/api/handlers/organizations/rate-limit";
import { skillSourceBudget } from "@/api/handlers/skills/source-rate-limit";
import type { ResponseSet } from "@/api/http/context";
import type { Middleware } from "@/api/http/route";
import { getAuth } from "@/api/lib/auth";
import { API_RATE_LIMITS } from "@/api/lib/limits";
import { organizationSlugBudget } from "@/api/lib/rate-limit/organization-slug";
import { RedisRateLimitContext } from "@/api/lib/rate-limit/redis-context";

const BUDGETS: [name: string, budget: Middleware][] = [
  ["organizations.create", organizationCreateBudget],
  ["organizations.slug", organizationSlugBudget],
  ["skills.source", skillSourceBudget],
];

const spend = async (budget: Middleware) => {
  const set: ResponseSet = { headers: {} };
  const response = await budget(
    {
      request: new Request("http://localhost/", {
        method: "POST",
        headers: { cookie: "stella.session_token=unknown.signature" },
      }),
      server: null,
      path: "/",
      route: "/",
      routeEntry: undefined,
      params: {},
      query: {},
      set,
    },
    async () => await Promise.resolve(new Response("ok")),
  );
  return { response, set };
};

describe("a budget keyed by the stored session", () => {
  test.each(BUDGETS)(
    "%s looks up no session once the address is over its ceiling",
    async (_name, budget) => {
      const lookups = spyOn(getAuth().api, "getSession").mockResolvedValue(
        null,
      );
      // The counter store answers with a fixed count: no clock, no store
      // shared with another test.
      let count = 1;
      const charged = spyOn(
        RedisRateLimitContext.prototype,
        "increment",
      ).mockImplementation(
        async () =>
          await Promise.resolve({
            count,
            nextReset: new Date(60_000),
            start: 0,
          }),
      );
      try {
        expect((await spend(budget)).response.status).toBe(200);
        expect(lookups).toHaveBeenCalled();

        lookups.mockClear();
        charged.mockClear();
        count = API_RATE_LIMITS.apiSignedInAddress.max + 1;
        const { response, set } = await spend(budget);
        expect(response.status).toBe(429);
        expect(set.headers["Retry-After"]).toBeDefined();
        expect(lookups).not.toHaveBeenCalled();
        // The counter of the standard budget, and nothing after it.
        expect(charged.mock.calls.map(([key]) => key)).toEqual([
          expect.stringContaining("api-signed-in"),
        ]);
      } finally {
        charged.mockRestore();
        lookups.mockRestore();
      }
    },
  );
});
