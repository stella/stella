import type { Locator, Page } from "@playwright/test";

import { expect } from "./test";

/** Closes a notice. Its close button is offered once the reader is on it. */
export const closeNotice = async (
  page: Page,
  notice: Locator,
  ready: { timeout: number },
) => {
  await notice.hover(ready);
  await page
    .getByRole("button", { name: "Close notification", exact: true })
    .click(ready);
  await expect(notice).toHaveCount(0, ready);
};
