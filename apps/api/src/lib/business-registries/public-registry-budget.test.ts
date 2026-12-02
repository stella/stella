import { expect, test } from "bun:test";

import { RegistryRateLimitedError } from "@stll/business-registries/shared";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  createLocalRegistryBudget,
  publicRegistryRequestControls,
} from "./public-registry-budget";

test("budget exhaustion for BankFind leaves GLEIF capacity available", async () => {
  const budget = createLocalRegistryBudget(() => 0);
  const fdic = publicRegistryRequestControls("us-fdic", budget);
  for (let request = 0; request < 20; request += 1) {
    await fdic.beforeRequest();
  }
  expect(await rejectionOf(fdic.beforeRequest())).toBeInstanceOf(
    RegistryRateLimitedError,
  );
  await publicRegistryRequestControls("gleif", budget).beforeRequest();
});

test("a publisher cooldown applies to subsequent calls and cannot be shortened", async () => {
  let now = 0;
  const budget = createLocalRegistryBudget(() => now);
  const firstCall = publicRegistryRequestControls("gleif", budget);
  const nextCall = publicRegistryRequestControls("gleif", budget);
  expect(await firstCall.onRateLimit(30_000)).toBe(30_000);
  now = 10_000;
  expect(await nextCall.onRateLimit(5000)).toBe(20_000);
  expect(await rejectionOf(nextCall.beforeRequest())).toMatchObject({
    retryAfterMs: 20_000,
  });
  now = 30_000;
  await nextCall.beforeRequest();
});
