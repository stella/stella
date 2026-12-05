import { expect, test } from "bun:test";

import { createBusinessRegistryEnergyLicencesRoute } from "@/api/handlers/contacts/business-registries/energy-licences/list";

import {
  ENERGY_LICENCE_SCALING_LIMIT,
  energyLicenceFacilityScalingScenario as scenario,
} from "./energy-licences";
import { readScalingViolations } from "./measurement";

test("a facility search returns one limited page however large the register is", async () => {
  const small = await scenario.measure(
    ENERGY_LICENCE_SCALING_LIMIT,
    createBusinessRegistryEnergyLicencesRoute,
  );
  const large = await scenario.measure(
    400,
    createBusinessRegistryEnergyLicencesRoute,
  );
  expect(small.rows).toBe(ENERGY_LICENCE_SCALING_LIMIT);
  expect(large.rows).toBe(ENERGY_LICENCE_SCALING_LIMIT);
  expect(large.statements).toBe(0);
  expect(readScalingViolations({ small, large })).toEqual([]);
});
