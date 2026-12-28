import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

const GROUP_NAMES = ["Drafts", "Letters", "Notes"] as const;
export const FINAL_ORDER = ["Notes", "Drafts", "Letters"];

export const groupChips = (page: Page) =>
  page.locator("[data-clipboard-settings-group-id] [data-group-chip]");

/** Same gestures on the installed Windows WebView and the Mac browser profile.
 * Wait for the saved position after each move, beyond the optimistic order. */
export const exerciseGroupOrder = async (page: Page) => {
  const chips = groupChips(page);
  const handle = (name: string) =>
    page.getByRole("button", { name: `Reorder ${name}`, exact: true });
  const saved = async (position: string, order: string[]) => {
    await expect(chips).toHaveText(order);
    await expect(
      page
        .locator("[data-clipboard-settings-group-id] [aria-live]")
        .filter({ hasText: position }),
    ).toHaveCount(1);
  };
  await page.locator("button[data-page=clipboard]").click();
  for (const name of GROUP_NAMES) {
    await page.getByRole("button", { name: "New group", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Group name" }).fill(name);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(chips.filter({ hasText: name })).toHaveCount(1);
  }
  await expect(chips).toHaveText([...GROUP_NAMES]);
  await handle("Notes").scrollIntoViewIfNeeded();
  await handle("Drafts").dragTo(handle("Notes"));
  await saved("Drafts, 3 of 3", ["Letters", "Notes", "Drafts"]);
  await handle("Notes").press("ArrowUp");
  await saved("Notes, 1 of 3", ["Notes", "Letters", "Drafts"]);
  await handle("Letters").click();
  await page.getByRole("menuitem", { name: "Move down" }).click();
  await saved("Letters, 3 of 3", FINAL_ORDER);
};
