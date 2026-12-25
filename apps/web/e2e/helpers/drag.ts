import type { Locator, Page } from "@playwright/test";

/** Drags one element onto another the way a hand does. A drop counts only
 *  after the target saw the pointer move over it. */
export const dragOnto = async (
  page: Page,
  source: Locator,
  target: Locator,
  options: { timeout: number; position?: { x: number; y: number } },
) => {
  await source.hover({ timeout: options.timeout });
  await page.mouse.down();
  await target.hover({ ...options, force: true });
  await target.hover({ ...options, force: true });
  await page.mouse.up();
};
