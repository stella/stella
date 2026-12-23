import { defineConfig } from "@playwright/test";
import path from "node:path";

import { devices } from "./devices";
import { playwrightEnv } from "./env";

export const MARKETING_REPO_ROOT = path.resolve(
  import.meta.dirname,
  "../../..",
);

export default defineConfig({
  reporter: playwrightEnv.ci
    ? [
        // A line per finished test: the dot reporter writes no newline until
        // the run ends, and `bun --filter` holds an unfinished line back.
        ["list"],
        [
          "json",
          {
            outputFile:
              playwrightEnv.jsonOutputFile ?? ".cache/playwright-timings.json",
          },
        ],
      ]
    : [["list"]],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // One test walks every capture in both themes, each first visit
  // paying a cold route compile; a full pass on the CI runner takes ~4 min.
  timeout: 600_000,
  // Ends the run while the CI job still has time to print the failures and
  // upload the traces: the three locales' own budgets add up to more than the
  // job has.
  globalTimeout: 720_000,
  expect: { timeout: 15_000 },
  snapshotPathTemplate: path.join(
    MARKETING_REPO_ROOT,
    "apps/landing/public/media/products/{arg}{ext}",
  ),
  use: {
    ...devices["Desktop Chrome"],
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: "light",
    locale: "en-GB",
    trace: "retain-on-failure",
    // The dev server compiles route chunks on demand, and a module the entry
    // is still waiting on holds DOMContentLoaded open. The test runner puts
    // no timeout on navigation by default, so a wedged compile would burn the
    // whole test budget before failing; this bounds the navigation while
    // leaving room for the one-time compile. Matches COLD_COMPILE_TIMEOUT in
    // the app specs.
    navigationTimeout: 60_000,
    // Actions wait without a limit by default too, so a control that never
    // appears would hold its test for the whole test budget. Captures act only
    // on pages they have already waited for.
    actionTimeout: 15_000,
  },
});
