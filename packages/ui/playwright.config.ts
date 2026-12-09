import { defineConfig } from "@playwright/test";

import { devices } from "@stll/playwright-tools/devices";

export default defineConfig({
  reporter: process.env["CI"]
    ? [
        ["dot"],
        [
          "json",
          {
            outputFile:
              process.env["PLAYWRIGHT_JSON_OUTPUT_FILE"] ??
              ".cache/playwright-timings.json",
          },
        ],
      ]
    : [["list"]],
  testDir: "./src",
  testMatch: "**/*.playwright.spec.ts",
  fullyParallel: true,
  // One worker, like every other Playwright profile in the repo: the drag and
  // keyboard interactions here are timing-bound, and in CI this suite shares
  // the runner with other packages' tests, so parallel browser contexts
  // starve each other into spurious failures.
  workers: 1,
  retries: 0,
  use: {
    ...devices["iPhone 13"],
    browserName: "chromium",
    baseURL: "http://127.0.0.1:4174",
  },
  // Every spec runs in Chromium. A test tagged `@webkit` also runs in WebKit,
  // for behaviour that differs there (a label forwarding the click that ends
  // a drag over its words), so the rest of the suite does not run twice.
  projects: [
    { name: "chromium" },
    { name: "webkit", grep: /@webkit/u, use: { browserName: "webkit" } },
  ],
  webServer: {
    command: "bun --bun vite --host 127.0.0.1 --port 4174",
    port: 4174,
    reuseExistingServer: !process.env["CI"],
  },
});
