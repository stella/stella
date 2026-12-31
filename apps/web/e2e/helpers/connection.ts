import type { Page } from "@playwright/test";

/** Tells the page that its connection went or came back. The page's own files
 *  still load. */
export const connection = async (page: Page, state: "offline" | "online") =>
  await page.evaluate((type) => {
    globalThis.dispatchEvent(new Event(type));
  }, state);
