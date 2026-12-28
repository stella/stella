import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import baseConfig from "./playwright.config";

// Spread, not `defineConfig(baseConfig, …)`: that merges projects by name, so the
// other projects of the base would run here as well.
export default defineConfig({
  ...baseConfig,
  fullyParallel: false,
  retries: 0,
  testDir: "./collab",
  timeout: 180_000,
  workers: 1,
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
