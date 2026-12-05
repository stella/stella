import { afterEach, expect, setSystemTime, test } from "bun:test";

import {
  createPublicRegistrySlot,
  publicRegistryRequestControls,
} from "./public-registry-budget";

afterEach(() => {
  setSystemTime();
});

test("a BankFind cooldown leaves GLEIF capacity available", async () => {
  setSystemTime(0);
  const fdic = publicRegistryRequestControls(
    "us-fdic",
    createPublicRegistrySlot("us-fdic"),
  );
  expect((await fdic.onRateLimit(30_000)).unwrap()).toBe(30_000);
  expect(await fdic.beforeRequest()).toMatchObject({
    error: { type: "rate-limited", retryAfterMs: 30_000 },
  });
  const gleif = publicRegistryRequestControls(
    "gleif",
    createPublicRegistrySlot("gleif"),
  );
  expect((await gleif.beforeRequest()).isOk()).toBe(true);
});

test("a publisher cooldown applies to subsequent calls and cannot be shortened", async () => {
  setSystemTime(0);
  const slot = createPublicRegistrySlot("gleif");
  const firstCall = publicRegistryRequestControls("gleif", slot);
  const nextCall = publicRegistryRequestControls("gleif", slot);
  expect((await firstCall.onRateLimit(30_000)).unwrap()).toBe(30_000);
  setSystemTime(10_000);
  expect((await nextCall.onRateLimit(5000)).unwrap()).toBe(20_000);
  expect(await nextCall.beforeRequest()).toMatchObject({
    error: { retryAfterMs: 20_000 },
  });
  setSystemTime(30_000);
  expect((await nextCall.beforeRequest()).isOk()).toBe(true);
});

test("a missing or invalid Retry-After applies the default cooldown", async () => {
  setSystemTime(0);
  const controls = publicRegistryRequestControls(
    "gleif",
    createPublicRegistrySlot("gleif"),
  );
  expect((await controls.onRateLimit(null)).unwrap()).toBe(60_000);
  expect((await controls.onRateLimit(-1)).unwrap()).toBe(60_000);
});

test("an absent stored deadline uses the unpaced Retry-After", async () => {
  const controls = publicRegistryRequestControls("gleif", {
    tryReserve: async () => await Promise.resolve(true),
    readCooldown: async () => await Promise.resolve(null),
    defer: async () => await Promise.resolve(null),
  });
  const unpaced = publicRegistryRequestControls("gleif", "unpaced");

  expect(await controls.onRateLimit(30_000)).toEqual(
    await unpaced.onRateLimit(30_000),
  );
});
