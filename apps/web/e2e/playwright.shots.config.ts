import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import base from "./playwright.config";

export default defineConfig({
  ...base,
  testDir: ".",
  workers: 1,
  retries: 0,
  timeout: 300_000,
  outputDir: "test-results/shots",
  preserveOutput: "always",
  projects: [
    {
      name: "shots",
      testMatch: "**/specs/organization-switch-duration.spec.ts",
      use: { ...devices["Desktop Chrome"], locale: "en-US" },
    },
  ],
});
