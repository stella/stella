import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { EruRateLimitedError } from "@stll/business-registries/eru";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import { toSafeId } from "@/api/lib/branded-types";
import {
  mapEruFacilityError,
  type searchEruFacilities,
} from "@/api/lib/business-registries/dispatch";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { mapHandlerResult } from "@/api/mcp/capability-tools";
import { MCP_UPSTREAM_UNAVAILABLE_HINT } from "@/api/mcp/tool-utils";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import businessRegistryEnergyLicences, {
  createBusinessRegistryEnergyLicencesRoute,
  NO_FACILITY_FILTER_HINT,
} from "./list";

type Search = Parameters<typeof searchEruFacilities>[0];
type Answer = Awaited<ReturnType<typeof searchEruFacilities>>;

const NO_HITS: Answer = Result.ok({
  type: "search",
  registry: "eru",
  hits: [],
});

const call = async (
  query: Record<string, unknown>,
  searches: Search[] = [],
  answer: Answer = NO_HITS,
) => {
  const route = createBusinessRegistryEnergyLicencesRoute(async (search) => {
    searches.push(search);
    return await Promise.resolve(answer);
  });
  return await route.handler(
    asTestRaw<Parameters<typeof route.handler>[0]>({
      query,
      user: { id: toSafeId<"user">("user_route") },
      session: { activeOrganizationId: toSafeId<"organization">("org_route") },
      memberRole: sessionMemberRole("member"),
      request: new Request(
        "https://example.test/v1/contacts/business-registries/energy-licences",
      ),
      route:
        "/v1/contacts/business-registries/energy-licences" satisfies ApiRoutePath,
    }),
  );
};

describe("Czech energy licence facility route", () => {
  const schema = businessRegistryEnergyLicences.config.query;

  test("reads output bounds from the query string and refuses undeclared keys", () => {
    expect(
      v.parse(schema, {
        city: "Lhotice",
        licence_type: "heat_generation",
        min_electric_mw: "0.5",
      }),
    ).toEqual({
      city: "Lhotice",
      licence_type: "heat_generation",
      min_electric_mw: 0.5,
    });
    expect(v.safeParse(schema, { city: "Lhotice", limit: "3" }).success).toBe(
      false,
    );
    expect(
      v.safeParse(schema, { city: "Lhotice", q: "Teplárna" }).success,
    ).toBe(false);
    expect(v.safeParse(schema, { min_thermal_mw: "-1" }).success).toBe(false);
    expect(v.safeParse(schema, { status: "expired" }).success).toBe(false);
  });

  test("a holder alone is refused with the next step, before any search", async () => {
    const searches: Search[] = [];
    const refused = await call({ query: "Teplárna" }, searches);
    expect(refused instanceof HttpStatusResponse && refused.code).toBe(400);
    expect(
      refused instanceof HttpStatusResponse ? refused.response : null,
    ).toMatchObject({
      code: "validation_error",
      hint: NO_FACILITY_FILTER_HINT,
    });
    expect(searches).toEqual([]);
  });

  test("the holder query and the facility filter reach the search", async () => {
    const searches: Search[] = [];
    await call({ query: "Teplárna", city: "Lhotice" }, searches);
    expect(searches).toMatchObject([
      { query: "Teplárna", facility: { city: "Lhotice" } },
    ]);
  });

  test("a register 429 reaches the capability caller with its delay and the retry step", async () => {
    const refused = await call(
      { city: "Lhotice" },
      [],
      Result.err(mapEruFacilityError(new EruRateLimitedError(4000))),
    );
    const mapped = mapHandlerResult({
      id: "contacts.business-registries.energy-licences.list",
      result: refused,
    });
    expect(mapped).toMatchObject({
      status: "error",
      error: {
        type: "structured",
        code: "upstream_unavailable",
        hint: MCP_UPSTREAM_UNAVAILABLE_HINT,
        retryable: true,
        retryAfterMs: 4000,
      },
    });
  });
});
