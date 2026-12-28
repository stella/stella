import type { Page } from "@playwright/test";

import { expect } from "./test";

const FACET = "Version history";

/** Opens the version list of the document in the inspector's visible pane. */
export const openVersionHistory = async (
  page: Page,
  ready: { timeout: number },
) => {
  const pane = page.locator('[data-slot="inspector-dock-pane"]:visible');
  const bar = pane.locator('[data-slot="inspector-facet-bar"]:visible');
  const overflow = bar.locator(
    '[data-slot="inspector-facet-overflow-trigger"]',
  );
  await bar.getByRole("tab", { name: FACET }).or(overflow).first().click(ready);
  const item = page.getByRole("menuitem", { name: FACET });
  const newest = pane.getByRole("button", { name: /^v\d+\s+Current/u });
  await expect(item.or(newest).first()).toBeVisible(ready);
  if (await item.isVisible()) {
    await item.click(ready);
  }
  await expect(newest).toBeVisible(ready);
};
