import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const fixturePath = "/src/components/fixtures/menu-field.fixture.html";

test.use({
  hasTouch: false,
  isMobile: false,
  viewport: { height: 600, width: 900 },
});

const pickWithKeyboard = async (page: Page) => {
  await page.getByRole("button", { name: "Add" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Email" })).toBeFocused();
  await page.keyboard.press("Enter");
};

const pickWithPointer = async (page: Page) => {
  await page.getByRole("button", { name: "Add" }).click();
  await page.getByRole("menuitem", { name: "Email" }).click();
};

for (const { name, pick } of [
  { name: "the keyboard", pick: pickWithKeyboard },
  { name: "a pointer", pick: pickWithPointer },
]) {
  test(`a field opened from a menu with ${name} keeps the focus`, async ({
    page,
  }) => {
    await page.goto(fixturePath);
    await pick(page);
    // The menu hands the focus on once its closing motion has ended.
    await expect(page.getByRole("menu")).toHaveCount(0);
    const field = page.getByRole("textbox", { name: "Entry" });
    await expect(field).toBeFocused();
    await page.keyboard.type("a@example.com");
    await expect(field).toHaveValue("a@example.com");
  });
}
