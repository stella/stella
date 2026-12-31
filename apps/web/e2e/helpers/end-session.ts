import type { Page } from "@playwright/test";

/**
 * Forgets who is signed in to the browser of `page`, which leaves its page
 * first: one that is still loading would ask on without a session, and each
 * refusal counts as a browser error.
 */
export const endSession = async (page: Page) => {
  await page.goto("about:blank", { waitUntil: "commit" });
  await page.context().clearCookies();
};
