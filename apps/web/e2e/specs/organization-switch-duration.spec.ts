import type { Page } from "@playwright/test";

import { expect } from "../helpers/test";
import {
  chooseOrganization,
  expectOrganizationHome,
  openOrganizationMenu,
  test,
} from "../helpers/two-organizations-test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

const WARM_UP = 2;
const SWITCHES = 12;

const median = (values: readonly number[]) =>
  values.toSorted((one, other) => one - other)[Math.floor(values.length / 2)];

/** What is drawn, read again and again: text, only placeholders, or nothing. */
const blankShare = async (page: Page, until: Promise<unknown>) => {
  const state = { done: false, pictures: 0, blank: 0, empty: 0 };
  const stop = until.finally(() => {
    state.done = true;
  });
  while (!state.done) {
    const drawn = await page
      .evaluate(() => {
        if ((document.body?.innerText.trim() ?? "") !== "") {
          return "text";
        }
        return [...document.querySelectorAll('[data-slot="skeleton"]')].some(
          (placeholder) => placeholder.getBoundingClientRect().height > 0,
        )
          ? "placeholders"
          : "nothing";
      })
      // swallow-ok: the document was exchanged under the read; its successor is read next
      .catch(() => null);
    if (drawn !== null) {
      state.pictures += 1;
      state.blank += drawn === "text" ? 0 : 1;
      state.empty += drawn === "nothing" ? 1 : 0;
    }
  }
  await stop;
  return state;
};

test("time from choosing an organization until its page can be used", async ({
  organizations: { email, first, second },
  page,
}, testInfo) => {
  // timeout: fourteen switches are measured one after another
  test.setTimeout(300_000);
  await page.goto("/chat", { waitUntil: "commit" });
  await expectOrganizationHome(page);
  const measured: {
    usable: number;
    blank: number;
    empty: number;
    pictures: number;
  }[] = [];
  for (let turn = 0; turn < WARM_UP + SWITCHES; turn += 1) {
    const target = turn % 2 === 0 ? second : first;
    await openOrganizationMenu(page, email);
    const item = page.getByRole("menuitemradio", { name: target.name });
    await expect(item).toBeVisible();
    const opened = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/organization/set-active"),
      { timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS },
    );
    // The page of the organization left keeps its own field until it goes.
    await page
      .getByRole("textbox", { name: /type your question/iu })
      .evaluate((field) => {
        if (field instanceof HTMLElement) {
          field.dataset["former"] = "";
        }
      });
    // oxlint-disable-next-line no-ambient-time-in-tests/no-ambient-time-in-tests -- the elapsed real time is what is measured
    const start = performance.now();
    await item.click();
    const usable = (async () => {
      expect((await opened).ok()).toBe(true);
      await expect(
        page.locator('[contenteditable="true"]:not([data-former])').first(),
      ).toBeVisible({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
      await expectOrganizationHome(page);
      await page.getByRole("textbox", { name: /type your question/iu }).click();
      // oxlint-disable-next-line no-ambient-time-in-tests/no-ambient-time-in-tests -- the elapsed real time is what is measured
      return performance.now() - start;
    })();
    const { blank, empty, pictures } = await blankShare(page, usable);
    if (turn === WARM_UP) {
      await page.screenshot({ path: testInfo.outputPath("switched.png") });
    }
    if (turn >= WARM_UP) {
      measured.push({ usable: await usable, blank, empty, pictures });
    }
    await openOrganizationMenu(page, email);
    await expect(
      page.getByRole("menuitemradio", { name: target.name, checked: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
  const times = measured.map(({ usable }) => Math.round(usable));
  process.stdout.write(
    `\nSWITCH ${JSON.stringify({
      median: median(times),
      min: Math.min(...times),
      max: Math.max(...times),
      times,
      blank: measured.reduce((sum, { blank }) => sum + blank, 0),
      empty: measured.reduce((sum, { empty }) => sum + empty, 0),
      pictures: measured.reduce((sum, { pictures }) => sum + pictures, 0),
    })}\n`,
  );
  await chooseOrganization(page, { email, name: first.name });
  await expectOrganizationHome(page);
});
