import { expect, type Page, test } from "@playwright/test";

import { installBrowserClock } from "../testing/browser-clock";

const fixturePath = "/src/components/fixtures/date-picker.fixture.html";

const openFixture = async (page: Page) => {
  await page.goto(fixturePath, { waitUntil: "domcontentloaded" });
  await expect
    .poll(
      async () =>
        await page.evaluate(
          () => document.documentElement.dataset["datePickerReady"] ?? "",
        ),
    )
    .toBe("true");
};

const dayCellSize = async (page: Page, triggerId: string) => {
  await page.locator(`#${triggerId}`).click();
  const day = page.locator(
    '[data-slot="date-picker-popup"] [data-date="2026-03-05"]',
  );
  await expect(day).toBeVisible();
  const box = await day.boundingBox();
  await page.keyboard.press("Escape");
  await expect(day).toBeHidden();
  return box;
};

test("names the popup and its navigation with the host's labels", async ({
  page,
}) => {
  await openFixture(page);
  await page.locator("#localized").click();

  const dialog = page.getByRole("dialog", { name: "Výběr data" });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Předchozí měsíc" }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Další měsíc" }),
  ).toBeVisible();
  // `hideClear` keeps a set value without a way to empty it.
  await expect(
    dialog.getByRole("button", { name: "Vymazat datum" }),
  ).toHaveCount(0);

  const heading = dialog.locator('[data-slot="date-picker-heading"]');
  await heading.click();
  await expect(dialog.getByRole("button", { name: "Další rok" })).toBeVisible();

  await expect(heading).toHaveText("2026");
  await heading.click();
  await expect(
    dialog.getByRole("button", { name: "Předchozí desetiletí" }),
  ).toBeVisible();
});

test("date-time mode keeps the time when the day changes", async ({ page }) => {
  await openFixture(page);
  const value = page.getByRole("status", { name: "Date-time value" });
  await page.locator("#date-time").click();

  const popup = page.locator('[data-slot="date-picker-popup"]');
  await popup.locator('[data-date="2026-03-10"]').click();
  await expect(value).toHaveText("2026-03-10T09:15");

  const time = popup.getByRole("group", { name: "Start time" });
  await time.getByRole("combobox", { name: "Hour" }).click();
  await page.getByRole("option", { name: /^2\sPM$/u }).click();
  await expect(value).toHaveText("2026-03-10T14:15");

  await time.getByRole("combobox", { name: "Minute" }).click();
  await page.getByRole("option", { name: "30", exact: true }).click();
  await expect(value).toHaveText("2026-03-10T14:30");
  // Choosing from the nested selects leaves the picker open.
  await expect(popup).toBeVisible();
  await expect(page.locator("#date-time")).toContainText("2:30");
});

test.describe("on a coarse pointer", () => {
  test("touch-size day cells reach 44px; compact cells stay dense", async ({
    page,
  }) => {
    await openFixture(page);
    expect(
      await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
    ).toBe(true);

    const touch = await dayCellSize(page, "touch");
    const compact = await dayCellSize(page, "compact");

    expect(touch?.width).toBeGreaterThanOrEqual(44);
    expect(touch?.height).toBeGreaterThanOrEqual(44);
    expect(compact?.width).toBe(32);
  });
});

test.describe("on a fine pointer", () => {
  test.use({ hasTouch: false, isMobile: false });

  test("touch-size day cells keep the compact metric", async ({ page }) => {
    await openFixture(page);
    expect(
      await page.evaluate(() => matchMedia("(pointer: fine)").matches),
    ).toBe(true);

    const touch = await dayCellSize(page, "touch");

    expect(touch?.width).toBe(32);
  });
});

