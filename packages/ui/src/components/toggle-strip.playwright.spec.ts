import { expect, test } from "@playwright/test";
import type { Locator } from "@playwright/test";

const fixturePath = "/src/components/fixtures/toggle-strip.fixture.html";

const sizeOf = async (locator: Locator) =>
  await locator.evaluate((element) => {
    const { height, width } = element.getBoundingClientRect();
    return { height, width };
  });

for (const width of [390, 1440]) {
  test(`a filter strip is as tall as the search field and its loading face at ${width} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ height: 600, width });
    await page.goto(fixturePath);
    const strip = page.getByRole("group", { name: "Category" });
    const drawn = await sizeOf(strip);
    const face = await sizeOf(page.locator("[data-slot=tabs-face]"));
    const field = await sizeOf(page.locator("[data-slot=input-group]").first());
    expect(drawn.height).toBe(field.height);
    expect(drawn.height).toBe(face.height);
    expect(Math.abs(drawn.width - face.width)).toBeLessThanOrEqual(1);
  });
}

test("one filter stays chosen, also when it is pressed again", async ({
  page,
}) => {
  await page.goto(fixturePath);
  const strip = page.getByRole("group", { name: "Category" });
  const chosen = strip.getByRole("button", { pressed: true });
  await expect(chosen).toHaveText("All templates");
  await strip.getByRole("button", { name: "Corporate" }).click();
  await expect(chosen).toHaveText("Corporate");
  await strip.getByRole("button", { name: "Corporate" }).click();
  await expect(chosen).toHaveText("Corporate");
});
