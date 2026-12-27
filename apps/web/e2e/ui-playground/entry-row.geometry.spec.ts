/**
 * Words cut to fit open in the row itself, from a press anywhere on it, while
 * its own controls keep theirs. Which of them a press lands on is a matter of
 * layout, which no test in a simulated page can show.
 */

import { expect, type Page } from "@playwright/test";

import { stableBoundingBox } from "../helpers/stable-geometry";
import { test } from "../helpers/storm-watch-fixture";

const openRows = async (page: Page) => {
  await page.goto("/dev?visual=entry-row", { waitUntil: "domcontentloaded" });
  const list = page.locator('[data-playground-section="entry-row"]');
  const long = list.getByRole("listitem").first();
  const words = long.getByRole("button", { name: /^Reviewed the revised/u });
  await expect(words).toHaveAttribute("aria-expanded", "false");
  return { done: list.locator("output"), list, long, words };
};

test("a press on the row's figure shows the whole of its words in place", async ({
  page,
}) => {
  const { done, list, long, words } = await openRows(page);
  const closed = await stableBoundingBox(page, long);
  const { x, y } = await stableBoundingBox(
    page,
    long.getByText("2 hrs", { exact: true }),
  );
  await page.mouse.click(x + 4, y + 4);
  await expect(words).toHaveAttribute("aria-expanded", "true");
  expect((await stableBoundingBox(page, long)).height).toBeGreaterThan(
    closed.height,
  );
  // In the row, not in a box over the list.
  await expect(page.locator('[data-slot="tooltip-popup"]')).toHaveCount(0);
  // Words that fit have nothing to open.
  await expect(
    list.getByRole("button", { name: "Call with the client", exact: true }),
  ).toHaveCount(0);
  await expect(done).toBeEmpty();
});

test("its decision and its menu keep their presses", async ({ page }) => {
  const { done, long, words } = await openRows(page);
  await long.getByRole("button", { name: "Approve 2 hrs" }).click();
  await expect(done).toHaveText("approved");
  // Its name follows the language, the menu it opens does not.
  await long.locator('button[aria-haspopup="menu"]').click();
  await page.getByRole("menuitem", { name: "Return" }).click();
  await expect(done).toHaveText("approved returned");
  await expect(words).toHaveAttribute("aria-expanded", "false");
});

test("the keyboard opens and closes it, and marked words stay marked", async ({
  page,
}) => {
  const { words } = await openRows(page);
  await words.focus();
  await page.keyboard.press("Enter");
  await expect(words).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Space");
  await expect(words).toHaveAttribute("aria-expanded", "false");

  const text = page.locator('[data-slot="button-text-run"] > span').first();
  const { x, y } = await stableBoundingBox(page, text);
  await page.mouse.move(x + 4, y + 8);
  await page.mouse.down();
  await page.mouse.move(x + 90, y + 8, { steps: 5 });
  await page.mouse.up();
  expect(
    await page.evaluate(() => document.getSelection()?.toString()),
  ).not.toBe("");
  await expect(words).toHaveAttribute("aria-expanded", "false");
});
