import type { Page } from "@playwright/test";

/** What starts a matter on the Matters page: its toolbar's button, or the
 *  first-use screen's while no matter is active. The page shows both when
 *  there are archived matters; the screen's comes last. */
export const newMatterButton = (page: Page) =>
  page
    .getByRole("main")
    .getByRole("button", { name: /^(?:New matter|Create your first matter)$/u })
    .last();
