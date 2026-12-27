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

  // Inspect the first frame even if the entrance has already finished.
  await scene.evaluate((element) => {
    for (const animation of element.getAnimations({ subtree: true })) {
      if (animation instanceof CSSAnimation) {
        animation.pause();
        animation.currentTime = 0;
      }
    }
  });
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
