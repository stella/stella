import { expect, type Locator } from "@playwright/test";

/**
 * Opens a popover from its trigger and waits until it has settled: Base UI has
 * dropped its enter frame and no transition runs. Under reduced motion a popup
 * only fades in, which never moves it, so a click would otherwise land while
 * the fade still runs; a person clicks a settled popup.
 */
export const openPopover = async (trigger: Locator) => {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  const popup = trigger
    .page()
    .locator('[data-slot="popover-popup"][data-open]');
  await expect(popup).toBeVisible();
  await expect
    .poll(async () =>
      popup.evaluate(
        (element) =>
          !Object.hasOwn(element.dataset, "startingStyle") &&
          element.getAnimations().length === 0,
      ),
    )
    .toBe(true);
};
