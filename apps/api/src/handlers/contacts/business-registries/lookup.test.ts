import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL } from "@stll/api-contract";

import businessRegistriesLookup from "./lookup";

describe("business registry lookup route", () => {
  const schema = businessRegistriesLookup.config.query;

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
