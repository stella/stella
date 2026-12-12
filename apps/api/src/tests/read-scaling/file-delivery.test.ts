import { expect, test } from "bun:test";

import { fileDeliveryScalingScenario } from "./file-delivery";
import { readScalingViolations } from "./measurement";

test("redeems one file delivery grant with no database work as other grants grow", async () => {
  const small = await fileDeliveryScalingScenario.measure(10);
  const large = await fileDeliveryScalingScenario.measure(200);

  for (const measured of [small, large]) {
    expect(measured.statements).toBe(0);
    expect(measured.transactionRoundTrips).toBe(0);
    expect(measured.rows).toBe(1);
  }
  expect(
    readScalingViolations({
      small,
      large,
      budget: { maxStatements: 0, maxTransactionRoundTrips: 0 },
    }),
  ).toEqual([]);
});
