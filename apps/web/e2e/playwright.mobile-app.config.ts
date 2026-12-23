import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

import base from "./playwright.config";

// The Android app on an emulator, against the same stack as the browser
// suites. It runs beside the emulator, outside the browser image, so it uses
// the Chrome installed on the machine. There is one emulator, so one test
// runs at a time.
export default defineConfig({
  ...base,
  testDir: "./mobile-app",
  workers: 1,
  forbidOnly: true,
  retries: 0,
  outputDir: "test-results/mobile-app",
  reporter: [["list"]],
  // Recording needs the ffmpeg that only a browser download brings.
  use: { ...base.use, video: "off" },
  projects: [
    {
      name: "android",
      use: {
        ...devices["Desktop Chrome"],
        channel: "chrome",
        locale: "en-US",
      },
    },
  ],
});
