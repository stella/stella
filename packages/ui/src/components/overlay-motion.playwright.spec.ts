import { expect, type Locator, type Page, test } from "@playwright/test";

const fixturePath = "/src/components/fixtures/overlay-motion.fixture.html";

const overlays = [
  { name: "dialog", trigger: "Open dialog", popup: "[data-slot=dialog-popup]" },
  {
    name: "alert dialog",
    trigger: "Open alert dialog",
    popup: "[data-slot=alert-dialog-popup]",
  },
  { name: "sheet", trigger: "Open sheet", popup: "[data-slot=sheet-popup]" },
  {
    name: "toast",
    trigger: "Show toast",
    popup: "[data-slot=toast-viewport] > [data-position]",
  },
] as const;

const open = async (page: Page, trigger: string, selector: string) => {
  await page.getByRole("button", { name: trigger, exact: true }).click();
  const popup = page.locator(selector);
  await expect(popup).toBeVisible();
  // Settled: Base UI has dropped the enter frame and no transition runs.
  await expect
    .poll(async () =>
      popup.evaluate(
        (element) =>
          !Object.hasOwn(element.dataset, "startingStyle") &&
          element.getAnimations().length === 0,
      ),
    )
    .toBe(true);
  return popup;
};

/**
 * The popup's settled geometry beside the geometry of its enter and exit
 * frames, read by pinning Base UI's frame attribute on the settled popup with
 * transitions held, so no animation timing is involved.
 */
const frames = async (popup: Locator) =>
  popup.evaluate((element: HTMLElement) => {
    const read = () => {
      const style = getComputedStyle(element);
      return {
        geometry: [style.transform, style.scale, style.translate].join(" | "),
        opacity: style.opacity,
      };
    };
    const transitionProperty = getComputedStyle(element).transitionProperty;
    element.style.setProperty("transition", "none", "important");
    const settled = read();
    const enterExit = ["data-starting-style", "data-ending-style"].map(
      (attribute) => {
        element.setAttribute(attribute, "");
        const frame = read();
        element.removeAttribute(attribute);
        return { attribute, ...frame };
      },
    );
    element.style.removeProperty("transition");
    return { transitionProperty, settled, enterExit };
  });

for (const width of [390, 1024]) {
  test.describe(`at ${width}px`, () => {
    test.describe("reduced motion", () => {
      test.use({ reducedMotion: "reduce" });
      for (const { name, trigger, popup: selector } of overlays) {
        test(`the ${name} fades in and out without travel`, async ({
          page,
        }) => {
          await page.setViewportSize({ width, height: 800 });
          await page.goto(fixturePath);
          const { transitionProperty, settled, enterExit } = await frames(
            await open(page, trigger, selector),
          );
          expect(transitionProperty).toBe("opacity");
          for (const frame of enterExit) {
            expect(frame.geometry, frame.attribute).toBe(settled.geometry);
            expect(frame.opacity, frame.attribute).toBe("0");
          }
        });
      }
    });

    test.describe("motion welcome", () => {
      test.use({ reducedMotion: "no-preference" });
      for (const { name, trigger, popup: selector } of overlays) {
        test(`the ${name} travels in and out`, async ({ page }) => {
          await page.setViewportSize({ width, height: 800 });
          await page.goto(fixturePath);
          const { settled, enterExit } = await frames(
            await open(page, trigger, selector),
          );
          for (const frame of enterExit) {
            expect(frame.geometry, frame.attribute).not.toBe(settled.geometry);
          }
        });
      }
    });
  });
}
