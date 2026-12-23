import { expect, type Locator } from "@playwright/test";

import { PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS } from "./wait-budgets";

const INTERACTION_TIMEOUT_MS = 1000;

type OpenSubmenuOptions = {
  trigger: Locator;
  /** An item inside the submenu. */
  item: Locator;
};

/**
 * Opens a submenu of a left-to-right page from the keyboard. A hover is one pointer move,
 * which a menu that has only just opened can miss, and nothing repeats it.
 * The arrow key leaves an open submenu open, so it is safe to press again.
 */
export const openSubmenu = async ({ trigger, item }: OpenSubmenuOptions) => {
  await expect(async () => {
    await trigger.press("ArrowRight", { timeout: INTERACTION_TIMEOUT_MS });
    await expect(item).toBeVisible({ timeout: INTERACTION_TIMEOUT_MS });
  }).toPass({ timeout: PLAYWRIGHT_EXPECT_TIMEOUT_15_SECONDS_MS });
};
