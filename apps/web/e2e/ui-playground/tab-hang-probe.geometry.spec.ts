import { expect, test } from "../helpers/stable-geometry";
import { pressTabWatched } from "./tab-watch";

test("tab hang probe", async ({ page }) => {
  await page.goto("/dev?visual=chat-composer-reference", {
    waitUntil: "domcontentloaded",
  });
  const section = page.locator('[data-playground-section="inline-pill-hints"]');
  await expect(section).toBeVisible();
  await section.getByTestId("hint-start").focus();
  await pressTabWatched(page);
});
