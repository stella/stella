import type { Page } from "@playwright/test";

import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "./wait-budgets";

/** Opens a skill's text, which its page keeps closed at first. */
export const openSkillText = async (page: Page) => {
  await page
    .getByRole("tab", { name: /^(Edit|Text)$/u })
    .click({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS });
};
