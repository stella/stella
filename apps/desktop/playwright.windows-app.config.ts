import { defineConfig } from "@playwright/test";

/** The installed Windows app, driven on a Windows computer: one app, one
 *  screen, one mouse, so one walk at a time. */
export default defineConfig({
  reporter: [["list"]],
  testDir: "./tests/windows-app",
  testMatch: "**/*.playwright.spec.ts",
  outputDir: "./test-results/windows-app",
  workers: 1,
  retries: 0,
  timeout: 240_000,
  // Under the job step's own limit, so a walk that hangs keeps its pictures.
  globalTimeout: 900_000,
  expect: { timeout: 20_000 },
  forbidOnly: Boolean(process.env["CI"]),
});
