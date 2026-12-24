import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { BRAND_CLAIM } from "@stll/brand/claim";
import {
  findCoveredWords,
  findSetupFaults,
} from "@stll/ui/setup-screen-checks";

import { openTaskPane } from "./task-pane";

const OPENING = "[data-opening]";
const MAIN_ACTION = "[data-step-action=primary]";
/** The narrowest pane Outlook opens. */
const WIDTH = 320;
/** Longer than the opening takes when nobody presses anything. */
const WHOLE_OPENING_MS = 10_000;
/** Shorter than the opening takes by itself. */
const SKIPPED_OPENING_MS = 2500;

for (const motion of ["no-preference", "reduce"] as const) {
  test(`the first start opens onto a finished sign-in, once (motion: ${motion})`, async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: motion });
    await openTaskPane(page, {
      dialogs: "supported",
      start: "first",
      width: WIDTH,
    });
    const opening = page.locator(OPENING);
    await expect(opening).toBeVisible();
    await expect(
      opening.getByRole("heading", { level: 1, name: BRAND_CLAIM.en }),
    ).toBeVisible();
    // Nothing to reach under it yet.
    await expect(page.locator(MAIN_ACTION)).toHaveCount(0);

    // The sign-in stands from its first frame where it stays.
    const place = await placeAsTheOpeningLeaves(page);
    await expect(opening).toHaveCount(0);
    expect(await page.locator(MAIN_ACTION).boundingBox()).toEqual(place);
    await expect(page.locator(MAIN_ACTION)).toBeEnabled();
    const pane = page.locator("body");
    await expect.poll(async () => await findSetupFaults(pane)).toEqual([]);
    await expect.poll(async () => await findCoveredWords(pane)).toEqual([]);

    await page.reload();
    await expect(page.locator(MAIN_ACTION)).toBeVisible();
    await expect(opening).toHaveCount(0);
  });
}

/** Where the main action stands in the first frame the sign-in is on view.
 *  Read in the page: without motion the opening is gone within 200 ms. */
const placeAsTheOpeningLeaves = async (page: Page) => {
  const place = await page.waitForFunction(
    (mainAction) => {
      if (!document.querySelector("[data-opening=leaving]")) {
        return null;
      }
      const box = document.querySelector(mainAction)?.getBoundingClientRect();
      return box
        ? { height: box.height, width: box.width, x: box.x, y: box.y }
        : null;
    },
    MAIN_ACTION,
    { timeout: WHOLE_OPENING_MS },
  );
  return await place.jsonValue();
};

const PRESSES = {
  "a click": async (page: Page) => {
    await page.mouse.click(WIDTH / 2, 600);
  },
  "a key": async (page: Page) => {
    await page.keyboard.press("Space");
  },
};

for (const [press, act] of Object.entries(PRESSES)) {
  test(`${press} brings the sign-in sooner and presses nothing on it`, async ({
    page,
  }) => {
    await openTaskPane(page, {
      dialogs: "supported",
      start: "first",
      width: WIDTH,
    });
    await expect(page.locator(OPENING)).toBeVisible();
    await act(page);
    await expect(page.locator(OPENING)).toHaveCount(0, {
      timeout: SKIPPED_OPENING_MS,
    });
    await expect(page.locator(MAIN_ACTION)).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
}

test("closing the pane halfway uses the opening up", async ({ page }) => {
  await openTaskPane(page, {
    dialogs: "supported",
    start: "first",
    width: WIDTH,
  });
  await expect(page.locator(OPENING)).toBeVisible();
  await page.reload();
  await expect(page.locator(MAIN_ACTION)).toBeVisible();
  await expect(page.locator(OPENING)).toHaveCount(0);
});

test("an Outlook that cannot sign in says so at once", async ({ page }) => {
  await openTaskPane(page, {
    dialogs: "unsupported",
    start: "first",
    width: WIDTH,
  });
  await expect(page.getByRole("alert")).toContainText("Update Outlook");
  await expect(page.locator(OPENING)).toHaveCount(0);
});

test("a device that cannot remember goes straight to the sign-in", async ({
  page,
}) => {
  await openTaskPane(page, {
    dialogs: "supported",
    start: "no-memory",
    width: WIDTH,
  });
  await expect(page.locator(MAIN_ACTION)).toBeEnabled();
  await expect(page.locator(OPENING)).toHaveCount(0);
});
