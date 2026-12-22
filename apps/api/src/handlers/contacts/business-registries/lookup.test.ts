import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL } from "@stll/api-contract";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import businessRegistriesLookup from "./lookup";

type LookupCtx = Parameters<typeof businessRegistriesLookup.handler>[0];

describe("business registry lookup route", () => {
  const schema = businessRegistriesLookup.config.query;

  test("an ORSR refusal names the route's own inputs, q and detail", async () => {
    const query = v.parse(schema, {
      registry: "orsr",
      q: "Dunajská logistika",
      detail: "standard",
    });
    const result = await businessRegistriesLookup.handler(
      asTestRaw<LookupCtx>({
        query,
        request: new Request(
          "https://example.test/v1/contacts/business-registries",
        ),
        route: "/v1/contacts/business-registries" satisfies ApiRoutePath,
        memberRole: sessionMemberRole("owner"),
        user: { id: toSafeId<"user">("user_test123") },
        session: {
          activeOrganizationId: toSafeId<"organization">("org_test123"),
        },
      }),
    );
    expect(result).toMatchObject({
      code: 400,
      response: { issues: [{ path: "detail" }, { path: "q" }] },
    });
  });

  test("reads the facility filter under its declared names, at the declared detail", () => {
    expect(
      v.parse(schema, {
        registry: "eru",
        q: "Example",
        facilityCity: "Brno",
        facilityMinElectricMw: "1.5",
      }),
    ).toEqual({
      registry: "eru",
      q: "Example",
      facilityCity: "Brno",
      facilityMinElectricMw: 1.5,
      detail: DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL,
    });
  });

  test("refuses a key it does not declare instead of searching without it", () => {
    // A filter under a name the route does not read would otherwise be
    // dropped, and the lookup would run wider than the caller asked.
    for (const undeclared of [
      { facility_city: "Brno" },
      { facility_min_electric_mw: "1.5" },
      { city: "Brno" },
    ]) {
      expect(
        v.safeParse(schema, { registry: "eru", q: "Example", ...undeclared })
          .success,
      ).toBe(false);
    }
  });
});
