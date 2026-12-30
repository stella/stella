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

for (const width of [390, 1280]) {
  for (const script of ["latin", "arabic", "address"]) {
    test(`at ${width} px the card shows the whole of a long ${script} name, which stays on one line in its row`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 844 });
      const words = page.getByTestId(`long-${script}`).getByRole("button");
      const name = (await words.textContent()) ?? "";
      const row = await words.evaluate((element) => ({
        height: element.getBoundingClientRect().height,
        line: Number.parseFloat(getComputedStyle(element).lineHeight),
      }));
      expect(row.height).toBeLessThan(row.line * 2);

      await words.tap();
      const card = page.getByRole("dialog");
      await expect(card).toBeVisible();
      const shown = card.getByText(name, { exact: true });
      // The title and the detail.
      await expect(shown).toHaveCount(2);
      for (const text of await shown.all()) {
        const { box, lines } = await text.evaluate((element) => {
          const edges = ({ left, right }: DOMRect) => ({ left, right });
          const range = document.createRange();
          range.selectNodeContents(element);
          const dialog = element.closest('[role="dialog"]') ?? element;
          return {
            box: edges(dialog.getBoundingClientRect()),
            lines: Array.from(range.getClientRects(), edges),
          };
        });
        expect(lines.length).toBeGreaterThan(1);
        for (const { left, right } of lines) {
          expect(left).toBeGreaterThanOrEqual(box.left);
          expect(right).toBeLessThanOrEqual(box.right);
        }
      }
    });
  }
}
