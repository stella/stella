/**
 * Two presses at one point decide one entry, though the entry decided first
 * has left and another one stands under the pointer. A browser counts these
 * presses itself, which no test in a simulated page can show.
 */

import { expect, type Page } from "@playwright/test";

import { test } from "../helpers/storm-watch-fixture";

/** Well within the time in which two presses are one. */
const SECOND_PRESS_MS = 150;

/** Opens the entries and stops the page's clock: only the test moves it. */
const openEntries = async (page: Page) => {
  await page.clock.install({ time: new Date("2026-10-08T10:00:00Z") });
  await page.goto("/dev?visual=decision-button", {
    waitUntil: "domcontentloaded",
  });
  const list = page.locator('[data-playground-section="decision-button"]');
  const buttons = list.getByRole("button");
  await expect(buttons).toHaveText(["Entry 1", "Entry 2", "Entry 3"]);
  await page.clock.pauseAt(new Date("2026-10-08T12:00:00Z"));
  return { buttons, decided: list.locator("output") };
};

// A press on another row at once is a decision of its own: it is what shows
// that the page still takes presses after the one it left out.
test("a double click decides one entry, and a click on another row that one", async ({
  page,
}) => {
  const { buttons, decided } = await openEntries(page);
  await buttons.first().dblclick();
  await expect(buttons).toHaveText(["Entry 2", "Entry 3"]);
  await buttons.last().click();
  await expect(decided).toHaveText("1 3");
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true });

  test("a double tap decides one entry, and a tap on another row that one", async ({
    page,
  }) => {
    const { buttons, decided } = await openEntries(page);
    await buttons.first().tap();
    await expect(buttons).toHaveText(["Entry 2", "Entry 3"]);
    await page.clock.runFor(SECOND_PRESS_MS);
    // The next entry stands where the first one was.
    await buttons.first().tap();
    await buttons.last().tap();
    await expect(decided).toHaveText("1 3");
  });
});
