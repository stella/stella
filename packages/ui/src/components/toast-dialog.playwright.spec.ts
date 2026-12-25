import { expect, type Locator, type Page, test } from "@playwright/test";

const fixturePath = "/src/components/fixtures/toast-dialog.fixture.html";
const surfaces = [
  "short dialog",
  "tall dialog",
  "fullscreen dialog",
  "alert dialog",
  "sheet",
] as const;
const viewports = [
  { width: 320, height: 640 },
  { width: 390, height: 844 },
  { width: 640, height: 800 },
  { width: 768, height: 1024 },
  { width: 1024, height: 700 },
  { width: 1440, height: 900 },
] as const;
const TOAST = "[data-slot=toast-viewport] > [data-position]";

/** The buttons of `popup` that a notice covers or that left the screen. */
const unreachableButtons = async (popup: Locator) =>
  popup.evaluate((element, toastSelector) => {
    const { ownerDocument: root } = element;
    const toasts = [...root.querySelectorAll(toastSelector)];
    const moving = [element, ...toasts].some(
      (part) => part.getAnimations().length > 0,
    );
    if (moving) {
      return "moving";
    }
    const { clientHeight, clientWidth } = root.documentElement;
    return [...element.querySelectorAll("button")]
      .filter((button) => {
        const box = button.getBoundingClientRect();
        const outside =
          box.top < 0 ||
          box.left < 0 ||
          box.bottom > clientHeight ||
          box.right > clientWidth;
        return (
          outside ||
          toasts.some((toast) => {
            const cover = toast.getBoundingClientRect();
            return (
              cover.left < box.right &&
              cover.right > box.left &&
              cover.top < box.bottom &&
              cover.bottom > box.top
            );
          })
        );
      })
      .map((button) => button.getAttribute("aria-label") ?? button.textContent);
  }, TOAST);

const saveIn = async (page: Page, surface: string) => {
  await page.goto(fixturePath);
  await page.getByRole("button", { name: surface, exact: true }).click();
  const save = page.getByRole("button", { name: "Save", exact: true });
  const popup = page
    .locator("[role=dialog], [role=alertdialog]")
    .filter({ has: save });
  await popup.getByRole("button", { name: "Save", exact: true }).click();
  return popup;
};

for (const surface of surfaces) {
  test(`notices leave the buttons of a ${surface} free`, async ({ page }) => {
    for (const viewport of viewports) {
      await page.setViewportSize(viewport);
      const popup = await saveIn(page, surface);
      await expect(page.locator(TOAST)).toHaveCount(2);
      await expect
        .poll(async () => unreachableButtons(popup), {
          message: `buttons covered at ${viewport.width}px`,
        })
        .toEqual([]);
      // Pointing at the notices spreads the stack to its full height.
      await page.locator(TOAST).first().hover();
      await expect(page.locator(`${TOAST}[data-expanded]`)).toHaveCount(2);
      await expect
        .poll(async () => unreachableButtons(popup), {
          message: `buttons covered at ${viewport.width}px, notices spread out`,
        })
        .toEqual([]);
    }
  });
}

test("three long notices leave a dialog half of a low screen", async ({
  page,
}) => {
  for (const viewport of [
    { width: 640, height: 360 },
    { width: 844, height: 390 },
    { width: 320, height: 640 },
  ]) {
    await page.setViewportSize(viewport);
    const popup = await saveIn(page, "dialog of many clauses");
    await expect(page.locator(TOAST)).toHaveCount(3);
    await expect
      .poll(async () => unreachableButtons(popup), {
        message: `buttons covered at ${viewport.width}x${viewport.height}`,
      })
      .toEqual([]);
    const height = await popup.evaluate(
      (element) => element.getBoundingClientRect().height,
    );
    expect(height).toBeGreaterThanOrEqual(viewport.height / 2);
  }
});
