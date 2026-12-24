import { defineConfig } from "@playwright/test";

import type { DesktopAppOptions } from "./tests/native/desktop-app";

/** The built app on this computer, driven through its own windows. */
export default defineConfig<DesktopAppOptions>({
  testDir: "./tests/native",
  testMatch: "**/*.playwright.spec.ts",
  outputDir: "./test-results/native",
  reporter: [["list"]],
  // One computer has one clipboard and one running app.
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env["CI"]),
  timeout: 180_000,
  expect: { timeout: 15_000 },
  use: {
    // Clips keeps itself out of screenshots of the screen; these are its own.
    screenshot: "only-on-failure",
    executable: process.env["STELLA_DESKTOP_EXECUTABLE"] ?? "",
    environment: process.env,
  },
});
