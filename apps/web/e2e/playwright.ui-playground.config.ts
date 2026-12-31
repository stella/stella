import { defineConfig } from "@playwright/test";
import path from "node:path";

import { devices } from "@stll/playwright-tools/devices";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const UI_PLAYGROUND_BASE_URL = "http://127.0.0.1:4175";
/** The visual the dev server is probed and warmed on before any test runs. */
export const UI_PLAYGROUND_WARM_VISUAL = "control-sizes";
export const UI_PLAYGROUND_WARM_URL = `${UI_PLAYGROUND_BASE_URL}/dev?visual=${UI_PLAYGROUND_WARM_VISUAL}`;
const IS_CI = process.env["CI"] !== undefined;

const sharedUse = {
  ...devices["Desktop Chrome"],
  baseURL: UI_PLAYGROUND_BASE_URL,
  deviceScaleFactor: 1,
  reducedMotion: "reduce",
  serviceWorkers: "block",
  viewport: { width: 1440, height: 900 },
} as const;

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
  testDir: "./ui-playground",
  // `*.visual.spec.ts` compares screenshots; `*.geometry.spec.ts` compares
  // measured boxes, which a screenshot cannot assert on and a unit test cannot
  // reach. Both run against the same playground routes, in the same projects.
  // CI plans every `*.spec.ts` of this folder, so the runner takes the same.
  testMatch: "**/*.spec.ts",
  // Every test loads its own page and shares nothing with the others, so they
  // spread across workers. One page load on the dev server costs about 6 s,
  // which made the single-worker run about 10 min long.
  fullyParallel: true,
  workers: 4,
  retries: 0,
  // A clean checkout compiles the shared app shell on the first browser visit,
  // which takes about two minutes on a CI runner. Global setup pays for that
  // compile once, before any test starts, so no test's budget absorbs it.
  globalSetup: "./ui-playground/global-setup.ts",
  timeout: 180_000,
  expect: { timeout: 120_000 },
  snapshotPathTemplate: path.join(
    REPO_ROOT,
    "apps/web/e2e/ui-playground/__screenshots__/{projectName}/{testFilePath}/{arg}{ext}",
  ),
  projects: [
    {
      name: "light-ltr",
      use: { ...sharedUse, colorScheme: "light", locale: "en-GB" },
    },
    {
      name: "dark-ltr",
      use: { ...sharedUse, colorScheme: "dark", locale: "en-GB" },
    },
    {
      name: "light-rtl",
      use: { ...sharedUse, colorScheme: "light", locale: "ar" },
    },
  ],
  use: {
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "bun run dev -- --host 127.0.0.1 --port 4175",
    url: UI_PLAYGROUND_WARM_URL,
    reuseExistingServer: !IS_CI,
    timeout: 120_000,
  },
});
