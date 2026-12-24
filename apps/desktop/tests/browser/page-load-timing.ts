import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

/** The page of the test server is hundreds of files, more than are kept. Call
 *  it before opening a page for `expectAskedAfterLoad`. */
export const keepRequestTimes = async (page: Page) => {
  await page.addInitScript(() => {
    performance.setResourceTimingBufferSize(10_000);
  });
};

/** Holds the load event open for a moment after the page's own listeners have
 *  run. Browsers round their times, so a file asked for by such a listener
 *  could otherwise bear the time the event ends at. For a page that listens
 *  before its document is parsed, and asks for the measured file first. */
export const holdLoadEventOpen = async (page: Page) => {
  await page.addInitScript(() => {
    document.addEventListener("DOMContentLoaded", () => {
      window.addEventListener("load", () => {
        const end = performance.now() + 50;
        while (performance.now() < end) {
          // Holds the event open.
        }
      });
    });
  });
};

/** The native side shows a window once its page has loaded, and WebKit counts
 *  every file asked for before the load event has ended as part of the page. */
export const expectAskedAfterLoad = async (page: Page, pathEnd: string) => {
  const { asked, loaded } = await page.evaluate(
    (end) => ({
      asked: performance
        .getEntriesByType("resource")
        .filter(({ name }) => new URL(name).pathname.endsWith(end))
        .map(({ startTime }) => startTime),
      loaded: performance
        .getEntriesByType("navigation")
        .map((entry) =>
          entry instanceof PerformanceNavigationTiming ? entry.loadEventEnd : 0,
        ),
    }),
    pathEnd,
  );
  expect(loaded).toEqual([expect.any(Number)]);
  expect(Math.max(...loaded)).toBeGreaterThan(0);
  expect(asked).not.toEqual([]);
  expect(Math.min(...asked)).toBeGreaterThanOrEqual(Math.max(...loaded));
};
