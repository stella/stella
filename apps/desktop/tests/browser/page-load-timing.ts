import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

/** Browsers round their times, so a file asked for while the load event runs
 *  could bear the time the event ends at. This makes the event outlast that. */
const LOAD_EVENT_MS = 50;

/** Prepares a page for `expectAskedAfterLoad`; call it before opening one. */
export const measurePageLoad = async (page: Page) => {
  await page.addInitScript((durationMs) => {
    // The page of the test server is hundreds of files, more than are kept.
    performance.setResourceTimingBufferSize(10_000);
    // The page's own modules have run by now, so this listener is the last.
    document.addEventListener("DOMContentLoaded", () => {
      window.addEventListener("load", () => {
        const end = performance.now() + durationMs;
        while (performance.now() < end) {
          // Holds the event open.
        }
      });
    });
  }, LOAD_EVENT_MS);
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
