import { expect, test } from "@playwright/test";
import { readdirSync } from "node:fs";

import { lettersWithoutAppFace } from "./app-typeface";
import { enforceDesktopCsp } from "./desktop-csp";
import { installTauriIpc } from "./tauri-ipc";

const PAGES = readdirSync(
  new URL("../../src/mainview/", import.meta.url),
).filter((file) => file.endsWith(".html"));

/** One text for each file the typefaces are split into. */
const SAMPLES = {
  arabic: "الإعدادات",
  latin: "Settings",
  "latin-ext": "Žluťoučký kůň",
};

// Every window is one of these pages, so each has the faces for every
// language, under the policy the app ships.
for (const file of PAGES) {
  test(`${file} draws its text in the typefaces the app ships`, async ({
    page,
  }) => {
    await enforceDesktopCsp(page);
    await installTauriIpc(page, {
      windowLabel: "typeface",
      unhandled: "resolveUndefined",
      arg: null,
      handlers: () => ({}),
    });
    await page.goto(`/${file}`);
    await page.evaluate((samples) => {
      for (const [script, text] of Object.entries(samples)) {
        const line = document.createElement("p");
        line.dataset["sample"] = script;
        // The weight of the titles, the lightest the app writes in.
        line.style.fontWeight = "300";
        line.textContent = text;
        document.body.append(line);
      }
    }, SAMPLES);
    for (const script of Object.keys(SAMPLES)) {
      const sample = page.locator(`[data-sample=${script}]`);
      await expect(sample).toBeVisible();
      await expect(sample).toHaveCSS("font-family", /ui-sans-serif/u);
      await expect(sample).toHaveCSS("font-weight", "300");
    }
    await expect.poll(() => lettersWithoutAppFace(page)).toEqual([]);
  });
}
