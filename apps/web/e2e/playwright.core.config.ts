import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import base from "./playwright.config";

// The journeys read English texts and numbers, whatever the machine's locale.
const LOCALE = "en-US";

const FLAGGED = "**/core/flagged/**/*.@(spec|test).ts";

// Spread, not `defineConfig(base, …)`: that merges projects by name, so the
// other projects of the base would run here as well.
export default defineConfig({
  ...base,
  testDir: ".",
  workers: 1,
  forbidOnly: true,
  retries: 0,
  timeout: 120_000,
  outputDir: "test-results/core",
  reporter: [["list"], ["./core/reporter.ts"]],
  projects: [
    {
      name: "chromium",
      testMatch: "**/specs/*.spec.ts",
      grep: /@core-/u,
      use: { ...devices["Desktop Chrome"], locale: LOCALE },
    },
    {
      // No tag filter: the reporter fails on a test here without exactly one
      // registered tag, and a filter would hide that test from it.
      name: "core",
      testMatch: "**/core/**/*.@(spec|test).ts",
      testIgnore: FLAGGED,
      use: { ...devices["Desktop Chrome"], locale: LOCALE },
    },
    {
      // Features the production build leaves out: these need a web build with
      // the flags that core-journeys.yml sets for them.
      name: "core-flagged",
      testMatch: FLAGGED,
      use: { ...devices["Desktop Chrome"], locale: LOCALE },
    },
  ],
});
