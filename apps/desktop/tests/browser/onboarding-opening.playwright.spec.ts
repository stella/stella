import { expect, test } from "@playwright/test";

import { BRAND_CLAIM } from "@stll/brand/claim";

import {
  finishOpening,
  ONBOARDING_SCREENS,
  openHeldOpening,
  unexpectedNativeCalls,
  WINDOW_EDGE_INSET,
} from "./desktop-window-harness";

// The opening asks for nothing: it shows the logo and one sentence, and the
// first step follows by itself, or sooner for whoever presses anything.

const FIRST_STEP = "connect";
const nextStep = ONBOARDING_SCREENS.find(
  ({ snapshot }) => snapshot.step === FIRST_STEP,
)?.snapshot;
if (!nextStep) {
  throw new TypeError(`No setup screen for ${FIRST_STEP}`);
}

const WINDOW = { platform: "mac", scheme: "light" } as const;
const NARROW_PANE = 320;

test.afterEach(async ({ page }) => {
  expect(await unexpectedNativeCalls(page)).toEqual([]);
});

test("no part of a step shows before the opening covers it", async ({
  page,
}) => {
  await page.addInitScript(() => {
    new MutationObserver((_changes, observer) => {
      if (document.querySelector("[data-opening]")) {
        observer.disconnect();
      } else if (document.querySelector("[data-slot=setup-stage]")) {
        document.documentElement.dataset["uncovered"] = "";
      }
    }).observe(document, { childList: true, subtree: true });
  });
  await openHeldOpening(page, { ...WINDOW, language: "en" });
  await expect(page.locator("html[data-uncovered]")).toHaveCount(0);
});

for (const motion of ["reduce", "no-preference"] as const) {
  test(`setup opens by itself and asks for nothing (motion: ${motion})`, async ({
    page,
  }) => {
    const opening = await openHeldOpening(page, {
      ...WINDOW,
      language: "en",
      motion,
      next: nextStep,
    });
    await expect(opening).toHaveAttribute("data-opening", "shown");
    await expect(opening.getByRole("button")).toHaveCount(0);

    await finishOpening(opening);
    // The pane is gone, not only see-through, so nothing covers the step.
    await expect(page.locator("[data-opening]")).toHaveCount(0);
    await expect(page.locator("[data-step-action=primary]")).toHaveCount(1);
  });
}

for (const [press, motion] of [
  ["key", "reduce"],
  ["key", "no-preference"],
  ["pointer", "no-preference"],
] as const) {
  test(`a ${press} press brings the first step sooner (motion: ${motion})`, async ({
    page,
  }) => {
    const opening = await openHeldOpening(page, {
      ...WINDOW,
      language: "en",
      motion,
      next: nextStep,
    });
    // Slowed so far that the press, and not the wait, is what moves it on.
    await opening.evaluate(async (pane) => {
      const animations = pane.getAnimations({ subtree: true });
      for (const animation of animations) {
        animation.updatePlaybackRate(0.001);
        animation.play();
      }
      // The new speed holds once an animation is ready, not from the call on.
      await Promise.all(animations.map(async ({ ready }) => await ready));
    });

    // A screen reader's own keys leave it alone.
    await page.keyboard.press("Control+Alt+ArrowRight");
    const fastest = await opening.evaluate((pane) =>
      Math.max(
        ...pane
          .getAnimations({ subtree: true })
          .map(({ playbackRate }) => playbackRate),
      ),
    );
    expect(fastest).toBeLessThan(1);

    if (press === "key") {
      await page.keyboard.press("Enter");
    } else {
      await page.mouse.click(200, 200);
    }
    await expect(page.locator("[data-opening]")).toHaveCount(0);
  });
}

// A window keeps the language it first opened in, so each gets its own.
for (const [language, claim] of Object.entries(BRAND_CLAIM)) {
  test(`the opening's sentence fits the window (${language})`, async ({
    page,
  }) => {
    const opening = await openHeldOpening(page, { ...WINDOW, language });
    await finishOpening(opening);
    const sentence = opening.getByRole("heading", { level: 1 });
    await expect(sentence).toHaveText(claim);
    const [words, mark, size] = await Promise.all([
      sentence.boundingBox(),
      opening.locator("[data-opening-mark]").boundingBox(),
      page.evaluate(() => [window.innerWidth, window.innerHeight] as const),
    ]);
    if (!words || !mark) {
      throw new TypeError("The opening shows no logo or no sentence");
    }
    expect.soft(words.x).toBeGreaterThanOrEqual(WINDOW_EDGE_INSET);
    expect
      .soft(words.x + words.width)
      .toBeLessThanOrEqual(size[0] - WINDOW_EDGE_INSET);
    expect
      .soft(words.y + words.height)
      .toBeLessThanOrEqual(size[1] - WINDOW_EDGE_INSET);
    expect.soft(mark.y).toBeGreaterThanOrEqual(WINDOW_EDGE_INSET);
    expect.soft(mark.y + mark.height).toBeLessThanOrEqual(words.y);

    // An add-in shows the same opening in a pane this wide.
    const cut = await opening.evaluate((pane, width) => {
      pane.style.width = `${width}px`;
      const line = pane.querySelector("[data-opening-sentence]");
      return line === null || line.scrollWidth > line.clientWidth;
    }, NARROW_PANE);
    expect.soft(cut).toBe(false);
  });
}
