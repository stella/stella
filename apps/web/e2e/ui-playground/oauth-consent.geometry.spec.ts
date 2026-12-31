/**
 * Everything on the connect step can be reached.
 *
 * Measured on `/dev?visual=oauth-consent`, which draws the product's step with
 * every permission an app can ask for. With the full permission list open, at
 * a desktop viewport and at a phone viewport: the last permission and both
 * answers can be scrolled into view, and a click at the centre of each answer
 * reaches it. On a phone the answers are in view before anything is scrolled,
 * and stay there. Every project runs it, so it holds right to left (`ar`) as
 * well.
 */

import {
  expect,
  test,
  waitForStableGeometry,
} from "../helpers/stable-geometry";

const STEP = '[data-slot="consent-step"]';
const DECISION = `${STEP} [data-slot="consent-decision"]`;
const PERMISSIONS = `${STEP} [data-slot="consent-permissions"]`;

const VIEWPORTS = {
  desktop: { width: 1280, height: 720 },
  phone: { width: 390, height: 664 },
} as const;

test.describe("phone, as it opens", () => {
  // What an in-app browser leaves between its own two bars.
  test.use({ viewport: { width: 390, height: 600 } });

  test("both answers are in view without scrolling", async ({ page }) => {
    await page.goto("/dev?visual=oauth-consent", {
      waitUntil: "domcontentloaded",
    });
    await page.getByRole("button", { name: "Every permission" }).click();
    await expect(page.locator(STEP)).toBeVisible();
    await page
      .locator(STEP)
      .evaluate((step) => step.scrollIntoView({ block: "start" }));
    await waitForStableGeometry(page, page.locator(STEP));
    for (const answer of await page.locator(`${DECISION} button`).all()) {
      await expect(answer).toBeInViewport({ ratio: 1 });
      await answer.click({ trial: true });
    }
  });
});

for (const [name, viewport] of Object.entries(VIEWPORTS)) {
  test.describe(name, () => {
    test.use({ viewport });

    test("with every permission open the list and both answers can be reached", async ({
      page,
    }) => {
      await page.goto("/dev?visual=oauth-consent", {
        waitUntil: "domcontentloaded",
      });
      await page.getByRole("button", { name: "Every permission" }).click();
      await expect(page.locator(STEP)).toBeVisible();
      await page.locator(`${PERMISSIONS} button[aria-expanded]`).click();
      await expect(page.locator(PERMISSIONS)).toHaveAttribute("data-open", "");
      await waitForStableGeometry(page, page.locator(STEP));

      const last = page.locator(`${PERMISSIONS} li`).last();
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport({ ratio: 1 });
      const answers = page.locator(`${DECISION} button`);
      await expect(answers).toHaveCount(3);
      for (const answer of await answers.all()) {
        await answer.scrollIntoViewIfNeeded();
        await expect(answer).toBeInViewport({ ratio: 1 });
        // A trial click fails when something covers the centre.
        await answer.click({ trial: true });
      }
    });
  });
}
