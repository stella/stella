import { expect, type Locator } from "@playwright/test";

/**
 * Opens a popover from its trigger and waits until it has finished opening.
 * Under reduced motion a popup only fades in, so it is hit-testable from its
 * first frame while it is still opening, and a click that lands then can be
 * lost; a person never clicks that early.
 */
export const openPopover = async (trigger: Locator) => {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(
    trigger
      .page()
      .locator(
        '[data-slot="popover-popup"][data-open]:not([data-starting-style])',
      ),
  ).toBeVisible();
};
