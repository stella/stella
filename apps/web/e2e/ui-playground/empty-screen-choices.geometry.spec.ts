import { expect } from "@playwright/test";

import { test } from "../helpers/storm-watch-fixture";

test.use({
  hasTouch: true,
  reducedMotion: "no-preference",
  viewport: { width: 375, height: 667 },
});

test("the template choices are visible from the first tap", async ({
  page,
}) => {
  await page.goto("/dev?visual=empty-screens", {
    waitUntil: "domcontentloaded",
  });
  const scene = page.locator('[data-setup-scene="templates"]');
  const choices = scene.getByRole("button");
  await expect(choices).toHaveCount(4);
  await scene.scrollIntoViewIfNeeded();

  // Check the entrance rule even if the animation would have finished by now.
  const panel = scene
    .locator(":scope > *")
    .filter({ has: page.getByRole("button") });
  expect(
    await panel.evaluate((element) => {
      const { animationName, opacity, translate } = getComputedStyle(element);
      return { animationName, opacity, translate };
    }),
  ).toEqual({ animationName: "none", opacity: "1", translate: "none" });
  expect(
    await choices.evaluateAll((buttons) =>
      buttons.map((button) =>
        button.checkVisibility({ opacityProperty: true }),
      ),
    ),
  ).toEqual([true, true, true, true]);

  for (const index of [1, 3]) {
    const choice = choices.nth(index);
    await choice.tap();
    await expect(choice).toHaveAttribute("aria-pressed", "true");
  }
});
