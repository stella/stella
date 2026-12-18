import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import base from "./playwright.config";

export default defineConfig({
  ...base,
  testDir: ".",
  testMatch: ["**/specs/*.spec.ts", "**/core/*.spec.ts"],
  grep: /@core-/u,
  workers: 1,
  forbidOnly: true,
  retries: 0,
  timeout: 120_000,
  outputDir: "test-results/core",
  reporter: [["list"], ["./core/reporter.ts"]],
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
