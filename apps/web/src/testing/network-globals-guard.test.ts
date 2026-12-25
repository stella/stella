import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  markNetworkGlobalsRunEnded,
  markNetworkGlobalsTestEnded,
  markNetworkGlobalsTestStarted,
  reportLeftNetworkGlobals,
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

test("a fake that was there before a file's first test is not said to be its own", () => {
  // A file that runs no test never starts here, so its fake is found by the
  // next one that does.
  globalThis.fetch = createFakeFetch();
  markNetworkGlobalsTestStarted("finds-it.test.ts");
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("next.test.ts");

  expect(takeLeftNetworkGlobals()).toEqual([
    "fetch, already there when finds-it.test.ts started: it set it while loading, or a file before it did",
  ]);
  expect(globalThis.fetch).toBe(realFetch);
});

test("a fake left early in the run is reported once, at its end", () => {
  markNetworkGlobalsTestStarted("leaves.test.ts");
  globalThis.fetch = createFakeFetch();
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("next.test.ts");
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("last.test.ts");
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsRunEnded();

  expect(reportLeftNetworkGlobals).toThrow("fetch, left by leaves.test.ts");
  expect(reportLeftNetworkGlobals).not.toThrow();
});

test("nothing is compared while happy-dom is registered, whatever the file's name", async () => {
  const fake = createFakeFetch();
  GlobalRegistrator.register();
  try {
    markNetworkGlobalsTestStarted("registers.test.ts");
    globalThis.fetch = fake;
    markNetworkGlobalsTestEnded();
    markNetworkGlobalsTestStarted("next.test.ts");
    expect(globalThis.fetch).toBe(fake);
  } finally {
    await unregisterDomEnvironment();
  }

  expect(takeLeftNetworkGlobals()).toEqual([]);
});
