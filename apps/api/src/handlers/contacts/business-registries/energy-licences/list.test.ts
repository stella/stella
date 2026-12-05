import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { presentFacilityFilter } from "@/api/lib/business-registries/facility-filter";

import businessRegistryEnergyLicences from "./list";

describe("Czech energy licence facility route", () => {
  const schema = businessRegistryEnergyLicences.config.query;

  test("reads output bounds and the limit from the query string", () => {
    expect(
      v.parse(schema, {
        city: "Lhotice",
        licence_type: "heat_generation",
        min_electric_mw: "0.5",
        limit: "3",
      }),
    ).toEqual({
      city: "Lhotice",
      licence_type: "heat_generation",
      min_electric_mw: 0.5,
      limit: 3,
    });
    expect(v.safeParse(schema, { min_thermal_mw: "-1" }).success).toBe(false);
    expect(v.safeParse(schema, { status: "expired" }).success).toBe(false);
    expect(v.safeParse(schema, { limit: "0" }).success).toBe(false);
  });

  test("a holder alone is no facility search", () => {
    const {
      q: _holder,
      limit: _limit,
      ...filter
    } = v.parse(schema, {
      q: "Teplárna",
      limit: "5",
    });
    expect(presentFacilityFilter(filter)).toBeNull();
    const { q: _q, ...withCity } = v.parse(schema, {
      q: "Teplárna",
      city: "Lhotice",
    });
    expect(presentFacilityFilter(withCity)).toEqual({ city: "Lhotice" });
  });

  test("is a read that spends the register budget", () => {
    expect(businessRegistryEnergyLicences.config.effect).toBe("unverified");
    expect(businessRegistryEnergyLicences.config.access).toBe("read");
  });
});
