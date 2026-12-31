import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import baseConfig from "./playwright.config";

const PHONE = devices["iPhone SE (3rd gen)"];

// The specs that run by themselves, after all others passed. All
// signed-in tests share one person, and the others run two at a time, even two
// of one file, each worker with a `beforeAll` of its own. So a spec belongs
// here when it
// - changes a setting of the organization or the person: matters-layouts
//   switches the organization's matter numbering on and off;
// - needs a shared list to hold still: matters-layouts taps cards in the list
//   of matters, which moves when another test creates one;
// - needs its tests to run in order.
// All others only read, or work in a matter they created themselves.
const ALONE = /matters-layouts\.spec\.ts$/u;

// The route walk on the narrowest iPhone on a current iOS, in WebKit like
// Safari: a page that fits 375px fits every newer, wider iPhone. CI runs it in
// the route-smoke job, on the same stack, after the network baseline.
//
// Spread, not `defineConfig(baseConfig, …)`: that merges projects by name, so the
// other projects of the base would run here as well.
export default defineConfig({
  ...baseConfig,
  retries: 0,
  testDir: "./phone",
  workers: 2,
  projects: [
    {
      name: "phone-layout",
      testIgnore: ALONE,
      use: { ...PHONE },
    },
    {
      name: "phone-layout-alone",
      testMatch: ALONE,
      dependencies: ["phone-layout"],
      fullyParallel: false,
      workers: 1,
      use: { ...PHONE },
    },
  ],
});
