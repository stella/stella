import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { openingProductStory } from "../src/data/product-story";

// The opening scene turns for as long as the page is open and mounts a player
// at each turn. Only an address the host marks immutable is then read from the
// browser's cache: the landing deploy does that for /_astro/, where the build
// names files by content, and for nothing else.

const RECORDING = /\/story-[^/]+\.(?:jpg|mp4)$/u;
const HASHED_RECORDING = /^\/_astro\/story-[\w-]+\.[\w-]{8}\.(?:jpg|mp4)$/u;
const SCENE_COUNT = new Set(openingProductStory.map(({ sceneId }) => sceneId))
  .size;
const ROUND_MS = openingProductStory.reduce(
  (total, { durationMs }) => total + durationMs,
  0,
);
// Shorter than every phase, so no step jumps over a scene.
const CLOCK_STEP_MS = 500;

/** Turns the scene through one round and returns every title it showed. */
const turnOneRound = async (page: Page) => {
  const titlebar = page.locator(
    "#opening-product-story .cli-main-window .mac-titlebar",
  );
  const titles = new Set<string | null>();
  for (let elapsed = 0; elapsed < ROUND_MS; elapsed += CLOCK_STEP_MS) {
    await page.clock.runFor(CLOCK_STEP_MS);
    titles.add(await titlebar.textContent());
  }
  return titles;
};

test("the opening scene turns through recordings a browser can keep", async ({
  page,
}) => {
  const requested = new Set<string>();
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (RECORDING.test(pathname)) {
      requested.add(pathname);
    }
  });
  await page.clock.install();
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.evaluate(() => window.scrollTo({ top: 600, behavior: "instant" }));
  await expect(
    page.locator("#opening-product-story .cli-main-window video"),
  ).toHaveCount(1);

  expect((await turnOneRound(page)).size).toBe(SCENE_COUNT);
  const firstRound = new Set(requested);
  expect(firstRound.size).toBeGreaterThanOrEqual(2 * SCENE_COUNT);
  expect(
    [...firstRound].filter((pathname) => !HASHED_RECORDING.test(pathname)),
  ).toEqual([]);

  expect((await turnOneRound(page)).size).toBe(SCENE_COUNT);
  expect(requested).toEqual(firstRound);
});
