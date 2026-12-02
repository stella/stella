import type { Locator } from "@playwright/test";

import { expect, test } from "../helpers/test";
import { PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS } from "../helpers/wait-budgets";

/**
 * A chip control's touch target: under a coarse pointer a pseudo-element at
 * least 24px square centred on the control, which leaves the chip's drawing
 * at the chip scale and stops short of the neighbouring control's target.
 */
const touchTarget = async (control: Locator) =>
  await control.evaluate((element) => {
    const after = getComputedStyle(element, "::after");
    return {
      control: getComputedStyle(element).position,
      position: after.position,
      minHeight: after.minHeight,
      minWidth: after.minWidth,
    };
  });

const FINGER_TARGET = {
  control: "relative",
  position: "absolute",
  minHeight: "24px",
  minWidth: "24px",
};

for (const pointer of ["fine", "coarse"]) {
  test.describe(`${pointer} pointer attachment controls`, () => {
    test.use({ hasTouch: pointer === "coarse" });
    for (const key of ["Enter", "Space"]) {
      test(`pasted text expands and removes through ${key}, returning focus to the composer`, async ({
        page,
      }) => {
        await page.goto("/chat", { waitUntil: "commit" });
        const composer = page.locator(
          '[role="textbox"][contenteditable="true"]',
        );
        await expect(composer).toBeVisible({
          timeout: PLAYWRIGHT_EXPECT_TIMEOUT_30_SECONDS_MS,
        });
        const text = `Pasted contract excerpt\r\n\t${"A".repeat(1501)}\n `;
        const paste = async () => {
          await composer.evaluate((element, content) => {
            const clipboardData = new DataTransfer();
            clipboardData.setData("text/plain", content);
            element.dispatchEvent(
              new ClipboardEvent("paste", {
                bubbles: true,
                cancelable: true,
                clipboardData,
              }),
            );
          }, text);
        };
        await composer.click();
        await paste();
        const expand = page.getByRole("button", {
          name: "Show in text field",
          exact: true,
        });
        await expect(expand).toBeVisible();
        const chip = page.locator('[data-chip-kind="pasted_text"]');
        // The chip keeps its drawn size under every pointer; a finger gets
        // its target from the controls' pseudo-elements instead.
        await expect(chip).toHaveCSS("height", "20px");
        if (pointer === "coarse") {
          expect(await touchTarget(expand)).toEqual(FINGER_TARGET);
          const title = chip.getByRole("button", {
            name: "Pasted contract excerpt",
            exact: true,
          });
          expect(await touchTarget(title)).toEqual(FINGER_TARGET);
        }
        await expect(composer).toHaveText("");
        await expand.focus();
        await page.keyboard.press("Shift+Tab");
        const focusedTitle = await page.evaluate(
          () => document.activeElement?.textContent,
        );
        expect(focusedTitle).toBe("Pasted contract excerpt");
        await page.keyboard.press("Tab");
        await expect(expand).toBeFocused();
        await page.keyboard.press(key);
        await expect(expand).toHaveCount(0);
        await expect(composer).toBeFocused();
        expect(await composer.evaluate((element) => element.textContent)).toBe(
          text,
        );

        await page.keyboard.press("ControlOrMeta+A");
        await page.keyboard.press("Delete");
        await expect(composer).toHaveText("");
        await composer.pressSequentially("Existing question");
        await paste();
        await expect(expand).toBeVisible();
        await expand.focus();
        await page.keyboard.press("Tab");
        const remove = page.getByRole("button", {
          name: "Remove",
          exact: true,
        });
        await expect(remove).toBeFocused();
        if (pointer === "coarse") {
          expect(await touchTarget(remove)).toEqual(FINGER_TARGET);
          expect(await touchTarget(expand)).toEqual(FINGER_TARGET);
        }
        await page.keyboard.press(key);
        await expect(expand).toHaveCount(0);
        await expect(composer).toBeFocused();
        await expect(composer).toHaveText("Existing question");
      });
    }
  });
}
