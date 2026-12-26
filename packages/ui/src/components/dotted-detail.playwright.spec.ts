import { expect, type Page, test } from "@playwright/test";

const fixturePath = "/src/components/fixtures/dotted-detail.fixture.html";

const parts = (page: Page) => ({
  words: page.locator('[data-slot="dotted-detail"]').first(),
  card: page.getByRole("dialog", { name: "Written by AI", exact: true }),
});

const expectOpenThenEscape = async (page: Page) => {
  const { card, words } = parts(page);
  await expect(card).toBeVisible();
  await expect(card).toHaveAccessibleDescription("Synthetic detail.");
  await expect(words).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(card).toBeHidden();
  await expect(words).toHaveAttribute("aria-expanded", "false");
  await expect(words).toBeFocused();
};

test.beforeEach(async ({ page }) => {
  await page.goto(fixturePath);
  await expect(parts(page).words).toBeVisible();
});

test("a tap opens the card, a second tap closes it, Escape gives the focus back", async ({
  page,
}) => {
  const { card, words } = parts(page);
  await words.tap();
  await expect(card).toBeVisible();
  await words.tap();
  await expect(card).toBeHidden();
  await words.tap();
  await expectOpenThenEscape(page);
});

for (const key of ["Enter", "Space"]) {
  test(`Tab reaches the words, ${key} opens the card, Escape gives the focus back`, async ({
    page,
  }) => {
    const { card, words } = parts(page);
    await page.keyboard.press("Tab");
    await expect(words).toBeFocused();
    await expect(card).toBeHidden();
    await page.keyboard.press(key);
    await expectOpenThenEscape(page);
  });
}

test("a long word breaks inside a narrow box", async ({ page }) => {
  // The lines the reader sees: a touch screen's tap area reaches past them on
  // purpose, so the box's scroll width does not answer this.
  const { box, lines } = await page
    .getByTestId("narrow")
    .evaluate((paragraph) => {
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      return {
        box: paragraph.getBoundingClientRect().right,
        lines: Array.from(range.getClientRects(), ({ right }) => right),
      };
    });
  expect(lines.length).toBeGreaterThan(1);
  for (const right of lines) {
    expect(right).toBeLessThanOrEqual(box);
  }
});
