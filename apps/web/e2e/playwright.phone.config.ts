import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import baseConfig from "./playwright.config";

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
  workers: 1,
  projects: [
    {
      name: "phone-layout",
      use: { ...devices["iPhone SE (3rd gen)"] },
    },
  ],
});
