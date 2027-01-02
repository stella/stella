// The candidate's web build in the installed Chrome, one test at a time.
import { defineConfig } from "@playwright/test";

import base from "../../apps/web/e2e/playwright.config";

const chromeOn = (port: number) => ({
  channel: "chrome",
  launchOptions: {
    args: [`--host-resolver-rules=MAP localhost:3000 127.0.0.1:${port}`],
  },
  viewport: { width: 1440, height: 900 },
});
const chrome = chromeOn(3020);

export default defineConfig({
  ...base,
  globalTeardown: undefined,
  workers: 1,
  timeout: 180_000,
  reporter: "list",
  use: { ...base.use, locale: "en-US", video: "off", trace: "off" },
  projects: [
    {
      name: "rows",
      testDir: ".",
      testMatch: "chrome-rows.spec.ts",
      use: chrome,
    },
    {
      name: "core",
      testDir: "../../apps/web/e2e/core",
      testMatch: "pdf-content-edit.spec.ts",
      use: chrome,
    },
    {
      name: "candidate",
      testDir: ".",
      testMatch: "chrome-layer.spec.ts",
      use: chrome,
    },
    {
      name: "before",
      testDir: ".",
      testMatch: "chrome-layer.spec.ts",
      use: chromeOn(3030),
    },
  ],
});
