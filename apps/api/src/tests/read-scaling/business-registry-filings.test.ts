import { expect, test } from "bun:test";

import { createBusinessRegistryFilingsRoute } from "@/api/handlers/contacts/business-registries/filings/list";
import { SBIRKA_FILINGS_PAGE_SIZE } from "@/api/lib/business-registries/sbirka-filings";

import { businessRegistryFilingsScalingScenario as scenario } from "./business-registry-filings";
import { readScalingViolations } from "./measurement";

test("a company's filing list reads one page however long the list is", async () => {
  const small = await scenario.measure(
    SBIRKA_FILINGS_PAGE_SIZE,
    createBusinessRegistryFilingsRoute,
  );
  const large = await scenario.measure(400, createBusinessRegistryFilingsRoute);
  expect(small.rows).toBe(SBIRKA_FILINGS_PAGE_SIZE);
  expect(large.rows).toBe(SBIRKA_FILINGS_PAGE_SIZE);
  expect(large.statements).toBe(0);
  expect(
    readScalingViolations({
      small,
      large,
      budget: { maxStatements: 0, maxTransactionRoundTrips: 0 },
    }),
  ).toEqual([]);
});
