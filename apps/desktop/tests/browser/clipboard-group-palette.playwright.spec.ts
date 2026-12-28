import { expect, test } from "@playwright/test";

import {
  openSettingsWindow,
  unexpectedNativeCalls,
} from "./desktop-window-harness";

// Drawn at twice its size, as on a Retina display.
test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

for (const platform of ["mac", "windows"] as const) {
  test(`clipboard settings shows the whole group palette (${platform})`, async ({
    page,
  }) => {
    await openSettingsWindow(page, "clipboard", {
      language: "en",
      platform,
      scheme: "light",
    });
    await page.getByRole("button", { name: "New group" }).click();
    const palette = page
      .getByRole("dialog")
      .locator('[data-slot="color-picker"]');
    const swatches = palette.getByRole("button");
    await expect(swatches).toHaveCount(9);
    for (const swatch of await swatches.all()) {
      await expect(swatch).toBeInViewport({ ratio: 1 });
    }
  });
}
