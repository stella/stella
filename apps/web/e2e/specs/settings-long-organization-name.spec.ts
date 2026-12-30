// The e2e tsconfig is node-only; the measurement runs in the browser.
/// <reference lib="dom" />
import type { Locator } from "@playwright/test";

import type { AuthOk } from "../helpers/route-mock";
import { authJson, respond } from "../helpers/route-mock";
import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const ready = { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS };

/** Invented, wider than a phone, and without a place to break a line. */
const LONG_NAME = `Synthetic${"review".repeat(14)}organization`;

test.use({ viewport: { width: 390, height: 844 } });

/** How far the widest box around the name runs past its own edge, in pixels. */
const sidewaysRun = async (name: Locator) =>
  await name.evaluate((element) => {
    let widest = 0;
    for (
      let box = element.parentElement;
      box !== null;
      box = box.parentElement
    ) {
      widest = Math.max(widest, box.scrollWidth - box.clientWidth);
    }
    return widest;
  });

test("a long organization name keeps the single sign-on pages within a phone", async ({
  page,
}) => {
  await page.route("**/api/auth/organization/list", async (route) => {
    const response = await route.fetch();
    const organizations: AuthOk<"organization/list"> = await response.json();
    await respond(
      route,
      authJson(
        "organization/list",
        organizations.map((organization) => ({
          ...organization,
          name: LONG_NAME,
        })),
      ),
      { response },
    );
  });

  await page.goto("/settings/organization/sso", { waitUntil: "commit" });
  const name = page.getByRole("button", { name: LONG_NAME, exact: true });
  await expect(name).toBeVisible(ready);
  expect
    .soft(await sidewaysRun(name), "the settings page")
    .toBeLessThanOrEqual(1);

  // The line may be cut; the card behind it says the whole name.
  await name.click();
  const title = page.getByRole("dialog").getByText(LONG_NAME, { exact: true });
  await expect(title).toBeVisible();
  expect
    .soft(await sidewaysRun(title), "the name's card")
    .toBeLessThanOrEqual(1);

  await page.goto("/settings/organization/sso?setup=picker", {
    waitUntil: "commit",
  });
  const inSentence = page.locator("strong", { hasText: LONG_NAME });
  await expect(inSentence).toBeVisible(ready);
  expect
    .soft(await sidewaysRun(inSentence), "the setup's sentence")
    .toBeLessThanOrEqual(1);
});
