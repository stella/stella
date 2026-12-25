import { afterEach, expect, test } from "bun:test";

import {
  markNetworkGlobalsRunEnded,
  markNetworkGlobalsTestEnded,
  markNetworkGlobalsTestStarted,
  takeLeftNetworkGlobals,
} from "@/testing/network-globals-guard";

const realFetch = globalThis.fetch;
const realResponse = globalThis.Response;

const createFakeFetch = () =>
  Object.assign(async () => await Promise.resolve(new Response("fake")), {
    preconnect: realFetch.preconnect,
  });

// Each case walks through files of its own by hand, so what they leave lands
// here and not in the preload's hooks, which take this file up again.
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.Response = realResponse;
  takeLeftNetworkGlobals();
  markNetworkGlobalsTestStarted(Bun.main);
});

test("a file that leaves a fake fetch is named, and the next one gets the real one", () => {
  markNetworkGlobalsTestStarted("leaves.test.ts");
  globalThis.fetch = createFakeFetch();
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("next.test.ts");

  expect(takeLeftNetworkGlobals()).toEqual(["fetch, left by leaves.test.ts"]);
  expect(globalThis.fetch).toBe(realFetch);
});

test("a file that puts back the fake an earlier one left is not named for it", () => {
  markNetworkGlobalsTestStarted("leaves.test.ts");
  const left = createFakeFetch();
  globalThis.fetch = left;
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("saved-it.test.ts");
  globalThis.fetch = left;
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("next.test.ts");

  expect(takeLeftNetworkGlobals()).toEqual(["fetch, left by leaves.test.ts"]);
  expect(globalThis.fetch).toBe(realFetch);
});

test("a replaced Response is named like a fake fetch", () => {
  markNetworkGlobalsTestStarted("leaves.test.ts");
  globalThis.Response = class extends realResponse {};
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("next.test.ts");

  expect(takeLeftNetworkGlobals()).toEqual([
    "Response, left by leaves.test.ts",
  ]);
  expect(globalThis.Response).toBe(realResponse);
});

test("the last file of a run is named when the run ends", () => {
  markNetworkGlobalsTestStarted("last.test.ts");
  globalThis.fetch = createFakeFetch();
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsRunEnded();

  expect(takeLeftNetworkGlobals()).toEqual(["fetch, left by last.test.ts"]);
});

test("a file that restores fetch after each test is not named", () => {
  markNetworkGlobalsTestStarted("restores.test.ts");
  globalThis.fetch = createFakeFetch();
  globalThis.fetch = realFetch;
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("next.test.ts");

  expect(takeLeftNetworkGlobals()).toEqual([]);
});

test("a file that restores fetch after its last test is not named", () => {
  markNetworkGlobalsTestStarted("restores.test.ts");
  globalThis.fetch = createFakeFetch();
  markNetworkGlobalsTestEnded();
  globalThis.fetch = realFetch;
  markNetworkGlobalsTestStarted("next.test.ts");

  expect(takeLeftNetworkGlobals()).toEqual([]);
});

test("a fake a file installs while it loads stays, and nobody is named", () => {
  markNetworkGlobalsTestStarted("before.test.ts");
  markNetworkGlobalsTestEnded();
  const installedOnLoad = createFakeFetch();
  globalThis.fetch = installedOnLoad;
  markNetworkGlobalsTestStarted("loads.test.ts");

  expect(takeLeftNetworkGlobals()).toEqual([]);
  expect(globalThis.fetch).toBe(installedOnLoad);
});

test("a DOM test file keeps its own globals", () => {
  markNetworkGlobalsTestStarted("page.dom.test.tsx");
  const fake = createFakeFetch();
  globalThis.fetch = fake;
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsRunEnded();

  expect(takeLeftNetworkGlobals()).toEqual([]);
  expect(globalThis.fetch).toBe(fake);
});
