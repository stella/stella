import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import {
  markNetworkGlobalsTestEnded,
  markNetworkGlobalsTestStarted,
  takeLeftNetworkGlobals,
} from "@/testing/network-globals-guard";

GlobalRegistrator.register();

afterAll(async () => {
  await unregisterDomEnvironment();
});

test("nothing is compared while happy-dom is registered, whatever the file's name", () => {
  const pageFetch = globalThis.fetch;
  const fake = Object.assign(
    async () => await Promise.resolve(new Response("fake")),
    { preconnect: pageFetch.preconnect },
  );
  markNetworkGlobalsTestStarted("registers.test.ts");
  globalThis.fetch = fake;
  markNetworkGlobalsTestEnded();
  markNetworkGlobalsTestStarted("next.test.ts");

  expect(globalThis.fetch).toBe(fake);
  expect(takeLeftNetworkGlobals()).toEqual([]);
  globalThis.fetch = pageFetch;
});
