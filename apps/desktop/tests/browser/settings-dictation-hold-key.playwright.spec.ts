import { expect, test } from "@playwright/test";

import {
  openSettingsWindow,
  unexpectedNativeCalls,
  WINDOW_VARIANTS,
} from "./desktop-window-harness";
import { tauriInvocations } from "./tauri-ipc";

test.use({ deviceScaleFactor: 2 });

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

// Only a Mac offers fn, the key its system responds to.
const MAC_VARIANTS = WINDOW_VARIANTS.filter(
  ({ platform }) => platform === "mac",
);

for (const variant of MAC_VARIANTS) {
  test(`a hold key the system responds to offers its settings (${variant.language}, ${variant.scheme})`, async ({
    page,
  }) => {
    await openSettingsWindow(page, "dictation", variant);
    const row = page
      .locator("[data-slot=settings-row]")
      .filter({ has: page.locator("#dictation-hold-key-label") });
    const note = row.getByRole("status");
    await expect(note).toContainText("fn");
    expect(
      await row.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);

    await row.getByRole("button").last().click();
    await expect
      .poll(async () =>
        (await tauriInvocations(page)).some(
          ({ command }) => command === "dictation_open_keyboard_settings",
        ),
      )
      .toBe(true);
  });
}
