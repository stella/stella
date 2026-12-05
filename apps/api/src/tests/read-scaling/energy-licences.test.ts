import { expect, test } from "bun:test";

import { createBusinessRegistryEnergyLicencesRoute } from "@/api/handlers/contacts/business-registries/energy-licences/list";

import { energyLicenceFacilityScalingScenario as scenario } from "./energy-licences";
import { readScalingViolations } from "./measurement";

test("a facility search does the same database work however large the register is", async () => {
  const small = await scenario.measure(
    5,
    createBusinessRegistryEnergyLicencesRoute,
  );
  const large = await scenario.measure(
    400,
    createBusinessRegistryEnergyLicencesRoute,
  );
  expect(large.statements).toBe(small.statements);
  expect(readScalingViolations({ small, large })).toEqual([]);
});