test("date triggers and their labels keep their geometry when opened", async ({
  page,
}) => {
  await openFixture(page);
  for (const triggerId of ["localized", "field", "empty-field"]) {
    const trigger = page.locator(`#${triggerId}`);
    const label = page.locator(`#${triggerId}-label`);
    const triggerBox = await trigger.boundingBox();
    const labelBox = (await label.count()) ? await label.boundingBox() : null;
    await trigger.hover();
    expect(await trigger.boundingBox()).toEqual(triggerBox);
    await trigger.focus();
    expect(await trigger.boundingBox()).toEqual(triggerBox);
    if (triggerId === "localized") {
      await trigger.click();
    } else {
      await trigger.press("Tab");
      await page.keyboard.press("Enter");
    }
    await expect(page.locator('[data-slot="date-picker-popup"]')).toBeVisible();
    expect(await trigger.boundingBox()).toEqual(triggerBox);
    if (labelBox) {
      expect(await label.boundingBox()).toEqual(labelBox);
    }
    const focusDay =
      triggerId === "empty-field"
        ? page.locator('[data-slot="date-picker-popup"] [aria-current="date"]')
        : page.locator(
            '[data-slot="date-picker-popup"] [data-date="2026-03-05"]',
          );
    await expect(focusDay).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-slot="date-picker-popup"]')).toBeHidden();
    expect(await trigger.boundingBox()).toEqual(triggerBox);
    if (labelBox) {
      await expect(trigger).toBeFocused();
    }
  }
});

test.describe("an open picker across local midnight", () => {
  test.use({ timezoneId: "Europe/Prague" });

  test("follows today until navigation and keeps the chosen month after rollover and focus", async ({
    page,
  }) => {
    await installBrowserClock(page, new Date("2026-08-31T21:59:50Z"));
    await openFixture(page);
    await page.getByRole("button", { name: /^Until/u }).click();
    const popup = page.locator('[data-slot="date-picker-popup"]');
    const heading = popup.locator('[data-slot="date-picker-heading"]');
    await expect(heading).toHaveText("August 2026");

    await page.clock.fastForward(10_000);
    await expect(popup).toBeVisible();
    await expect(heading).toHaveText("September 2026");
    await expect(popup.locator('[aria-current="date"]')).toHaveAttribute(
      "data-date",
      "2026-09-01",
    );

    await popup
      .getByRole("button", { name: "Previous month", exact: true })
      .click();
    await expect(heading).toHaveText("August 2026");
    await page.clock.fastForward(86_400_000);
    await expect(popup).toBeVisible();
    await expect(heading).toHaveText("August 2026");

    await page.clock.setSystemTime(new Date("2026-09-30T22:00:00Z"));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(heading).toHaveText("August 2026");
    await popup.getByRole("button", { name: "Today", exact: true }).click();
    await expect(heading).toHaveText("October 2026");
    await expect(popup.locator('[aria-current="date"]')).toHaveAttribute(
      "data-date",
      "2026-10-01",
    );
  });
});

test("an invalid draft survives blur and a calendar choice replaces it", async ({
  page,
}) => {
  await openFixture(page);
  const input = page.locator("#field");
  await input.fill("2/31/2026");
  await input.press("Tab");
  await expect(input).toHaveValue("2/31/2026");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  await page.keyboard.press("Enter");
  await expect(page.locator('[data-date="2026-03-05"]')).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("March 12, 2026");
  await expect(input).not.toHaveAttribute("aria-invalid", "true");
  await input.fill("2/29/2028");
  await input.press("Enter");
  await expect(input).toHaveValue("February 29, 2028");
  await input.fill("3/4");
  await input.press("Escape");
  await expect(input).toHaveValue("February 29, 2028");
});

test("Alt+Down starts on the typed day after browsing another month", async ({
  page,
}) => {
  await openFixture(page);
  const input = page.locator("#field");
  await input.press("Alt+ArrowDown");
  await page.getByRole("button", { name: "Next month" }).click();
  await page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  await input.fill("2/29/2028");
  await input.press("Alt+ArrowDown");
  await expect(page.locator('[data-date="2028-02-29"]')).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(input).toHaveValue("March 7, 2028");
});

test("the preview and saved date agree across New Year", async ({ page }) => {
  await installBrowserClock(page, new Date("2026-12-28T12:00:00Z"));
  await openFixture(page);
  const input = page.locator("#field");
  await input.fill("1/3");
  await expect(
    page.getByText("January 3, 2027", { exact: true }),
  ).toBeVisible();
  await input.press("Enter");
  await expect(input).toHaveValue("January 3, 2027");
  await input.fill("12/28/2020");
  await input.press("Enter");
  await page.locator("#empty-field").fill("1/3");
  await expect(
    page.getByText("January 3, 2021", { exact: true }),
  ).toBeVisible();
});

test("an editable filter end follows its start even when last October is closer", async ({
  page,
}) => {
  await openFixture(page);
  const end = page.getByRole("textbox", { name: "Period end" });
  await end.fill("10/1");
  await expect(
    page.getByText("October 1, 2026", { exact: true }),
  ).toBeVisible();
});
